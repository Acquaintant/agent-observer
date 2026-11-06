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

describe('redactValues: values cut off by truncation', () => {
  const email = 'jane.roe.dev@corp.example';
  const uuid = '0f0e0d0c-0b0a-4009-8807-060504030201';
  const values = [email, uuid];
  it('masks a cut-off start at the end and a cut-off end at the start', async () => {
    const { redactValues } = await import('../src/privacy');
    // A 512-char preview that ends 34 of 36 chars into a uuid.
    const preview = `${'x '.repeat(239)}org ${uuid.slice(0, 34)}`;
    const masked = redactValues(preview, values);
    expect(masked.endsWith('org [redacted:account]')).toBe(true);
    expect(masked).not.toContain(uuid.slice(0, 8));
    // Upper case too (uuids and e-mails are case-insensitive).
    expect(redactValues(`id ${uuid.slice(0, 20).toUpperCase()}`, values)).toBe(
      'id [redacted:account]',
    );
    // Mid-email cut, with and without an ellipsis marker.
    expect(redactValues(`mail ${email.slice(0, 15)}`, values)).toBe('mail [redacted:email]');
    expect(redactValues(`mail ${email.slice(0, 15)}…`, values)).toBe('mail [redacted:email]…');
    // A slice that starts mid-value.
    expect(redactValues(`${uuid.slice(10)} was the org`, values)).toBe(
      '[redacted:account] was the org',
    );
    expect(redactValues(`…${email.slice(6)} wrote`, values)).toBe('…[redacted:email] wrote');
    // The bare local part, cut: only where the string looks cut (a marker or a cap length),
    // and word-bounded on its open side.
    expect(redactValues('by jane.roe.d…', values)).toBe('by [redacted:email]…');
    expect(redactValues('by jane.roe.d', values)).toBe('by jane.roe.d');
    const capped = `${'y'.repeat(512 - 'by jane.roe.d'.length)}by jane.roe.d`;
    expect(capped).toHaveLength(512);
    expect(redactValues(capped, values).endsWith('by [redacted:email]')).toBe(true);
    // Letter-adjacent: another word, as for whole local parts.
    expect(redactValues('xjane.roe.d', values)).toBe('xjane.roe.d');
    // A cut e-mail inside an identifier keeps the id (no local-part masking there).
    expect(redactValues('jane.roe.dev@co', values, { localParts: false })).toBe('[redacted:email]');
    expect(redactValues('id-jane.roe.d', values, { localParts: false })).toBe('id-jane.roe.d');
  });
  it('does not mask runs that only resemble a value away from the string ends', async () => {
    const { redactValues } = await import('../src/privacy');
    const text = `the prefix ${uuid.slice(0, 12)} appears mid-text, not at an end`;
    expect(redactValues(text, values)).toBe(text);
    // Shorter than 8 characters at an end: kept.
    expect(redactValues(`build ${uuid.slice(0, 7)}`, values)).toBe(`build ${uuid.slice(0, 7)}`);
    expect(redactValues(`${email.slice(-7)} rocks`, values)).toBe(`${email.slice(-7)} rocks`);
  });
  it('reviewer examples: no bare domains, no mid-sentence local-part prefixes', async () => {
    const { redactValues } = await import('../src/privacy');
    const vs = ['jdoeexample@gmail.com', 'jane.roe.dev@corp.example'];
    // A start of the string must reach past the `@` into the local part.
    expect(redactValues('gmail.com… is a mail host', vs)).toBe('gmail.com… is a mail host');
    expect(redactValues('…gmail.com is a mail host', vs)).toBe('…gmail.com is a mail host');
    expect(redactValues('@corp.example handles it', vs)).toBe('@corp.example handles it');
    expect(redactValues('e.dev@corp.example handles it', vs)).toBe('[redacted:email] handles it');
    expect(redactValues('e@gmail.com wrote', vs)).toBe('[redacted:email] wrote');
    // Local-part prefixes at the end only where the string looks cut.
    expect(redactValues('run jdoeexamp', vs)).toBe('run jdoeexamp');
    expect(redactValues('run jdoeexamp...', vs)).toBe('run [redacted:email]...');
    // The address itself, cut after the `@`, is masked anywhere at the end.
    expect(redactValues('mail jdoeexample@gm', vs)).toBe('mail [redacted:email]');
  });
});
