/**
 * Flattens turns / steps / tool calls / compactions (and expanded subagent sessions) into the
 * rows the virtualized ledger renders.
 */
import type { Compaction, Step, ToolCall, Turn, TurnDetail } from '@agent-observer/model';
import { turnIdOf } from './format';

export type LedgerRow =
  | { kind: 'turn'; key: string; depth: number; sessionId: string; turn: Turn; expanded: boolean }
  | { kind: 'loading'; key: string; depth: number }
  | {
      kind: 'step';
      key: string;
      depth: number;
      sessionId: string;
      turn: Turn;
      step: Step;
      text: string;
    }
  | {
      kind: 'header';
      key: string;
      depth: number;
      sessionId: string;
      turn: Turn;
      from?: string;
      to: string;
    }
  | {
      kind: 'tool';
      key: string;
      depth: number;
      sessionId: string;
      turn: Turn;
      tool: ToolCall;
      subExpanded: boolean;
    }
  | {
      kind: 'compaction';
      key: string;
      depth: number;
      sessionId: string;
      turn: Turn;
      compaction: Compaction;
    }
  | { kind: 'subagent-end'; key: string; depth: number };

export interface RowSources {
  turnsBySession: Map<string, Turn[] | undefined>;
  details: Map<string, TurnDetail | undefined>;
  isTurnExpanded(turnId: string, turn: Turn, index: number, count: number): boolean;
  expandedSubagents: Record<string, boolean>;
}

/** Turns expanded by default: all of a short session, otherwise the last few. */
export function defaultExpanded(index: number, count: number): boolean {
  return count <= 20 || index >= count - 3;
}

function stepText(d: TurnDetail, step: Step): string {
  const b = d.blocks.find(
    (x) => x.stepSeq === step.seq && x.role === 'assistant' && x.kind === 'text',
  );
  const t = b ?? d.blocks.find((x) => x.stepSeq === step.seq && x.kind === 'thinking');
  return (t?.content.text ?? '').replace(/\s+/g, ' ').slice(0, 160);
}

export function buildRows(rootId: string, src: RowSources): LedgerRow[] {
  const rows: LedgerRow[] = [];
  const visit = (sessionId: string, depth: number, seen: Set<string>) => {
    const turns = src.turnsBySession.get(sessionId);
    if (!turns) {
      rows.push({ kind: 'loading', key: `${sessionId}:loading`, depth });
      return;
    }
    let lastHeader: string | undefined;
    turns.forEach((turn, i) => {
      const id = turnIdOf(sessionId, turn.seq);
      const expanded = src.isTurnExpanded(id, turn, i, turns.length);
      rows.push({ kind: 'turn', key: id, depth, sessionId, turn, expanded });
      if (!expanded) return;
      const d = src.details.get(id);
      if (!d) {
        rows.push({ kind: 'loading', key: `${id}:loading`, depth: depth + 1 });
        return;
      }
      const before = new Map<number, Compaction[]>();
      const trailing: Compaction[] = [];
      for (const c of d.compactions) {
        if (c.beforeStepSeq !== undefined)
          before.set(c.beforeStepSeq, [...(before.get(c.beforeStepSeq) ?? []), c]);
        else trailing.push(c);
      }
      for (const step of d.steps) {
        for (const c of before.get(step.seq) ?? []) {
          rows.push({
            kind: 'compaction',
            key: `${id}:k${c.seq}`,
            depth: depth + 1,
            sessionId,
            turn,
            compaction: c,
          });
        }
        if (step.requestHeaderHash && step.requestHeaderHash !== lastHeader) {
          rows.push({
            kind: 'header',
            key: `${id}:h${step.seq}`,
            depth: depth + 1,
            sessionId,
            turn,
            to: step.requestHeaderHash,
            ...(lastHeader ? { from: lastHeader } : {}),
          });
          lastHeader = step.requestHeaderHash;
        }
        rows.push({
          kind: 'step',
          key: `${id}:s${step.seq}`,
          depth: depth + 1,
          sessionId,
          turn,
          step,
          text: stepText(d, step),
        });
        for (const tool of d.toolCalls.filter((t) => t.stepSeq === step.seq)) {
          const sub = tool.subagentSessionId;
          const subExpanded =
            sub !== undefined && src.expandedSubagents[sub] === true && !seen.has(sub);
          rows.push({
            kind: 'tool',
            key: `${id}:c${tool.nativeCallId}`,
            depth: depth + 2,
            sessionId,
            turn,
            tool,
            subExpanded,
          });
          if (sub && subExpanded) {
            visit(sub, depth + 3, new Set([...seen, sub]));
            rows.push({
              kind: 'subagent-end',
              key: `${id}:c${tool.nativeCallId}:end`,
              depth: depth + 3,
            });
          }
        }
      }
      for (const c of trailing) {
        rows.push({
          kind: 'compaction',
          key: `${id}:k${c.seq}`,
          depth: depth + 1,
          sessionId,
          turn,
          compaction: c,
        });
      }
    });
  };
  visit(rootId, 0, new Set([rootId]));
  return rows;
}
