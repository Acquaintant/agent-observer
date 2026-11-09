/** Raw API bodies (design.md §4.4): index lines and request bodies, as tolerant as the format is loose. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinRawRequest, parseJsonExact } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { parseRawIndexLine, splitRawRequest } from '../src/raw-body';

const DIR = join(import.meta.dirname, '../../../fixtures/claude-code/raw-bodies/raw-bodies');
const index = readFileSync(join(DIR, 'index.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => parseRawIndexLine(JSON.parse(l)));

describe('parseRawIndexLine', () => {
  it('reads every line of the fixture', () => {
    expect(index).toHaveLength(6);
    expect(index.map((e) => e?.querySource)).toEqual([
      'sdk',
      'sdk',
      'sdk',
      'sdk',
      'compact',
      'sdk',
    ]);
    for (const e of index) {
      expect(e?.sessionId).toBe('81ef124f-c95f-4fde-8182-b1b52230c0ce');
      expect(e?.requestId).toMatch(/^req_/);
      expect(e?.messageId).toMatch(/^msg_/);
      expect(e?.at).toBeGreaterThan(1_700_000_000_000);
      expect(e?.requestFile).toMatch(/\.request\.json$/);
      expect(e?.responseFile).toBe(`${e?.requestId}.response.json`);
      expect(e?.extra).toBeUndefined();
    }
  });

  it('keeps what it does not know and refuses what is not an entry', () => {
    expect(
      parseRawIndexLine({
        session_id: 's',
        request_id: 'r',
        brand_new: [1],
        query_source: 7,
        timestamp: 'x',
      }),
    ).toEqual({
      sessionId: 's',
      requestId: 'r',
      querySource: 'unknown',
      at: 0,
      extra: { brand_new: [1] },
    });
    for (const bad of [
      null,
      1,
      'x',
      [],
      {},
      { session_id: 's' },
      { request_id: 'r' },
      { session_id: '', request_id: 'r' },
    ]) {
      expect(parseRawIndexLine(bad)).toBeNull();
    }
  });
});

/**
 * The request as the store gives it back: split, every stored text through JSON once more (as
 * blobs and columns are), joined.
 */
function roundTrip(text: string, sessionId?: string): string {
  const s = splitRawRequest(parseJsonExact(text), sessionId);
  if (!s) throw new Error('not a request');
  const stored = <T>(v: T): T => parseJsonExact(JSON.stringify(v)) as T;
  return JSON.stringify(
    joinRawRequest({
      params: stored(s.params),
      layout: stored(s.layout),
      parts: s.parts.map((p) => ({ kind: p.kind, value: parseJsonExact(p.json) })),
      cacheMarks: stored(s.cacheMarks),
    }),
  );
}

/** What must come back: the request, compact, without `metadata.user_id`. */
function expected(text: string): string {
  const o = parseJsonExact(text) as Record<string, unknown>;
  const meta = o.metadata;
  if (meta !== null && typeof meta === 'object' && !Array.isArray(meta))
    delete (meta as Record<string, unknown>).user_id;
  return JSON.stringify(o);
}

