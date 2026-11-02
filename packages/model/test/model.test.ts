import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ContentFlags,
  decodeContentFlags,
  emptySessionStats,
  encodeContentFlags,
  hasContentFlag,
  isEventOf,
  isObsEventType,
  OBS_EVENT_TYPES,
  type ObsEvent,
  type ObsEventType,
  rawRefOf,
} from '../src/index';

describe('ObsEvent', () => {
  it('lists exactly the event types of design.md §3.2', () => {
    expect([...OBS_EVENT_TYPES].sort()).toEqual(
      [
        'session/start',
        'turn/start',
        'step/start',
        'step/output',
        'step/usage',
        'tool/call',
        'tool/result',
        'hook/run',
        'request/header',
        'compaction/start',
        'compaction/summary',
        'compaction/end',
        'subagent/link',
        'turn/end',
        'unknown',
      ].sort(),
    );
    expect(isObsEventType('tool/call')).toBe(true);
    expect(isObsEventType('tool/whatever')).toBe(false);
  });

  it('is a discriminated union covering every type', () => {
    expectTypeOf<ObsEvent['type']>().toEqualTypeOf<ObsEventType>();
    const raw = { fileId: 1, line: 0, offset: 0, len: 10 };
    const e: ObsEvent = { type: 'unknown', time: 0, raw, json: { a: 1 } };
    expect(isEventOf(e, 'unknown')).toBe(true);
    expect(isEventOf(e, 'turn/end')).toBe(false);
  });
});

describe('content flags', () => {
  it('encodes and decodes bit flags', () => {
    const bits = encodeContentFlags(['meta', 'encrypted']);
    expect(bits).toBe(ContentFlags.meta | ContentFlags.encrypted);
    expect(decodeContentFlags(bits)).toEqual(['meta', 'encrypted']);
    expect(hasContentFlag(bits, 'encrypted')).toBe(true);
    expect(hasContentFlag(bits, 'compactSummary')).toBe(false);
  });
});

describe('helpers', () => {
  it('copies only RawRef fields', () => {
    expect(rawRefOf({ fileId: 1, line: 2, offset: 3, len: 4, json: {} } as never)).toEqual({
      fileId: 1,
      line: 2,
      offset: 3,
      len: 4,
    });
  });

  it('creates empty stats', () => {
    expect(emptySessionStats().usage.input).toBe(0);
    expect(emptySessionStats()).not.toBe(emptySessionStats());
  });
});
