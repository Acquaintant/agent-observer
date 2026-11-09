/** UI state (Zustand): selected ledger item, expanded turns / subagents, focus and shading. */
import { create } from 'zustand';

export type Selection =
  | { kind: 'turn'; sessionId: string; turnSeq: number }
  | { kind: 'step'; sessionId: string; turnSeq: number; stepSeq: number }
  | { kind: 'tool'; sessionId: string; turnSeq: number; callId: string }
  | {
      kind: 'compaction';
      sessionId: string;
      turnSeq: number;
      seq: number;
      /** Open the detail on this tab (a search hit in the compaction prompt: 摘要). */
      tab?: 'summary';
    }
  | { kind: 'header'; sessionId: string; turnSeq: number; from?: string; to: string };

/** Ledger rows of one epoch shown dimmed: the content a selected compaction shadowed. */
export interface Shade {
  sessionId: string;
  epoch: number;
}

interface UiState {
  selected: Selection | null;
  expandedTurns: Record<string, boolean>;
  expandedSubagents: Record<string, boolean>;
  /** Ledger row key to scroll into view (set by the curve and jump links). */
  focus: string | null;
  shade: Shade | null;
  select(s: Selection | null): void;
  toggleTurn(turnId: string, current: boolean): void;
  expandTurn(turnId: string): void;
  toggleSubagent(sessionId: string): void;
  setFocus(key: string | null): void;
  setShade(shade: Shade | null): void;
  reset(): void;
}

export const useUi = create<UiState>((set) => ({
  selected: null,
  expandedTurns: {},
  expandedSubagents: {},
  focus: null,
  shade: null,
  select: (selected) => set({ selected }),
  toggleTurn: (id, current) =>
    set((s) => ({ expandedTurns: { ...s.expandedTurns, [id]: !current } })),
  expandTurn: (id) => set((s) => ({ expandedTurns: { ...s.expandedTurns, [id]: true } })),
  toggleSubagent: (id) =>
    set((s) => ({ expandedSubagents: { ...s.expandedSubagents, [id]: !s.expandedSubagents[id] } })),
  setFocus: (focus) => set({ focus }),
  setShade: (shade) => set({ shade }),
  reset: () =>
    set({ selected: null, expandedTurns: {}, expandedSubagents: {}, focus: null, shade: null }),
}));

/** Selects step `stepSeq` (of turn `turnSeq`), expands its turn and scrolls the ledger to it. */
export function jumpToStep(sessionId: string, turnSeq: number, stepSeq: number): void {
  const ui = useUi.getState();
  const turnId = `${sessionId}#t${turnSeq}`;
  ui.expandTurn(turnId);
  ui.select({ kind: 'step', sessionId, turnSeq, stepSeq });
  ui.setFocus(`${turnId}:s${stepSeq}`);
}

/** Selects and reveals turn `turnSeq` (for items without a step, e.g. a prompt). */
export function jumpToTurn(sessionId: string, turnSeq: number): void {
  const ui = useUi.getState();
  const turnId = `${sessionId}#t${turnSeq}`;
  ui.select({ kind: 'turn', sessionId, turnSeq });
  ui.setFocus(turnId);
}

/** Selects compaction `seq` (listed in turn `turnSeq`), expands the turn and scrolls to its row. */
export function jumpToCompaction(
  sessionId: string,
  turnSeq: number,
  seq: number,
  tab?: 'summary',
): void {
  const ui = useUi.getState();
  const turnId = `${sessionId}#t${turnSeq}`;
  ui.expandTurn(turnId);
  ui.select({ kind: 'compaction', sessionId, turnSeq, seq, ...(tab ? { tab } : {}) });
  ui.setFocus(`${turnId}:k${seq}`);
}

/** Selects and reveals tool call `callId` (of turn `turnSeq`). */
export function jumpToTool(sessionId: string, turnSeq: number, callId: string): void {
  const ui = useUi.getState();
  const turnId = `${sessionId}#t${turnSeq}`;
  ui.expandTurn(turnId);
  ui.select({ kind: 'tool', sessionId, turnSeq, callId });
  ui.setFocus(`${turnId}:c${callId}`);
}
