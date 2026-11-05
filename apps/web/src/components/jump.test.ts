import type { Turn, TurnDetail } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { jumpToTool, useUi } from '../state/selection';
import { buildRows } from './ledger-rows';

describe('jump to a tool call (search ?call=)', () => {
  it('expands its turn, selects the call and focuses the ledger row that renders it', () => {
    const sid = 'codex:00000000-0000-4000-8000-000000000001';
    const turns = Array.from({ length: 30 }, (_, seq) => ({ seq, status: 'completed' }) as Turn);
    const detail = {
      turn: turns[2],
      steps: [{ seq: 7, seqInTurn: 0, contextEpoch: 0 }],
      blocks: [],
      toolCalls: [{ nativeCallId: 'call_x', stepSeq: 7, name: 'exec', status: 'ok' }],
      hooks: [],
      compactions: [],
    } as unknown as TurnDetail;
    useUi.getState().reset();
    jumpToTool(sid, 2, 'call_x');
    const ui = useUi.getState();
    expect(ui.selected).toEqual({ kind: 'tool', sessionId: sid, turnSeq: 2, callId: 'call_x' });
    // Turn 2 of 30 is collapsed by default; the jump expanded it.
    const turnId = `${sid}#t2`;
    expect(ui.expandedTurns[turnId]).toBe(true);
    const rows = buildRows(sid, {
      turnsBySession: new Map([[sid, turns]]),
      details: new Map([[turnId, detail]]),
      isTurnExpanded: (id, _t, i, n) => ui.expandedTurns[id] ?? (n <= 20 || i >= n - 3),
      expandedSubagents: {},
    });
    const row = rows.find((r) => r.key === ui.focus);
    expect(row?.kind).toBe('tool');
    // The row the Ledger highlights: same session and call id as the selection.
    if (row?.kind !== 'tool' || ui.selected?.kind !== 'tool') throw new Error('no tool row');
    expect(row.sessionId).toBe(ui.selected.sessionId);
    expect(row.tool.nativeCallId).toBe(ui.selected.callId);
  });
});
