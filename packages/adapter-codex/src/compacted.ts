/**
 * `compacted` records (design.md §4.2): the new context is `replacement_history`; the summary
 * is the encrypted `compaction` item in it (older rollouts: clear text in `message`). The
 * compaction request's usage is the `token_usage_record` right before it whose `response_id`
 * is `compaction_response_id` (or `latest_token_usage_record`).
 */
import {
  type CompactionMissingField,
  type ContentBlockInput,
  contextTokens,
  type ObsEvent,
  type RawRef,
  type Usage,
} from '@agent-observer/model';
import { replayBlocks } from './items';
import { arr, isObj, type Obj, obj, str } from './json';
import { codexUsage } from './rules';

export interface CompactionInput {
  p: Obj;
  at: number;
  raw: RawRef;
  /** A turn is open (the compaction happened mid-session, triggered by the context limit). */
  inTurn: boolean;
  /** Usage of the compaction request, when the preceding record supplied it. */
  callUsage?: Partial<Usage>;
  /** Duration from a preceding `item_completed` ContextCompaction. */
  durationMs?: number;
}

/** Replacement-history items, minus the request header (`additional_tools`). */
export function replacementItems(p: Obj): Obj[] {
  return (arr(p.replacement_history) ?? []).filter(isObj);
}

/** Usage from `latest_token_usage_record` when it belongs to the compaction request. */
export function latestCallUsage(p: Obj): Partial<Usage> | undefined {
  const rec = obj(p.latest_token_usage_record);
  const id = str(p.compaction_response_id);
  const u = obj(rec?.usage);
  if (!rec || !u || id === undefined || str(rec.response_id) !== id) return undefined;
  return codexUsage(u);
}

export function compactionEvents(c: CompactionInput, out: ObsEvent[]): void {
  const { p, at, raw } = c;
  const items = replacementItems(p);
  const kept: string[] = [];
  const replacement: ContentBlockInput[] = [];
  for (const it of items) {
    const type = str(it.type);
    // The encrypted summary itself, and the request header: not context blocks.
    if (type === 'compaction' || type === 'compaction_summary' || type === 'additional_tools')
      continue;
    const id = str(it.id);
    if (id !== undefined) kept.push(id);
    replacement.push(...replayBlocks(it));
  }
  const message = str(p.message) ?? '';
  const callUsage = c.callUsage;
  const preTokens = callUsage ? contextTokens(callUsage) : undefined;
  const missing: CompactionMissingField[] = ['prompt', 'rawOutput'];
  if (!callUsage) missing.push('callUsage');
  if (preTokens === undefined) missing.push('tokens');
  out.push({
    type: 'compaction/start',
    time: at,
    raw,
    trigger: c.inTurn ? 'auto' : 'unknown',
    keptNativeIds: kept,
    missing,
    ...(preTokens !== undefined && preTokens > 0 ? { preTokens } : {}),
    ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
  });
  if (message.length > 0) {
    out.push({ type: 'compaction/summary', time: at, raw, text: message, encrypted: false });
  } else {
    // The summary exists only as `encrypted_content` (or was not recorded at all).
    out.push({ type: 'compaction/summary', time: at, raw, encrypted: true });
  }
  const callResponseId = str(p.compaction_response_id);
  out.push({
    type: 'compaction/end',
    time: at,
    raw,
    replacement,
    ...(callResponseId !== undefined ? { callResponseId } : {}),
    ...(callUsage ? { callUsage } : {}),
  });
}
