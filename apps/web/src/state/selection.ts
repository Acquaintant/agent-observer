/** UI state (Zustand): selected ledger item and expanded turns / subagents. */
import { create } from 'zustand';

export type Selection =
  | { kind: 'turn'; sessionId: string; turnSeq: number }
  | { kind: 'step'; sessionId: string; turnSeq: number; stepSeq: number }
  | { kind: 'tool'; sessionId: string; turnSeq: number; callId: string }
  | { kind: 'compaction'; sessionId: string; turnSeq: number; seq: number };

interface UiState {
  selected: Selection | null;
  expandedTurns: Record<string, boolean>;
  expandedSubagents: Record<string, boolean>;
  select(s: Selection | null): void;
  toggleTurn(turnId: string, current: boolean): void;
  toggleSubagent(sessionId: string): void;
  reset(): void;
}

export const useUi = create<UiState>((set) => ({
  selected: null,
  expandedTurns: {},
  expandedSubagents: {},
  select: (selected) => set({ selected }),
  toggleTurn: (id, current) =>
    set((s) => ({ expandedTurns: { ...s.expandedTurns, [id]: !current } })),
  toggleSubagent: (id) =>
    set((s) => ({ expandedSubagents: { ...s.expandedSubagents, [id]: !s.expandedSubagents[id] } })),
  reset: () => set({ selected: null, expandedTurns: {}, expandedSubagents: {} }),
}));
