/**
 * What a final flush may emit (design.md §5.4 step 3). Ingest decides whether a file's held
 * output is already in the store by counting rows, which is sound only if a final flush that
 * emits anything adds at least one row (a step, a content block, a tool call, a turn, a
 * compaction) and never merely updates rows that exist. Pinned here for every prefix of the
 * fixture rollouts and for the synthetic shapes that hold output back.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredFile, ObsEvent, RawRecord } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from '../src/index';

const DIR = join(
  import.meta.dirname,
  '../../../fixtures/codex/subagent-compaction/sessions/2026/10/20',
);

function fileOf(name: string): DiscoveredFile {
  const id = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(
    name,
  )?.[1];
  return {
    agent: 'codex',
    path: join(DIR, name),
    rootPath: DIR,
    role: 'main',
    codec: 'none',
    nativeSessionId: id as string,
  };
}

/** The events that create a row of their own (everything else updates or closes one). */
const ADDS = new Set(['turn/start', 'step/start', 'tool/call', 'compaction/start']);
const addsRow = (e: ObsEvent): boolean =>
  ADDS.has(e.type) || ('blocks' in e && Array.isArray(e.blocks) && e.blocks.length > 0);

describe('Codex: a final flush that emits anything adds a row', () => {
  for (const name of readdirSync(DIR).filter((n) => n.endsWith('.jsonl'))) {
    it(`every prefix of ${name.slice(-17)}`, () => {
      const lines = readFileSync(join(DIR, name), 'utf8').split('\n').filter(Boolean);
      const records: RawRecord[] = [];
      let offset = 0;
      lines.forEach((l, line) => {
        records.push({ fileId: 1, line, offset, len: Buffer.byteLength(l), json: JSON.parse(l) });
        offset += Buffer.byteLength(l) + 1;
      });
      let held = 0;
      const kinds = new Set<string>();
      for (let n = 1; n <= records.length; n++) {
        const p = codexAdapter.createParser({
          file: fileOf(name),
          fileId: 1,
          startOffset: 0,
          startLine: 0,
        });
        for (const r of records.slice(0, n)) p.push(r);
        // While the file may grow, nothing is emitted at its end.
        expect(p.flush(false), `prefix ${n}`).toEqual([]);
        const out = p.flush(true);
        if (out.length === 0) continue;
        held++;
        for (const e of out) kinds.add(e.type);
        expect(out.some(addsRow), `prefix ${n}: ${out.map((e) => e.type).join(',')}`).toBe(true);
        // And a second final flush has nothing left.
        expect(p.flush(true), `prefix ${n}`).toEqual([]);
      }
      // (The prefixes do hold output back: this is not vacuous.)
      expect(held).toBeGreaterThan(10);
      expect([...kinds]).toContain('step/start');
    });
  }

  it('the shapes that hold output back: a step without usage, a held usage, inherited history', () => {
    const ID = '00000000-0000-4000-8000-0000000000aa';
    const file: DiscoveredFile = {
      agent: 'codex',
      path: `/x/rollout-2026-01-01T00-00-00-${ID}.jsonl`,
      rootPath: '/x',
      role: 'main',
      codec: 'none',
      nativeSessionId: ID,
    };
    const meta = (extra: object = {}) => ({
      type: 'session_meta',
      payload: { id: ID, cwd: '/w', cli_version: '0.150.0', ...extra },
    });
    const ri = (payload: object) => ({ type: 'response_item', payload });
    const ev = (payload: object) => ({ type: 'event_msg', payload });
    const user = ri({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'go' }],
    });
    const call = ri({ type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{}' });
    const out = ri({ type: 'function_call_output', call_id: 'c1', output: 'x' });
    const usage = (id: string) =>
      ev({
        type: 'token_usage_record',
        response_id: id,
        usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 },
      });
    const started = ev({ type: 'task_started', turn_id: 't1' });
    const cases: Record<string, object[]> = {
      'a call without its usage record': [meta(), started, user, call],
      'a call and its output, no usage record': [meta(), started, user, call, out],
      'a usage record that came before its items (held)': [meta(), started, user, usage('r1')],
      'a second step after a finished one': [meta(), started, user, call, usage('r1'), out, call],
      'the history a fork inherited, no turn of its own': [
        meta({ forked_from_id: '00000000-0000-4000-8000-0000000000bb' }),
        ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier' }] }),
        ri({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'reply' }],
        }),
      ],
    };
    let ts = 0;
    const held: string[] = [];
    for (const [name, lines] of Object.entries(cases)) {
      const p = codexAdapter.createParser({ file, fileId: 1, startOffset: 0, startLine: 0 });
      let offset = 0;
      lines.forEach((l, line) => {
        const json = { timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ts++)).toISOString(), ...l };
        const len = JSON.stringify(json).length;
        p.push({ fileId: 1, line, offset, len, json });
        offset += len + 1;
      });
      expect(p.flush(false), name).toEqual([]);
      const flushed = p.flush(true);
      // Either nothing was held, or what is emitted brings a row with it.
      if (flushed.length > 0) {
        held.push(name);
        const kinds = flushed.map((e) => e.type).join(',');
        expect(flushed.some(addsRow), `${name}: ${kinds}`).toBe(true);
      }
      expect(p.flush(true), name).toEqual([]);
    }
    expect(held.length).toBeGreaterThanOrEqual(3);
    expect(held).toContain('a call without its usage record');
  });
});
