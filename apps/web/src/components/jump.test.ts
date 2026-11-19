import type { Turn, TurnDetail } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { parseRoute, sessionHref } from '../router';
import { jumpToCompaction, jumpToStep, jumpToTool, jumpToTurn, useUi } from '../state/selection';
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

describe('jump to a compaction (a search hit in its prompt, ?compaction=)', () => {
  it('the link round-trips through the router and selects the compaction row of that turn', () => {
    const sid = 'claude:00000000-0000-4000-8000-000000000002';
    const href = sessionHref(sid, { turn: 3, compaction: 0 });
    const route = parseRoute(href);
    expect(route).toEqual({ page: 'session', sessionId: sid, jump: { turn: 3, compaction: 0 } });
    useUi.getState().reset();
    // As the session page does for `?compaction=`: the detail opens on 摘要, where the prompt is.
    jumpToCompaction(sid, 3, 0, 'summary');
    const ui = useUi.getState();
    expect(ui.selected).toEqual({
      kind: 'compaction',
      sessionId: sid,
      turnSeq: 3,
      seq: 0,
      tab: 'summary',
    });
    const turns = Array.from({ length: 30 }, (_, seq) => ({ seq, status: 'completed' }) as Turn);
    const turnId = `${sid}#t3`;
    const detail = {
      turn: turns[3],
      steps: [{ seq: 9, seqInTurn: 0, contextEpoch: 1 }],
      blocks: [],
      toolCalls: [],
      hooks: [],
      compactions: [{ sessionId: sid, seq: 0, beforeStepSeq: 9, missing: [] }],
    } as unknown as TurnDetail;
    const rows = buildRows(sid, {
      turnsBySession: new Map([[sid, turns]]),
      details: new Map([[turnId, detail]]),
      isTurnExpanded: (id, _t, i, n) => ui.expandedTurns[id] ?? (n <= 20 || i >= n - 3),
      expandedSubagents: {},
    });
    expect(rows.find((r) => r.key === ui.focus)?.kind).toBe('compaction');
  });
});

describe('session page tab', () => {
  const sid = 'claude:00000000-0000-4000-8000-000000000003';
  it.each([
    ['step', () => jumpToStep(sid, 0, 1)],
    ['turn', () => jumpToTurn(sid, 0)],
    ['tool', () => jumpToTool(sid, 0, 'call_x')],
    ['compaction', () => jumpToCompaction(sid, 0, 0)],
  ])('a jump to a %s switches to the ledger', (_kind, jump) => {
    useUi.getState().reset();
    useUi.getState().setSessionTab('compactions');
    jump();
    expect(useUi.getState().sessionTab).toBe('ledger');
  });

  it('a new session starts on the ledger', () => {
    useUi.getState().setSessionTab('compactions');
    useUi.getState().reset();
    expect(useUi.getState().sessionTab).toBe('ledger');
  });
});
