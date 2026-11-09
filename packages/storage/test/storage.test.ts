import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETENTION_POLICY,
  emptyBatch,
  isStorageError,
  NoopRedactor,
  NotFoundError,
  noopRedactor,
  pairCompactBodies,
  SchemaMismatchError,
  StorageError,
} from '../src/index';

describe('NoopRedactor', () => {
  it('passes text through unchanged', () => {
    const text = 'sk-ant-api03-secret gho_abc and ordinary text';
    expect(new NoopRedactor().redact(text)).toBe(text);
    expect(noopRedactor.redact('')).toBe('');
  });
});

describe('errors', () => {
  it('forms a hierarchy under StorageError', () => {
    const mismatch = new SchemaMismatchError('newer schema', 9, 3);
    const missing = new NotFoundError('turn', 'x#t1');
    for (const e of [mismatch, missing]) {
      expect(e).toBeInstanceOf(StorageError);
      expect(e).toBeInstanceOf(Error);
      expect(isStorageError(e)).toBe(true);
    }
    expect(mismatch.name).toBe('SchemaMismatchError');
    expect(mismatch.found).toBe(9);
    expect(missing.message).toBe('turn not found: x#t1');
    expect(isStorageError(new Error('x'))).toBe(false);
  });
});

describe('defaults', () => {
  it('matches the documented retention defaults', () => {
    expect(DEFAULT_RETENTION_POLICY).toEqual({ pruneAfterDays: 180, maxDbBytes: 2147483648 });
  });

  it('creates an empty batch for a file', () => {
    const b = emptyBatch({ fileId: 1 });
    expect(b.file.fileId).toBe(1);
    expect(b.turns).toEqual([]);
  });
});

describe('pairCompactBodies (design.md §4.4)', () => {
  const T = 1_800_000_000_000;
  /** `[tag, ms from T]` bodies against compactions at `ms from T`: the tags per compaction. */
  const pair = (comps: number[], bodies: [string, number][]) => {
    const m = pairCompactBodies(
      comps.map((d) => ({ at: T + d })),
      bodies.map(([, d], id) => ({ id, at: T + d })),
    );
    return comps.map((_, i) => (m.get(i) ?? []).map((id) => bodies[id]?.[0]));
  };

  it('takes every call at or before the boundary, in time order', () => {
    expect(pair([0], [['real', -66]])).toEqual([['real']]);
    // A compaction can make more than one call (a first that returns next to nothing, a
    // failed attempt a minute earlier): all of them are its calls.
    expect(
      pair(
        [0],
        [
          ['real', -66],
          ['first', -9000],
        ],
      ),
    ).toEqual([['first', 'real']]);
    expect(
      pair(
        [0],
        [
          ['failed', -60_000],
          ['real', -66],
        ],
      ),
    ).toEqual([['failed', 'real']]);
    // A call exactly at the boundary's timestamp is before it.
    expect(pair([0], [['real', 0]])).toEqual([['real']]);
    expect(pair([0], [])).toEqual([[]]);
    expect(pair([], [['x', 0]])).toEqual([]);
  });

  it('does not take a later call from the compaction it belongs to', () => {
    // 30 s after the boundary: the next compaction's, whose boundary is not there yet.
    expect(
      pair(
        [0],
        [
          ['real', -66],
          ['next', 30_000],
        ],
      ),
    ).toEqual([['real']]);
    // 3 s after it (a second /compact that failed at once, or the next one starting).
    expect(
      pair(
        [0],
        [
          ['real', -66],
          ['after', 3000],
        ],
      ),
    ).toEqual([['real']]);
    // Two compactions 4 s apart keep their own calls.
    expect(
      pair(
        [0, 4000],
        [
          ['first', -66],
          ['second', 3900],
        ],
      ),
    ).toEqual([['first'], ['second']]);
    expect(
      pair(
        [0, 20_000],
        [
          ['first', -66],
          ['second', 19_900],
        ],
      ),
    ).toEqual([['first'], ['second']]);
    expect(
      pair(
        [0, 20_000],
        [
          ['a1', -9000],
          ['a2', -66],
          ['b1', 9000],
          ['b2', 19_900],
        ],
      ),
    ).toEqual([
      ['a1', 'a2'],
      ['b1', 'b2'],
    ]);
    // Given in any order.
    expect(
      pair(
        [4000, 0],
        [
          ['second', 3900],
          ['first', -66],
        ],
      ),
    ).toEqual([['second'], ['first']]);
  });

  it('a compaction whose call was not captured gets none', () => {
    expect(pair([0, 60_000], [['first', -66]])).toEqual([['first'], []]);
  });

  it('looks a little past the boundary only when there is no call before it', () => {
    expect(pair([0], [['late', 3000]])).toEqual([['late']]);
    expect(pair([0], [['late', 5000]])).toEqual([['late']]);
    expect(pair([0], [['too late', 5001]])).toEqual([[]]);
    // …and never past the next boundary: that call is the next compaction's.
    expect(pair([0, 2000], [['second', 1900]])).toEqual([[], ['second']]);
    expect(
      pair(
        [0, 60_000],
        [
          ['first', -66],
          ['late', 66_000],
        ],
      ),
    ).toEqual([['first'], []]);
  });
});
