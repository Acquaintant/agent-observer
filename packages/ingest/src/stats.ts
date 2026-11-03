/**
 * Session statistics, kept incrementally by the assembler (design.md §5.3 "统计在导入时累加好").
 *
 * The definitions must match what storage recomputes from rows in `truncateDerived` (see
 * IngestRepository): turns / steps / tool calls / compactions are row counts, tool errors are
 * tool calls with status `error`, subagents are tool calls of kind `subagent`, usage is the sum
 * over steps, peak is the max step context and last is the context of the highest-seq step.
 */
import {
  emptySessionStats,
  type SessionStats,
  USAGE_FIELDS,
  type Usage,
} from '@agent-observer/model';
import type { SessionUpsert } from '@agent-observer/storage';

export type StatsDelta = NonNullable<SessionUpsert['statsDelta']>;

export function cloneStats(s: SessionStats): SessionStats {
  return { ...s, usage: { ...s.usage } };
}

export function newStats(): SessionStats {
  return emptySessionStats();
}

/** `now - base` for the additive counters; empty object when nothing changed. */
export function statsDelta(now: SessionStats, base: SessionStats): StatsDelta {
  const d: StatsDelta = {};
  const counters = [
    'turnCount',
    'stepCount',
    'toolCallCount',
    'toolErrorCount',
    'compactionCount',
    'subagentCount',
  ] as const;
  for (const k of counters) if (now[k] !== base[k]) d[k] = now[k] - base[k];
  const u: Partial<Usage> = {};
  let usageChanged = false;
  for (const f of USAGE_FIELDS) {
    if (now.usage[f] !== base.usage[f]) {
      u[f] = now.usage[f] - base.usage[f];
      usageChanged = true;
    }
  }
  if (usageChanged)
    d.usage = { ...{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, ...u };
  return d;
}
