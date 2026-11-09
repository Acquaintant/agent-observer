/** Raw request helpers shared by ingest, the stores and the web app (design.md §4.4, §5.3). */
import { describe, expect, it } from 'vitest';
import {
  isRawJson,
  joinRawRequest,
  parseJsonExact,
  pickSummaryCall,
  rawResponseContentJson,
  rawResponseText,
  restoreCacheMarks,
  SUMMARY_MATCH_CHARS,
  SUMMARY_MATCH_LINES,
  scrubPrivate,
  summaryOverlap,
} from '../src/index';

describe('parseJsonExact', () => {
  it('keeps the text of numbers JavaScript cannot hold and leaves the others numbers', () => {
    const text = '{"a":12345678901234567890,"b":1.0,"c":[1e3,-0,7,0.5],"d":"12345678901234567890"}';
    const v = parseJsonExact(text) as { a: unknown; b: unknown; c: unknown[]; d: unknown };
    expect(JSON.stringify(v)).toBe(text);
    expect(isRawJson(v.a)).toBe(true);
    expect(isRawJson(v.b)).toBe(true);
    expect(v.c[2]).toBe(7);
    expect(v.c[3]).toBe(0.5);
    expect(v.d).toBe('12345678901234567890');
    expect(() => parseJsonExact('{')).toThrow();
  });

  it('a key named __proto__ is data: the masked copy keeps it and gets no other prototype', () => {
    const v = parseJsonExact(
      '{"__proto__":{"mail":"jane.roe@example.org","polluted":true},"x":{"__proto__":1},"accountUuid":"u"}',
    );
    const out = scrubPrivate(v, ['jane.roe@example.org']) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['__proto__', 'x']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(out)).toMatch(
      /^\{"__proto__":\{"mail":"\[redacted:[^"]+\]","polluted":true\},"x":\{"__proto__":1\}\}$/,
    );
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('such a number goes through the privacy filter as it is', () => {
    const v = parseJsonExact('{"n":12345678901234567890,"mail":"x jane.roe@example.org y"}');
    expect(JSON.stringify(scrubPrivate(v, ['jane.roe@example.org']))).toMatch(
      /^\{"n":12345678901234567890,"mail":"x \[redacted:[^"]+\] y"\}$/,
    );
  });
});

describe('restoreCacheMarks / joinRawRequest', () => {
  it('puts a marker back at its position among the keys', () => {
    const parts: unknown[] = [{ role: 'user', content: [{ type: 'text', text: 'x' }] }];
    restoreCacheMarks(parts, [{ part: 0, path: ['content', 0], value: { type: 'e' }, index: 1 }]);
    expect(JSON.stringify(parts[0])).toBe(
      '{"role":"user","content":[{"type":"text","cache_control":{"type":"e"},"text":"x"}]}',
    );
    // Without a position (or one past the end): last. A path that leads nowhere: ignored.
    const more: unknown[] = [{ a: 1 }, 'text', null];
    restoreCacheMarks(more, [
      { part: 0, path: [], value: 1 },
      { part: 1, path: [], value: 1 },
      { part: 2, path: ['x', 3], value: 1 },
      { part: 9, path: [], value: 1 },
    ]);
    expect(more).toEqual([{ a: 1, cache_control: 1 }, 'text', null]);
  });

  it('follows the layout; without one, the order Claude Code sends', () => {
    const parts = [
      { kind: 'system' as const, value: 'be brief' },
      { kind: 'message' as const, value: { role: 'user', content: 'hi' } },
    ];
    expect(
      JSON.stringify(
        joinRawRequest({
          params: { model: 'm', metadata: {}, __proto__: null },
          layout: {
            keys: ['messages', 'model', 'tools', 'system', 'metadata', 'gone'],
            pieces: ['system', 'tools', 'messages'],
            systemString: true,
          },
          parts,
          cacheMarks: [],
        }),
      ),
    ).toBe(
      '{"messages":[{"role":"user","content":"hi"}],"model":"m","tools":[],"system":"be brief","metadata":{}}',
    );
    expect(
      JSON.stringify(
        joinRawRequest({
          params: { max_tokens: 1, model: 'm' },
          layout: null,
          parts,
          cacheMarks: [],
        }),
      ),
    ).toBe(
      '{"model":"m","messages":[{"role":"user","content":"hi"}],"system":["be brief"],"max_tokens":1}',
    );
  });
});