describe('splitRawRequest', () => {
  it('takes every fixture request apart, and joined again it is the file', () => {
    const files = readdirSync(DIR).filter((n) => n.endsWith('.request.json'));
    expect(files).toHaveLength(6);
    for (const f of files) {
      const text = readFileSync(join(DIR, f), 'utf8');
      const body = JSON.parse(text) as Record<string, unknown>;
      const s = splitRawRequest(body);
      if (!s) throw new Error(f);
      // The pieces carry no cache markers (they move between requests)…
      expect(s.parts.some((p) => p.json.includes('cache_control'))).toBe(false);
      expect(text.split('"cache_control"').length - 1).toBe(s.cacheMarks.length);
      // …the parameters no account ids, and the layout says how it was sent.
      expect(JSON.stringify(s.params)).not.toContain('user_id');
      expect(s.layout.keys).toEqual(Object.keys(body));
      expect(s.layout.pieces).toEqual(
        ['system', 'tools', 'messages'].filter((k) => Array.isArray(body[k])),
      );
      expect(
        s.parts.filter((p) => p.kind === 'tool').every((p) => typeof p.name === 'string'),
      ).toBe(true);
      // Joined again: the same JSON, key for key and in the same order.
      expect(roundTrip(text)).toBe(expected(text));
      // The embedded user_id names this session: it is not an account value.
      const mine = splitRawRequest(body, '81ef124f-c95f-4fde-8182-b1b52230c0ce');
      expect(mine?.privateValues).toHaveLength(2);
      expect(mine?.privateValues).not.toContain('81ef124f-c95f-4fde-8182-b1b52230c0ce');
    }
  });

  it('reads the thread, the account values of metadata.user_id and the last user message', () => {
    const SESSION = '81ef124f-c95f-4fde-8182-b1b52230c0ce';
    const ACCOUNT = 'f3a1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const s = splitRawRequest(
      {
        model: 'm',
        system: 'one string',
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Summarise' },
              { type: 'tool_result', content: 'x' },
              { type: 'text', text: 'the conversation.' },
            ],
          },
          { role: 'system', content: [{ type: 'text', text: 'a trailing reminder' }] },
        ],
        metadata: {
          user_id: JSON.stringify({
            device_id: 'd'.repeat(64),
            account_uuid: ACCOUNT,
            session_id: SESSION,
          }),
          trace: 't',
        },
        thread: { type: 'continue', previous_message_id: 'msg_prev' },
      },
      SESSION,
    );
    expect(s?.thread).toEqual({ type: 'continue', previousMessageId: 'msg_prev' });
    expect(s?.privateValues.sort()).toEqual([ACCOUNT, 'd'.repeat(64)].sort());
    expect(s?.params).toEqual({
      model: 'm',
      metadata: { trace: 't' },
      thread: { type: 'continue', previous_message_id: 'msg_prev' },
    });
    expect(s?.layout).toEqual({
      keys: ['model', 'system', 'messages', 'metadata', 'thread'],
      pieces: ['system', 'messages'],
      systemString: true,
    });
    expect(s?.parts.map((p) => [p.kind, p.role])).toEqual([
      ['system', undefined],
      ['message', 'user'],
      ['message', 'assistant'],
      ['message', 'user'],
      ['message', 'system'],
    ]);
    // For a compact call this is the compaction prompt: the instruction (the last user
    // message), not what other roles say after it.
    expect(s?.lastUserText).toBe('Summarise\n\nthe conversation.');
    // The older one-string form of user_id; a metadata that held nothing else stays as `{}`
    // (the request did send the key).
    const old = splitRawRequest(
      {
        messages: [],
        metadata: { user_id: `user_${'a'.repeat(64)}_account_${ACCOUNT}_session_${SESSION}` },
      },
      SESSION,
    );
    expect(old?.privateValues.sort()).toEqual([ACCOUNT, 'a'.repeat(64)].sort());
    expect(old?.params).toEqual({ metadata: {} });
    expect(old?.lastUserText).toBeNull();
    // Not seen so far, but nothing says it must be a string: the object itself.
    const obj = splitRawRequest({ metadata: { user_id: { device_id: 'devdevdevdev1234' } } });
    expect(obj?.privateValues).toEqual(['devdevdevdev1234']);
    expect(obj?.params).toEqual({ metadata: {} });
  });

  it('tolerates any shape', () => {
    for (const bad of [null, 1, 'x', []]) expect(splitRawRequest(bad)).toBeNull();
    expect(splitRawRequest({})).toEqual({
      params: {},
      layout: { keys: [], pieces: [] },
      parts: [],
      cacheMarks: [],
      privateValues: [],
      lastUserText: null,
    });
    // The same block with and without a marker is the same piece.
    const block = { type: 'text', text: 'same' };
    const marked = splitRawRequest({
      messages: [
        { role: 'user', content: [block, { ...block, cache_control: { type: 'ephemeral' } }] },
      ],
    });
    const plain = splitRawRequest({ messages: [{ role: 'user', content: [block, block] }] });
    expect(marked?.parts[0]?.json).toBe(plain?.parts[0]?.json);
    expect(marked?.cacheMarks).toEqual([
      { part: 0, path: ['content', 1], value: { type: 'ephemeral' }, index: 2 },
    ]);
    // `system`, `tools`, `messages` of a shape that is not a list of pieces stay parameters.
    const odd = splitRawRequest({
      system: 7,
      tools: 'no',
      messages: [null, 3, { content: 5 }],
      metadata: null,
      thread: 'x',
    });
    expect(odd?.parts.map((p) => p.kind)).toEqual(['message', 'message', 'message']);
    expect(odd?.params).toEqual({ system: 7, tools: 'no', metadata: null, thread: 'x' });
    expect(odd?.layout.pieces).toEqual(['messages']);
    expect(odd?.thread).toBeUndefined();
  });
});

