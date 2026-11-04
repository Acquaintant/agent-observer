/**
 * Context-window model (design.md §3.1 ContextItem, architecture.md §3.6 context-model.ts):
 * which content each request carried.
 *
 * - Every content block that is sent to the model becomes a context item of the current epoch.
 *   `addedStepSeq` is the step that is next when the block appears (the first request that can
 *   contain it); the step may not exist yet. Deterministic, so re-parsing yields the same rows.
 * - System notices and unrecognised records (role `system`, kind `meta`) are UI-only and are not
 *   part of the context; nor is the compaction summary of the old epoch.
 * - A compaction drops every live item of the old epoch (`droppedStepSeq` = the next step,
 *   `droppedByCompactionSeq`), records the dropped range as `shadowed`, and resolves the kept
 *   native ids (Claude `preservedMessages`) to blocks. The new epoch starts with the `summary`
 *   item, followed by the kept content as `kept` items (same block), then whatever comes next.
 *
 * Only the live items of the current epoch are held in memory.
 */
import type {
  ContentBlock,
  ContentBlockInput,
  ContextItem,
  ContextItemKind,
  KeptRef,
  RawRef,
  SessionId,
  ShadowedRange,
} from '@agent-observer/model';

interface Live {
  item: ContextItem;
  nativeId?: string;
}

/** Kind of the item a block becomes, or null when the block is not sent to the model. */
export function contextKind(input: ContentBlockInput): ContextItemKind | null {
  if (input.role === 'system' && input.kind === 'meta') return null;
  if (input.kind === 'summary' || input.flags?.includes('compactSummary')) return null;
  // Images (and anything else) inside a tool result belong to that result.
  if (input.role === 'tool') return 'tool_result';
  switch (input.kind) {
    case 'tool_use':
      return 'tool_use';
    case 'tool_result':
      return 'tool_result';
    case 'attachment':
      return 'attachment';
    default:
      return 'message';
  }
}

export interface CompactResult {
  shadowed?: ShadowedRange;
  keptRefs: KeptRef[];
}

export class ContextModel {
  readonly #sessionId: SessionId;
  #nextItem = 0;
  #epoch = 0;
  #live: Live[] = [];
  /** Kept items of the last compaction, placed after its summary (or at the next content). */
  #pending: { items: { item: ContextItem; nativeId?: string }[]; raw: RawRef } | null = null;
  #dirty = new Map<number, ContextItem>();

  constructor(sessionId: SessionId) {
    this.#sessionId = sessionId;
  }

  #push(item: Omit<ContextItem, 'sessionId' | 'seq' | 'epoch'>, nativeId?: string): ContextItem {
    const it: ContextItem = {
      sessionId: this.#sessionId,
      seq: this.#nextItem++,
      epoch: this.#epoch,
      ...item,
    };
    this.#live.push({ item: it, ...(nativeId !== undefined ? { nativeId } : {}) });
    this.#dirty.set(it.seq, it);
    return it;
  }

  /** A content block appeared; `nextStepSeq` is the seq the next step will get. */
  add(block: ContentBlock, input: ContentBlockInput, nextStepSeq: number): void {
    const kind = contextKind(input);
    if (kind === null) return;
    this.settle(nextStepSeq);
    this.#push(
      {
        blockSeq: block.seq,
        kind,
        addedStepSeq: nextStepSeq,
        ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
        ...(block.tokensEst !== undefined ? { tokensEst: block.tokensEst } : {}),
        ...(block.raw ? { raw: block.raw } : {}),
      },
      input.nativeId,
    );
  }

  /**
   * Sets the estimate of the live item for `blockSeq` (thinking blocks, whose text the transcript
   * does not keep, are sized from the step's reported output tokens once usage arrives).
   */
  setTokens(blockSeq: number, tokens: number): void {
    for (let i = this.#live.length - 1; i >= 0; i--) {
      const it = this.#live[i]?.item;
      if (!it || it.blockSeq !== blockSeq || it.kind === 'kept') continue;
      if (it.tokensEst !== tokens) {
        it.tokensEst = tokens;
        this.#dirty.set(it.seq, it);
      }
      return;
    }
  }

  /**
   * Compaction `compactionSeq`: drops the current epoch and starts `epochAfter`. Kept content is
   * queued and placed after the summary.
   */
  compact(
    compactionSeq: number,
    epochAfter: number,
    keptNativeIds: readonly string[],
    nextStepSeq: number,
    raw: RawRef,
  ): CompactResult {
    this.settle(nextStepSeq);
    const live = this.#live;
    const keep = new Set(keptNativeIds);
    const kept = live.filter((l) => l.nativeId !== undefined && keep.has(l.nativeId));
    for (const l of live) {
      l.item.droppedStepSeq = nextStepSeq;
      l.item.droppedByCompactionSeq = compactionSeq;
      this.#dirty.set(l.item.seq, l.item);
    }
    const keptRefs: KeptRef[] = [];
    for (const id of keptNativeIds) {
      const blocks = kept.filter((l) => l.nativeId === id);
      if (blocks.length === 0) keptRefs.push({ kind: 'native', ref: id });
      for (const l of blocks) keptRefs.push({ kind: 'block', ref: l.item.blockSeq as number });
    }
    const first = live[0];
    const last = live.at(-1);
    this.#live = [];
    this.#epoch = epochAfter;
    this.#pending =
      kept.length > 0
        ? {
            raw,
            // Keep the native id, so a later compaction can carry the content over again.
            items: kept.map((l) => ({
              item: {
                sessionId: this.#sessionId,
                seq: -1,
                epoch: epochAfter,
                kind: 'kept' as const,
                addedStepSeq: nextStepSeq,
                ...(l.item.blockSeq !== undefined ? { blockSeq: l.item.blockSeq } : {}),
                ...(l.item.toolCallId !== undefined ? { toolCallId: l.item.toolCallId } : {}),
                ...(l.item.tokensEst !== undefined ? { tokensEst: l.item.tokensEst } : {}),
              },
              ...(l.nativeId !== undefined ? { nativeId: l.nativeId } : {}),
            })),
          }
        : null;
    return {
      ...(first && last
        ? { shadowed: { fromItemSeq: first.item.seq, toItemSeq: last.item.seq } }
        : {}),
      keptRefs,
    };
  }

  /** The compaction summary: first item of the new epoch, followed by the kept content. */
  summary(block: ContentBlock, nextStepSeq: number): void {
    this.#push({
      blockSeq: block.seq,
      kind: 'summary',
      addedStepSeq: nextStepSeq,
      ...(block.tokensEst !== undefined ? { tokensEst: block.tokensEst } : {}),
      ...(block.raw ? { raw: block.raw } : {}),
    });
    this.settle(nextStepSeq);
  }

  /** Places queued kept items (end of the compaction, or other content arrived first). */
  settle(nextStepSeq: number): void {
    const p = this.#pending;
    if (!p) return;
    this.#pending = null;
    for (const k of p.items) {
      const { sessionId: _s, seq: _q, epoch: _e, ...rest } = k.item;
      this.#push({ ...rest, addedStepSeq: nextStepSeq, raw: p.raw }, k.nativeId);
    }
  }

  drain(): ContextItem[] {
    const rows = [...this.#dirty.values()].map((x) => structuredClone(x));
    this.#dirty.clear();
    return rows.sort((a, b) => a.seq - b.seq);
  }
}