describe('captured responses', () => {
  const response = {
    id: 'msg_1',
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: 'The summary.' },
      { type: 'tool_use', id: 't', name: 'x', input: {} },
      { type: 'text', text: 'More.' },
    ],
    usage: { input_tokens: 5 },
  };

  it('the text and the content blocks of a response', () => {
    expect(rawResponseText(response)).toBe('The summary.\n\nMore.');
    expect(rawResponseContentJson(response)).toBe(JSON.stringify(response.content));
    for (const odd of [null, 'x', [], {}, { content: 'text' }, { content: [] }]) {
      expect(rawResponseText(odd)).toBe('');
      expect(rawResponseContentJson(odd)).toBeNull();
    }
  });

  it('the summary call is the one whose lines the transcript summary holds', () => {
    // As Claude Code does it: the analysis is dropped, the tags rewritten, its own words around.
    const model =
      '<analysis>\nThinking about what happened in order.\n</analysis>\n\n<summary>\n' +
      '1. Primary request: the user asked for a report.\n2. Files: a.ts and b.ts were changed.\n</summary>';
    const summary =
      'This session is being continued from a previous conversation.\nSummary:\n' +
      '1. Primary request: the user asked for a report.\n2. Files: a.ts and b.ts were changed.\n\nPlease continue.';
    expect(summary.includes(model)).toBe(false);
    expect(summaryOverlap(model, summary)).toBe(
      '1. Primary request: the user asked for a report.'.length +
        '2. Files: a.ts and b.ts were changed.'.length,
    );
    const real = { id: 'real', text: model };
    // A first call that returned one character (found in any summary): it does not count.
    expect(summaryOverlap('T', summary)).toBe(0);
    expect(pickSummaryCall([{ id: 'tiny', text: 'T' }, real], summary)).toBe('real');
    expect(pickSummaryCall([real, { id: 'tiny', text: 'T' }], summary)).toBe('real');
    // A longer response that is not what the summary holds does not win.
    expect(pickSummaryCall([real, { id: 'other', text: 'x'.repeat(5000) }], summary)).toBe('real');
    // Two that are found: the one more of which is.
    const part = { id: 'part', text: '1. Primary request: the user asked for a report.' };
    expect(pickSummaryCall([part, real], summary)).toBe('real');
    expect(pickSummaryCall([real, part], summary)).toBe('real');
    // None found in the summary (or no summary): the longest response.
    const a = { id: 'a', text: 'short' };
    const b = { id: 'b', text: 'a longer text that is elsewhere' };
    expect(pickSummaryCall([a, b], summary)).toBe('b');
    expect(pickSummaryCall([b, a], null)).toBe('b');
    // Nothing to read (the responses expired): the last call.
    expect(
      pickSummaryCall(
        [
          { id: 'a', text: null },
          { id: 'b', text: '' },
        ],
        summary,
      ),
    ).toBe('b');
    expect(pickSummaryCall([{ id: 'a', text: null }, b], null)).toBe('b');
    expect(pickSummaryCall([], summary)).toBeNull();
  });

  it('only the head of a huge response is compared', () => {
    const line = 'A line that the summary record has, word for word.';
    const summary = `Summary:\n${line}\n`;
    expect(summaryOverlap(line, summary)).toBe(line.length);
    // Past the first lines / characters of a response nothing is looked for.
    expect(summaryOverlap(`${'x\n'.repeat(SUMMARY_MATCH_LINES)}${line}`, summary)).toBe(0);
    expect(summaryOverlap(`${'y'.repeat(SUMMARY_MATCH_CHARS)}\n${line}`, summary)).toBe(0);
    expect(summaryOverlap(`${'x\n'.repeat(SUMMARY_MATCH_LINES - 2)}${line}`, summary)).toBe(
      line.length,
    );
    // A response near the file limit is answered at once (not lines × summary length).
    const big = `${line}\n`.repeat(1_000_000);
    const t = performance.now();
    expect(summaryOverlap(big, 'z'.repeat(2_000_000))).toBe(0);
    expect(performance.now() - t).toBeLessThan(5000);
  });
});
