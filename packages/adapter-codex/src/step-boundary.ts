/**
 * Step boundaries (design.md §4.2). A Codex rollout writes a request's output items (reasoning,
 * messages, tool calls) first and its usage afterwards, so output items are buffered and the
 * step is emitted when its usage arrives. Two eras of rollouts:
 *
 *  - `token_usage_record` era (`tur`): every request ends with a record carrying its
 *    `response_id`. Codex runs tools while the response is still streaming, so tool outputs,
 *    inter-agent messages and injected context can land between a request's items and its
 *    usage. They are queued and emitted right after the step. Only a usage record, a turn end,
 *    `compacted` or a new user prompt (`close`) ends the step. `token_count` repeats the usage
 *    record's numbers (or, after a compaction, an estimate) and is ignored.
 *  - `token_count` era (`tc`, older rollouts): `event_msg/token_count.last_token_usage` without
 *    an id. A tool output or input message (`soft`) also ends the step; the next usage report is
 *    attached to it (`awaiting`). A usage equal to the previous one is a repeat and ignored.
 *
 * A file starts as `unknown` and behaves like `tur` until its first usage report decides: a
 * `token_count` before any `token_usage_record` switches to `tc` (a resumed session may switch
 * to `tur` later). While `unknown`, the positions of tool outputs / input messages inside the
 * buffer are remembered (`#marks`): when the first report is a `token_count` (an old file whose
 * first requests had none), the buffer is split there as `tc` would have, and the report goes
 * to the last part.
 *
 * A `token_usage_record` is held until the next relevant record (`release`): a following
 * `compacted` with the same `compaction_response_id` takes it as the compaction's call usage
 * (`takeHeld`), so the compaction request is not a step; anything else emits the buffered step
 * with it (or an empty step when nothing was buffered).
 */
import type {
  ObsEvent,
  RawRef,
  StepOutputEvent,
  ToolCallEvent,
  Usage,
} from '@agent-observer/model';
import { sameUsage } from './rules';

export interface StepHead {
  model?: string;
  effort?: string;
  requestHeaderHash?: string;
  contextWindow?: number;
}

export interface HeldUsage {
  responseId: string;
  usage: Partial<Usage>;
  time: number;
  raw: RawRef;
  contextWindow?: number;
}

export type UsageEra = 'unknown' | 'tur' | 'tc';

type Buffered = StepOutputEvent | ToolCallEvent;
type OpenStep = { time: number; raw: RawRef; events: Buffered[] };

export class StepBoundary {
  #buf: OpenStep | null = null;
  /** Events that arrived while a step was buffered; emitted right after it. */
  #queue: ObsEvent[] = [];
  #awaiting = false;
  #held: HeldUsage | null = null;
  #last: Partial<Usage> | undefined;
  #era: UsageEra = 'unknown';
  /**
   * `soft` positions in the buffer while the era is unknown: buffer events and queue lengths at
   * the mark (`q`) and at the first item added after it (`qa`).
   */
  #marks: { e: number; q: number; qa?: number }[] = [];
  /** Called when a step is emitted, for its model / effort / header. */
  readonly #head: (out: ObsEvent[], time: number, raw: RawRef) => StepHead;

  constructor(head: (out: ObsEvent[], time: number, raw: RawRef) => StepHead) {
    this.#head = head;
  }

  get era(): UsageEra {
    return this.#era;
  }

  /** Something is buffered, queued or held: the safe point must not pass it. */
  get pending(): boolean {
    return this.#buf !== null || this.#held !== null || this.#awaiting || this.#queue.length > 0;
  }

  get held(): HeldUsage | null {
    return this.#held;
  }

