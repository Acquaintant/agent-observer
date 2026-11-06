/**
 * Tool calls that never get a result (design.md §3.1): a turn that ends interrupted / with an
 * error ends them as `interrupted`; a late result still completes them.
 */
import type { ObsEvent, RawRef, SessionId, ToolCall } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { Assembler } from '../src/assembler';

const SID = 'codex:00000000-0000-4000-8000-000000000001' as SessionId;
let line = 0;
const raw = (): RawRef => ({ fileId: 1, line, offset: line++ * 100, len: 99 });

function callIn(turn: string, id: string, time: number): ObsEvent[] {
  return [
    {
      type: 'turn/start',
      time,
      raw: raw(),
      trigger: 'human',
      nativeId: turn,
      blocks: [{ role: 'user', kind: 'text', text: 'go', nativeId: `${turn}-u` }],
    },
    { type: 'step/start', time, raw: raw(), nativeRequestId: `${turn}-m` },
    {
      type: 'tool/call',
      time,
      raw: raw(),
      nativeCallId: id,
      nativeRequestId: `${turn}-m`,
      name: 'exec',
      kind: 'shell',
      input: { cmd: 'sleep 100' },
    },
  ];
}

function run(events: ObsEvent[]): { tools: ToolCall[]; errors: number } {
  line = 0;
  const a = new Assembler({ sessionId: SID, agent: 'codex', nativeId: 'x', adapterVersion: 3 });
  a.apply(events);
  const rows = a.drain();
  const tools = new Map<number, ToolCall>();
  for (const t of rows.toolCalls) tools.set(t.seq, t);
  return { tools: [...tools.values()], errors: rows.sessions[0]?.statsDelta?.toolErrorCount ?? 0 };
}

describe('pending tool calls at the end of a turn', () => {
  for (const status of ['interrupted', 'error'] as const) {
    it(`a turn that ends ${status} ends its pending calls as interrupted`, () => {
      const { tools } = run([
        ...callIn('t1', 'c1', 1000),
        { type: 'turn/end', time: 4000, raw: raw(), status },
      ]);
      expect(tools[0]).toMatchObject({ status: 'interrupted', endedAt: 4000, durationMs: 3000 });
    });
  }

  it('a completed turn leaves them pending; a new prompt after a cut turn interrupts them', () => {
    expect(
      run([
        ...callIn('t1', 'c1', 1),
        { type: 'turn/end', time: 2, raw: raw(), status: 'completed' },
      ]).tools[0]?.status,
    ).toBe('pending');
    // No turn/end: the next prompt closes the open turn as interrupted (Claude Code's path).
    const { tools } = run([...callIn('t1', 'c1', 1), ...callIn('t2', 'c2', 5)]);
    expect(tools.map((t) => [t.nativeCallId, t.status])).toEqual([
      ['c1', 'interrupted'],
      ['c2', 'pending'],
    ]);
  });

  it('a late result still completes an auto-interrupted call (and counts its error once)', () => {
    const { tools, errors } = run([
      ...callIn('t1', 'c1', 1000),
      { type: 'turn/end', time: 2000, raw: raw(), status: 'interrupted' },
      {
        type: 'tool/result',
        time: 9000,
        raw: raw(),
        nativeCallId: 'c1',
        status: 'error',
        output: 'killed',
      },
    ]);
    expect(tools[0]).toMatchObject({ status: 'error', endedAt: 9000, durationMs: 8000 });
    expect(errors).toBe(1);
  });
});