describe('a request comes back as it was sent', () => {
  const mk = { cache_control: { type: 'ephemeral' } };
  const cases: Record<string, string> = {
    'no markers at all': JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
    }),
    'system as a string': JSON.stringify({
      model: 'm',
      system: 'you are helpful',
      messages: [{ role: 'user', content: 'hi' }],
    }),
    'an empty system string': JSON.stringify({ system: '', messages: [] }),
    'empty system and tools arrays': JSON.stringify({
      model: 'm',
      system: [],
      tools: [],
      messages: [{ role: 'user', content: 'hi' }],
    }),
    'an empty messages array': JSON.stringify({ model: 'm', messages: [] }),
    'no messages key': JSON.stringify({
      model: 'm',
      system: [{ type: 'text', text: 's' }],
      prompt: 'legacy',
    }),
    'keys in another order': JSON.stringify({
      tools: [{ name: 't' }],
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      model: 'm',
      system: [{ type: 'text', text: 's' }],
    }),
    'markers on system, tools and nested blocks, anywhere among the keys': JSON.stringify({
      model: 'm',
      system: [
        { type: 'text', text: 'a', ...mk },
        { cache_control: { type: 'ephemeral', ttl: '1h' }, type: 'text', text: 'b' },
      ],
      tools: [{ name: 't1', ...mk, description: 'd', input_schema: { type: 'object' } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', ...mk, text: 'x' },
            {
              type: 'tool_result',
              tool_use_id: 'u',
              content: [{ type: 'text', text: 'r', ...mk }],
              ...mk,
            },
          ],
          ...mk,
        },
      ],
    }),
    'a top-level cache_control parameter': JSON.stringify({
      model: 'm',
      ...mk,
      messages: [{ role: 'user', content: 'hi' }],
    }),
    'a key named cache_control in a tool input and a schema': JSON.stringify({
      tools: [
        {
          name: 't',
          input_schema: {
            type: 'object',
            properties: { cache_control: { type: 'string' }, z: { type: 'number' } },
          },
        },
      ],
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'u', name: 't', input: { cache_control: 'x', z: 1 } }],
        },
      ],
    }),
    'cache_control with null and non-object values': JSON.stringify({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'x', cache_control: null },
            { type: 'text', text: 'y', cache_control: 'weird' },
          ],
        },
      ],
    }),
    'the same message twice, the marker on the second only': JSON.stringify({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'same' }] },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: [{ type: 'text', text: 'same', ...mk }] },
      ],
    }),
    'metadata with other keys': JSON.stringify({
      metadata: { user_id: '{"device_id":"dddddddddddd","session_id":"s"}', trace: 't1' },
      messages: [{ role: 'user', content: 'hi' }],
    }),
    'metadata with only user_id': JSON.stringify({ metadata: { user_id: 'x_y' }, messages: [] }),
    'metadata.user_id as an object': JSON.stringify({
      metadata: { user_id: { device_id: 'devdevdevdev1234' } },
      messages: [],
    }),
    'metadata that is not an object': JSON.stringify({ metadata: 'm', messages: [] }),
    'entries that are not objects, odd values': JSON.stringify({
      system: ['plain string block', { type: 'text', text: 't' }, null],
      tools: [null, { name: 't' }, 4],
      messages: ['bare string', { role: 'user', content: null }, 7, [], {}],
      temperature: 0.1,
      unicode: 'é😀  ',
      nested: { a: [1, { b: null }], c: {} },
      nothing: null,
    }),
    'system, tools and messages that are not lists': JSON.stringify({
      system: { type: 'text' },
      tools: 'none',
      messages: 3,
    }),
    // Written by hand: JSON.stringify could not produce these numbers.
    'numbers JavaScript cannot hold':
      '{"model":"m","big":12345678901234567890,"neg":-98765432109876543210,"float":1.0,' +
      '"exp":1e3,"zero":-0,"small":0.1,"messages":[{"role":"user","content":[{"type":"text",' +
      '"text":"x","n":90071992547409931,"cache_control":{"type":"ephemeral","ttl":3.00}}]}],' +
      '"tools":[{"name":"t","limit":18446744073709551615}],"max_tokens":128000}',
  };
  for (const [name, text] of Object.entries(cases)) {
    it(name, () => {
      expect(roundTrip(text)).toBe(expected(text));
    });
  }

  it('keeps the text of numbers JavaScript cannot hold, in parameters and in pieces', () => {
    const back = roundTrip(cases['numbers JavaScript cannot hold'] as string);
    for (const exact of [
      '"big":12345678901234567890',
      '"neg":-98765432109876543210',
      '"float":1.0',
      '"exp":1e3',
      '"zero":-0',
      '"n":90071992547409931',
      '"ttl":3.00',
      '"limit":18446744073709551615',
      '"max_tokens":128000',
    ])
      expect(back).toContain(exact);
  });

  it('whatever the shape: generated requests', () => {
    let seed = 20261109;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)] as T;
    const shuffle = <T>(xs: T[]): T[] => {
      for (let i = xs.length - 1; i > 0; i--) {
        const j = rnd(i + 1);
        [xs[i], xs[j]] = [xs[j] as T, xs[i] as T];
      }
      return xs;
    };
    const marker = () => pick([{ type: 'ephemeral' }, { type: 'ephemeral', ttl: '1h' }, null, 5]);
    /** An object with its keys in a random order, sometimes with a marker among them. */
    const obj = (entries: [string, unknown][], mark = rnd(3) === 0): Record<string, unknown> =>
      Object.fromEntries(shuffle(mark ? [...entries, ['cache_control', marker()]] : entries));
    const block = (depth = 0): unknown =>
      pick([
        () =>
          obj([
            ['type', 'text'],
            ['text', `t${rnd(50)}`],
          ]),
        () =>
          obj([
            ['type', 'tool_use'],
            ['id', `u${rnd(9)}`],
            ['input', { cache_control: rnd(2), q: 'x' }],
          ]),
        () =>
          obj([
            ['type', 'tool_result'],
            ['content', depth < 2 && rnd(2) ? [block(depth + 1), block(depth + 1)] : 'out'],
          ]),
        () => 'a bare string',
        () => null,
      ])();
    const message = (): unknown =>
      pick([
        () =>
          obj([
            ['role', pick(['user', 'assistant', 'system'])],
            ['content', `m${rnd(50)}`],
          ]),
        () =>
          obj([
            ['role', pick(['user', 'assistant'])],
            ['content', Array.from({ length: rnd(4) }, () => block())],
          ]),
        () => rnd(100),
        () => null,
      ])();
    const tool = (): unknown =>
      pick([
        () =>
          obj([
            ['name', `tool${rnd(5)}`],
            ['input_schema', { type: 'object', properties: { cache_control: { type: 'string' } } }],
          ]),
        () => null,
      ])();
    const value: Record<string, () => unknown> = {
      model: () => 'm',
      max_tokens: () => rnd(100000),
      stream: () => rnd(2) === 0,
      cache_control: marker,
      thread: () =>
        pick([{ type: 'create' }, { type: 'continue', previous_message_id: 'msg_1' }, 'x']),
      system: () =>
        pick([
          () => 'one string',
          () => [],
          () => Array.from({ length: 1 + rnd(3) }, () => block()),
          () => 7,
        ])(),
      tools: () => pick([() => [], () => Array.from({ length: 1 + rnd(3) }, tool), () => null])(),
      messages: () =>
        pick([() => [], () => Array.from({ length: 1 + rnd(5) }, message), () => 'no'])(),
      metadata: () =>
        pick([
          () => ({ user_id: '{"device_id":"dddddddddddd","session_id":"s"}' }),
          () => ({ trace: 't', user_id: 'user_x', more: { user_id: 'kept: not the top one' } }),
          () => null,
          () => ({}),
        ])(),
    };
    for (let i = 0; i < 400; i++) {
      const keys = shuffle(Object.keys(value)).slice(0, rnd(Object.keys(value).length + 1));
      const text = JSON.stringify(Object.fromEntries(keys.map((k) => [k, value[k]?.()])));
      expect(roundTrip(text), text).toBe(expected(text));
    }
  });
});