  /** Adds an output item of the current request. */
  add(e: Buffered, out: ObsEvent[]): void {
    this.release(out);
    this.#awaiting = false;
    const m = this.#marks.at(-1);
    if (m && m.qa === undefined) m.qa = this.#queue.length;
    if (!this.#buf) this.#buf = { time: e.time, raw: e.raw, events: [] };
    this.#buf.events.push(e);
  }

  /** Events that do not end the step (tool results, context input): queued while one is open. */
  defer(out: ObsEvent[], ...events: ObsEvent[]): void {
    if (this.#buf) this.#queue.push(...events);
    else out.push(...events);
  }

  #emit(
    out: ObsEvent[],
    id: string | undefined,
    usage: Partial<Usage> | undefined,
    time: number,
    raw: RawRef,
    contextWindow: number | undefined,
  ): void {
    const b = this.#buf;
    const start = b ?? { time, raw, events: [] };
    const h = this.#head(out, start.time, start.raw);
    out.push({
      type: 'step/start',
      time: start.time,
      raw: start.raw,
      ...(id !== undefined ? { nativeRequestId: id } : {}),
      ...(h.model !== undefined ? { model: h.model } : {}),
      ...(h.effort !== undefined ? { effort: h.effort } : {}),
      ...(h.requestHeaderHash !== undefined ? { requestHeaderHash: h.requestHeaderHash } : {}),
    });
    for (const e of start.events) out.push(id !== undefined ? { ...e, nativeRequestId: id } : e);
    if (usage) {
      const cw = contextWindow ?? h.contextWindow;
      out.push({
        type: 'step/usage',
        time,
        raw,
        ...(id !== undefined ? { nativeRequestId: id } : {}),
        usage,
        endedAt: time,
        ...(cw !== undefined ? { contextWindow: cw } : {}),
      });
    }
    this.#buf = null;
    this.#marks = [];
    out.push(...this.#queue);
    this.#queue = [];
  }

  /**
   * The first usage report is a `token_count` while the buffer holds tool outputs / inputs
   * (`#marks`): emit the parts before them as usage-less steps, as the `tc` era would have,
   * and give the usage to the last part with items.
   */
  #emitSplit(
    out: ObsEvent[],
    usage: Partial<Usage>,
    time: number,
    raw: RawRef,
    contextWindow: number | undefined,
  ): void {
    const b = this.#buf as OpenStep;
    const q = this.#queue;
    // Part i: its items, what `tc` would have emitted before its step (outputs that arrived
    // after the previous mark, before the part's first item) and after it (queued behind it).
    const parts: { ev: Buffered[]; pre: ObsEvent[]; post: ObsEvent[] }[] = [];
    let pe = 0;
    let preFrom = 0;
    let postFrom = 0;
    for (const m of this.#marks) {
      parts.push({
        ev: b.events.slice(pe, m.e),
        pre: q.slice(preFrom, postFrom),
        post: q.slice(postFrom, m.q),
      });
      pe = m.e;
      preFrom = m.q;
      postFrom = m.qa ?? q.length;
    }
    parts.push({
      ev: b.events.slice(pe),
      pre: q.slice(preFrom, postFrom),
      post: q.slice(postFrom),
    });
    const withUsage = parts.findLast((p) => p.ev.length > 0);
    this.#marks = [];
    for (const p of parts) {
      out.push(...p.pre);
      const first = p.ev[0];
      if (!first) {
        out.push(...p.post);
        continue;
      }
      this.#buf = { time: first.time, raw: first.raw, events: p.ev };
      this.#queue = p.post;
      this.#emit(out, undefined, p === withUsage ? usage : undefined, time, raw, contextWindow);
    }
    this.#buf = null;
    this.#queue = [];
  }

  /** A usage report. `responseId` is set for `token_usage_record`, absent for `token_count`. */
  usage(
    out: ObsEvent[],
    usage: Partial<Usage>,
    responseId: string | undefined,
    time: number,
    raw: RawRef,
    contextWindow?: number,
  ): void {
    if (responseId === undefined) {
      // token_count: a repeat of the usage record in the `tur` era.
      if (this.#era === 'tur') return;
      const wasUnknown = this.#era === 'unknown';
      this.#era = 'tc';
      if (sameUsage(this.#last, usage)) return;
      if (this.#buf) {
        this.#last = usage;
        if (wasUnknown && this.#marks.length > 0) {
          this.#emitSplit(out, usage, time, raw, contextWindow);
        } else this.#emit(out, undefined, usage, time, raw, contextWindow);
        return;
      }
      if (this.#awaiting) this.#attach(out, usage, undefined, time, raw, contextWindow);
      return;
    }
    this.#era = 'tur';
    this.#marks = [];
    this.release(out);
    if (this.#held?.responseId === responseId) return;
    this.#last = usage;
    if (this.#awaiting && !this.#buf) {
      // A step closed before its usage (only before the era was known): the usage is its.
      this.#attach(out, usage, responseId, time, raw, contextWindow);
      return;
    }
    this.#held = {
      responseId,
      usage,
      time,
      raw,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  }

  #attach(
    out: ObsEvent[],
    usage: Partial<Usage>,
    responseId: string | undefined,
    time: number,
    raw: RawRef,
    contextWindow: number | undefined,
  ): void {
    this.#last = usage;
    this.#awaiting = false;
    out.push({
      type: 'step/usage',
      time,
      raw,
      // The assembler gives the awaiting step this id (it has none yet).
      ...(responseId !== undefined ? { nativeRequestId: responseId } : {}),
      usage,
      endedAt: time,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  }

  /** Takes the held usage (the compaction call), if its id matches; the buffer stays usage-less. */
  takeHeld(responseId: string | undefined): HeldUsage | null {
    const h = this.#held;
    if (!h || responseId === undefined || h.responseId !== responseId) return null;
    this.#held = null;
    return h;
  }

  /** Emits a held usage with the buffered step (or as an empty step). */
  release(out: ObsEvent[]): void {
    const h = this.#held;
    if (!h) return;
    this.#held = null;
    this.#emit(out, h.responseId, h.usage, h.time, h.raw, h.contextWindow);
  }

  /** A record that always ends the current request: turn end, `compacted`, a user prompt. */
  close(out: ObsEvent[]): void {
    this.release(out);
    if (!this.#buf) {
      out.push(...this.#queue);
      this.#queue = [];
      return;
    }
    const b = this.#buf;
    this.#emit(out, undefined, undefined, b.time, b.raw, undefined);
    // Only `token_count` reports arrive after the records that end a request.
    this.#awaiting = this.#era !== 'tur';
  }

  /** A record that ends the request in the `token_count` era only (tool output, input). */
  soft(out: ObsEvent[]): void {
    if (this.#era === 'tc') this.close(out);
    else if (this.#era === 'unknown' && this.#buf && !this.#held) {
      this.#marks.push({ e: this.#buf.events.length, q: this.#queue.length });
    }
  }

  /** End of the turn: emit what is buffered; a late usage report no longer belongs to it. */
  endTurn(out: ObsEvent[]): void {
    this.close(out);
    this.#awaiting = false;
  }
}
