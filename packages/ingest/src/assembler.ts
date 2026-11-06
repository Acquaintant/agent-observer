/**
 * ObsEvent stream → entity rows (architecture.md §3.6): keeps the open turn / steps, assigns
 * per-session sequence numbers, pairs tool calls with their results and accumulates stats.
 *
 * One assembler per source file (= one session for Claude Code). It is deterministic: feeding
 * the same events always yields the same rows, which is what makes re-parsing from
 * `resume_offset` idempotent (design.md §5.4 step 3). Rows are emitted as full snapshots of
 * every entity touched since the last `drain()`; storage upserts them by business key.
 */
import {
  type AgentKind,
  type Compaction,
  type ContentBlock,
  type ContentBlockInput,
  contextTokens,
  EMPTY_USAGE,
  encodeContentFlags,
  fileRootSessionId,
  type HookRun,
  mergeUsage,
  normalizeUsage,
  type ObsEvent,
  type ObsEventOf,
  type RawRef,
  type RequestHeader,
  type Session,
  type SessionId,
  type SessionLink,
  type SessionStats,
  type SessionStatus,
  type Step,
  stripPrivate,
  type ToolCall,
  type Turn,
  type TurnStatus,
  type Usage,
} from '@agent-observer/model';
import type { IngestBatch, SessionUpsert } from '@agent-observer/storage';
import {
  BlobCollector,
  base64Bytes,
  blockTokensEst,
  estimateTokens,
  imageTokensEst,
} from './blobs';
import { ContextModel } from './context-model';
import { cloneStats, newStats, statsDelta } from './stats';

export const PROMPT_PREVIEW_CHARS = 200;
const FIRST_PROMPT_CHARS = 500;
const utf8 = new TextEncoder();
/** UTF-8 byte length (token estimates are by bytes, not UTF-16 code units). */
const utf8Len = (s: string): number => utf8.encode(s).length;
const INPUT_SUMMARY_KEYS = [
  'description',
  'command',
  'file_path',
  'path',
  'pattern',
  'query',
  'url',
  'prompt',
  'skill',
  'message',
];

export interface AssemblerOptions {
  sessionId: SessionId;
  agent: AgentKind;
  nativeId: string;
  adapterVersion: number;
  /** Liveness status written with the session row. */
  status?: SessionStatus;
}

/** Rows an assembler produces; the file task adds the checkpoint and raw chunks. */
export type AssembledRows = Omit<
  IngestBatch,
  'file' | 'rawChunks' | 'truncateFrom' | 'sessionFiles'
>;

function sub(a: Usage, b: Usage): Usage {
  return {
    input: a.input - b.input,
    output: a.output - b.output,
    cacheRead: a.cacheRead - b.cacheRead,
    cacheWrite: a.cacheWrite - b.cacheWrite,
    reasoning: a.reasoning - b.reasoning,
  };
}

function add(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
  };
}

function inputSummary(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const o = input as Record<string, unknown>;
  for (const k of INPUT_SUMMARY_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && v.length > 0) return v.split('\n')[0]?.slice(0, 200);
  }
  return undefined;
}

export class Assembler {
  readonly sessionId: SessionId;
  readonly #session: Omit<Session, 'stats' | 'revision'>;
  readonly #blobs = new BlobCollector();
  readonly #context: ContextModel;
  /** Recent steps' visible output estimate and thinking blocks (for `#attributeThinking`). */
  readonly #stepOut = new Map<number, { visible: number; thinking: ContentBlock[] }>();
  /** Image blocks added before any model was known: sized again by the next step's model. */
  #unsizedImages: { block: ContentBlock; bytes: Uint8Array | undefined }[] = [];

  #nextTurn = 0;
  #nextStep = 0;
  #nextBlock = 0;
  #nextTool = 0;
  #nextHook = 0;
  #nextCompaction = 0;
  #epoch = 0;
  /** Highest step seq with a reported context size (drives `lastContextTokens`). */
  #lastContextSeq = -1;

  #turn: Turn | null = null;
  #lastStep: Step | null = null;
  #steps = new Map<string, Step>();
  #tools = new Map<string, ToolCall>();
  /** Calls set to `interrupted` because their turn ended without a result (see `#closeTurn`). */
  #autoInterrupted = new Set<string>();
  /** Every tool_use id seen in this file: a repeated id (resent message) is not a new call. */
  #seenCalls = new Set<string>();
  /** Blocks seen while no turn was open; attached to the next turn when it starts. */
  #prelude: ContentBlock[] = [];
  #openCompaction: Compaction | null = null;
  #awaitingNextStep: Compaction[] = [];
  #links = new Map<string, SessionLink>();
  #stats: SessionStats = newStats();
  #baseline: SessionStats = newStats();

  #dirtyTurns = new Map<number, Turn>();
  #dirtySteps = new Map<number, Step>();
  #dirtyBlocks = new Map<number, ContentBlock>();
  #dirtyTools = new Map<number, ToolCall>();
  #dirtyHooks = new Map<number, HookRun>();
  #dirtyCompactions = new Map<number, Compaction>();
  #headers = new Map<string, RequestHeader>();

  constructor(opts: AssemblerOptions) {
    this.sessionId = opts.sessionId;
    this.#context = new ContextModel(opts.sessionId);
    this.#session = {
      id: opts.sessionId,
      agent: opts.agent,
      nativeId: opts.nativeId,
      cwd: null,
      startedAt: null,
      lastEventAt: null,
      status: opts.status ?? 'ended',
      rootSessionId: fileRootSessionId(opts.sessionId),
      depth: fileRootSessionId(opts.sessionId) === opts.sessionId ? 0 : 1,
      adapterVersion: opts.adapterVersion,
    };
  }

  set status(status: SessionStatus) {
    this.#session.status = status;
  }

  get stats(): SessionStats {
    return cloneStats(this.#stats);
  }

  apply(events: Iterable<ObsEvent>): void {
    for (const e of events) this.#apply(e);
  }

  // -------------------------------------------------------------------------

  #apply(e: ObsEvent): void {
    const s = this.#session;
    if (e.time > 0) {
      if (s.startedAt === null || e.time < s.startedAt) s.startedAt = e.time;
      if (s.lastEventAt === null || e.time > s.lastEventAt) s.lastEventAt = e.time;
    }
    if (s.raw === undefined) s.raw = e.raw;
    switch (e.type) {
      case 'session/start':
        this.#sessionStart(e);
        return;
      case 'turn/start':
        this.#turnStart(e);
        return;
      case 'turn/end':
        this.#turnEnd(e);
        return;
      case 'step/start':
        this.#stepStart(e);
        return;
      case 'step/output':
        this.#stepOutput(e);
        return;
      case 'step/usage':
        this.#stepUsage(e);
        return;
      case 'tool/call':
        this.#toolCall(e);
        return;
      case 'tool/result':
        this.#toolResult(e);
        return;
      case 'hook/run':
        this.#hookRun(e);
        return;
      case 'request/header':
        this.#requestHeader(e);
        return;
      case 'compaction/start':
        this.#compactionStart(e);
        return;
      case 'compaction/summary':
        this.#compactionSummary(e);
        return;
      case 'compaction/end':
        this.#compactionEnd(e);
        return;
      case 'subagent/link':
        this.#subagentLink(e);
        return;
      case 'unknown':
        this.#addBlocks(
          [
            {
              role: 'system',
              kind: 'meta',
              text: `[unrecognised record${e.recordType ? ` ${e.recordType}` : ''}] ${JSON.stringify(stripPrivate(e.json))}`,
              flags: ['meta'],
            },
          ],
          e.raw,
          undefined,
        );
        return;
    }
  }

  #sessionStart(e: ObsEventOf<'session/start'>): void {
    const s = this.#session;
    if (e.cwd !== undefined) s.cwd = e.cwd;
    if (e.gitBranch !== undefined) s.gitBranch = e.gitBranch;
    if (e.model !== undefined) s.model = e.model;
    if (e.cliVersion !== undefined) s.cliVersion = e.cliVersion;
    if (e.title !== undefined) s.title = e.title;
    if (e.agentType !== undefined) s.agentType = e.agentType;
    if (e.agentName !== undefined) s.agentName = e.agentName;
  }

  #closeTurn(status: TurnStatus, at: number, durationMs?: number): void {
    const t = this.#turn;
    if (!t) return;
    t.status = status;
    if (at > 0) t.endedAt = at;
    if (durationMs !== undefined) t.durationMs = durationMs;
    else if (t.startedAt !== null && at > 0) t.durationMs = Math.max(0, at - t.startedAt);
    this.#dirtyTurns.set(t.seq, t);
    this.#turn = null;
    this.#steps.clear();
    // A turn that ends interrupted / with an error ends its calls that never got a result
    // (design.md §3.1): they read `interrupted`, not `pending` forever. A late result still
    // completes them (`#autoInterrupted`).
    if (status !== 'completed') {
      for (const [id, tc] of this.#tools) {
        if (tc.status !== 'pending' || tc.turnSeq !== t.seq) continue;
        tc.status = 'interrupted';
        if (at > 0) {
          tc.endedAt = at;
          if (tc.startedAt !== undefined) tc.durationMs = Math.max(0, at - tc.startedAt);
        }
        this.#autoInterrupted.add(id);
        this.#dirtyTools.set(tc.seq, tc);
      }
    }
    // Resolved tool calls of the closed turn are final; keep only open ones (late results).
    for (const [id, tc] of this.#tools)
      if (tc.status !== 'pending' && !this.#autoInterrupted.has(id)) this.#tools.delete(id);
  }

  #openTurn(trigger: Turn['trigger'], at: number, raw: RawRef, nativeId?: string): Turn {
    if (this.#turn) {
      const stop = this.#lastStep?.stopReason;
      this.#closeTurn(stop === 'end_turn' ? 'completed' : 'interrupted', at);
    }
    const t: Turn = {
      sessionId: this.sessionId,
      seq: this.#nextTurn++,
      trigger,
      promptPreview: null,
      startedAt: at > 0 ? at : null,
      status: 'open',
      stepCount: 0,
      toolCallCount: 0,
      usage: { ...EMPTY_USAGE },
      raw,
      ...(nativeId !== undefined ? { nativeId } : {}),
    };
    this.#turn = t;
    this.#lastStep = null;
    this.#stats.turnCount++;
    this.#dirtyTurns.set(t.seq, t);
    for (const b of this.#prelude) {
      b.turnSeq = t.seq;
      this.#dirtyBlocks.set(b.seq, b);
    }
    this.#prelude = [];
    return t;
  }

  /** The open turn, or an implicit `system` turn for activity outside any prompt. */
  #ensureTurn(at: number, raw: RawRef): Turn {
    return this.#turn ?? this.#openTurn('system', at, raw);
  }

  #turnStart(e: ObsEventOf<'turn/start'>): void {
    const t = this.#openTurn(e.trigger, e.time, e.raw, e.nativeId);
    const blocks = this.#addBlocks(e.blocks, e.raw, undefined);
    const first = blocks[0];
    if (first) {
      t.promptBlockSeq = first.seq;
      const text = e.blocks.map((b) => b.text ?? '').join('\n');
      t.promptPreview = text.slice(0, PROMPT_PREVIEW_CHARS);
      if (
        this.#session.firstPrompt === undefined &&
        (e.trigger === 'human' || e.trigger === 'subagent')
      ) {
        this.#session.firstPrompt = text.slice(0, FIRST_PROMPT_CHARS);
      }
    }
  }

  #turnEnd(e: ObsEventOf<'turn/end'>): void {
    this.#closeTurn(e.status, e.time, e.durationMs);
  }

  #stepStart(e: ObsEventOf<'step/start'>): Step {
    if (e.nativeRequestId !== undefined) {
      const existing = this.#steps.get(e.nativeRequestId);
      if (existing) return existing;
    }
    const turn = this.#ensureTurn(e.time, e.raw);
    this.#context.settle(this.#nextStep);
    const step: Step = {
      sessionId: this.sessionId,
      seq: this.#nextStep++,
      turnSeq: turn.seq,
      seqInTurn: turn.stepCount++,
      model: e.model ?? null,
      contextEpoch: this.#epoch,
      usage: { ...EMPTY_USAGE },
      usageSource: 'missing',
      contextTokens: null,
      startedAt: e.time > 0 ? e.time : null,
      raw: e.raw,
      ...(e.nativeRequestId !== undefined ? { nativeRequestId: e.nativeRequestId } : {}),
      ...(e.effort !== undefined ? { effort: e.effort } : {}),
      ...(e.requestHeaderHash !== undefined ? { requestHeaderHash: e.requestHeaderHash } : {}),
    };
    if (e.nativeRequestId !== undefined) this.#steps.set(e.nativeRequestId, step);
    this.#lastStep = step;
    this.#stats.stepCount++;
    this.#dirtySteps.set(step.seq, step);
    this.#dirtyTurns.set(turn.seq, turn);
    if (e.model && e.model !== '<synthetic>') {
      this.#session.model = e.model;
      this.#sizeImagesFor(e.model);
    }
    for (const c of this.#awaitingNextStep) {
      c.beforeStepSeq = step.seq;
      this.#dirtyCompactions.set(c.seq, c);
    }
    this.#awaitingNextStep = [];
    return step;
  }

  #stepFor(nativeRequestId: string | undefined, at: number, raw: RawRef): Step {
    if (nativeRequestId !== undefined) {
      const s = this.#steps.get(nativeRequestId);
      if (s) return s;
      return this.#stepStart({ type: 'step/start', time: at, raw, nativeRequestId });
    }
    if (this.#lastStep && this.#turn && this.#lastStep.turnSeq === this.#turn.seq)
      return this.#lastStep;
    return this.#stepStart({ type: 'step/start', time: at, raw });
  }

  #stepOutput(e: ObsEventOf<'step/output'>): void {
    // Replayed assistant content (a fork's inherited history) is context, not a model response.
    const assistant = e.blocks.some(
      (b) => b.role === 'assistant' && !b.flags?.includes('replayed'),
    );
    if (e.nativeRequestId === undefined && !assistant) {
      this.#addBlocks(e.blocks, e.raw, undefined);
      return;
    }
    const step = this.#stepFor(e.nativeRequestId, e.time, e.raw);
    if (e.time > 0) step.endedAt = e.time;
    this.#addBlocks(e.blocks, e.raw, step);
    this.#attributeThinking(step);
  }

  #sizeImagesFor(model: string): void {
    for (const { block, bytes } of this.#unsizedImages) {
      const tokens = imageTokensEst(bytes, model);
      if (block.tokensEst === tokens) continue;
      block.tokensEst = tokens;
      this.#context.setTokens(block.seq, tokens);
      this.#dirtyBlocks.set(block.seq, block);
    }
    this.#unsizedImages = [];
  }

  /**
   * Thinking text is not in the transcript (only its signature; Codex reasoning is encrypted),
   * so its size is the step's reported reasoning tokens for Codex `reasoning` blocks, otherwise what the reported output tokens leave after the visible output:
   * max(0, output − visible estimate). Split over the step's thinking / reasoning blocks and
   * recomputed whenever output or usage changes.
   */
  #attributeThinking(step: Step): void {
    const o = this.#stepOut.get(step.seq);
    if (!o || o.thinking.length === 0 || step.usageSource !== 'reported') return;
    const rest =
      step.usage.reasoning > 0 && o.thinking.every((b) => b.kind === 'reasoning')
        ? step.usage.reasoning
        : Math.max(0, step.usage.output - o.visible);
    const n = o.thinking.length;
    o.thinking.forEach((b, i) => {
      const tokens = Math.floor(rest / n) + (i < rest % n ? 1 : 0);
      this.#context.setTokens(b.seq, tokens);
      // The block row carries the same size, so its badge matches the context item.
      if (b.tokensEst !== tokens) {
        b.tokensEst = tokens;
        this.#dirtyBlocks.set(b.seq, b);
      }
    });
  }

  #stepUsage(e: ObsEventOf<'step/usage'>): void {
    // A usage report for the step that ended without one (Codex: the request's last item came
    // before its usage record): the step takes the request id instead of a new step opening.
    const last = this.#lastStep;
    if (
      e.nativeRequestId !== undefined &&
      !this.#steps.has(e.nativeRequestId) &&
      last &&
      last.nativeRequestId === undefined &&
      last.usageSource === 'missing' &&
      this.#turn?.seq === last.turnSeq
    ) {
      last.nativeRequestId = e.nativeRequestId;
      this.#steps.set(e.nativeRequestId, last);
    }
    const step = this.#stepFor(e.nativeRequestId, e.time, e.raw);
    const before = step.usage;
    const after = mergeUsage(before, e.usage);
    const delta = sub(after, before);
    step.usage = after;
    if (Object.keys(e.usage).length > 0) step.usageSource = 'reported';
    // Synthetic steps (API errors, `<synthetic>` model) report all-zero usage: no context size.
    const ctx = contextTokens(after);
    step.contextTokens = step.usageSource === 'reported' && ctx > 0 ? ctx : null;
    if (e.stopReason !== undefined) step.stopReason = e.stopReason;
    if (e.ttftMs !== undefined) step.ttftMs = e.ttftMs;
    if (e.endedAt !== undefined) step.endedAt = e.endedAt;
    if (e.error !== undefined) step.error = e.error;
    this.#dirtySteps.set(step.seq, step);
    this.#stats.usage = add(this.#stats.usage, delta);
    const turn = this.#turn?.seq === step.turnSeq ? this.#turn : undefined;
    if (turn) {
      turn.usage = add(turn.usage, delta);
      this.#dirtyTurns.set(turn.seq, turn);
    }
    if (step.contextTokens !== null) {
      this.#stats.peakContextTokens = Math.max(
        this.#stats.peakContextTokens ?? 0,
        step.contextTokens,
      );
      if (step.seq >= this.#lastContextSeq) {
        this.#lastContextSeq = step.seq;
        this.#stats.lastContextTokens = step.contextTokens;
      }
    }
    if (e.contextWindow !== undefined) this.#stats.contextWindow = e.contextWindow;
    this.#attributeThinking(step);
  }

  #toolCall(e: ObsEventOf<'tool/call'>): void {
    if (this.#seenCalls.has(e.nativeCallId)) return;
    this.#seenCalls.add(e.nativeCallId);
    const step = this.#stepFor(e.nativeRequestId, e.time, e.raw);
    const json = JSON.stringify(e.input ?? null);
    const big = this.#blobs.textOrBlob(json, 'application/json');
    const summary = inputSummary(e.input);
    const tc: ToolCall = {
      sessionId: this.sessionId,
      seq: this.#nextTool++,
      turnSeq: step.turnSeq,
      stepSeq: step.seq,
      nativeCallId: e.nativeCallId,
      name: e.name,
      kind: e.kind,
      input: big.blob ? null : (e.input ?? null),
      output: null,
      status: 'pending',
      raw: e.raw,
      ...(big.blob ? { inputBlob: big.blob } : {}),
      ...(summary !== undefined ? { inputSummary: summary } : {}),
      ...(e.time > 0 ? { startedAt: e.time } : {}),
    };
    this.#tools.set(e.nativeCallId, tc);
    this.#stats.toolCallCount++;
    if (tc.kind === 'subagent') this.#stats.subagentCount++;
    const turn = this.#turn;
    if (turn && turn.seq === tc.turnSeq) {
      turn.toolCallCount++;
      this.#dirtyTurns.set(turn.seq, turn);
    }
    this.#dirtyTools.set(tc.seq, tc);
  }

  #toolResult(e: ObsEventOf<'tool/result'>): void {
    const tc = this.#tools.get(e.nativeCallId);
    const block: ContentBlockInput = {
      role: 'tool',
      kind: 'tool_result',
      text: e.output ?? '',
      toolCallId: e.nativeCallId,
      ...(e.nativeId !== undefined ? { nativeId: e.nativeId } : {}),
    };
    if (!tc) {
      this.#addBlocks([block], e.raw, undefined);
      return;
    }
    const [b] = this.#addBlocks([block], e.raw, undefined, tc.turnSeq);
    // Interrupted only because its turn ended: the late result completes it as if pending.
    const open = this.#autoInterrupted.delete(e.nativeCallId) || tc.status === 'pending';
    if (open) {
      delete tc.endedAt;
      delete tc.durationMs;
    }
    if (open && e.status === 'error') this.#stats.toolErrorCount++;
    else if (tc.status === 'error' && e.status !== 'error') this.#stats.toolErrorCount--;
    tc.status = e.status;
    tc.output = this.#blobs.textOrBlob(e.output ?? '');
    if (b) tc.outputBlockSeq = b.seq;
    if (e.exitCode !== undefined) tc.exitCode = e.exitCode;
    const ended = e.endedAt ?? (e.time > 0 ? e.time : undefined);
    if (ended !== undefined) tc.endedAt = ended;
    if (e.durationMs !== undefined) tc.durationMs = e.durationMs;
    else if (ended !== undefined && tc.startedAt !== undefined)
      tc.durationMs = Math.max(0, ended - tc.startedAt);
    tc.resultRaw = e.raw;
    if (e.extra !== undefined)
      tc.extra = this.#blobs.textOrBlob(JSON.stringify(e.extra), 'application/json');
    this.#dirtyTools.set(tc.seq, tc);
  }

  #hookRun(e: ObsEventOf<'hook/run'>): void {
    const turn = this.#turn;
    const h: HookRun = {
      sessionId: this.sessionId,
      seq: this.#nextHook++,
      event: e.event,
      raw: e.raw,
      ...(turn ? { turnSeq: turn.seq } : {}),
      ...(turn && this.#lastStep?.turnSeq === turn.seq ? { stepSeq: this.#lastStep.seq } : {}),
      ...(e.command !== undefined ? { command: e.command } : {}),
      ...(e.decision !== undefined ? { decision: e.decision } : {}),
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
      ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
      ...(e.stdout ? { stdout: this.#blobs.blobText(e.stdout) } : {}),
      ...(e.stderr ? { stderr: this.#blobs.blobText(e.stderr) } : {}),
      ...(e.stdout || e.stderr ? { preview: (e.stdout || e.stderr || '').slice(0, 200) } : {}),
      ...(e.nativeToolCallId !== undefined ? { toolCallId: e.nativeToolCallId } : {}),
      ...(e.time > 0 ? { at: e.time } : {}),
    };
    this.#dirtyHooks.set(h.seq, h);
  }

  #requestHeader(e: ObsEventOf<'request/header'>): void {
    const h: RequestHeader = {
      hash: e.hash,
      toolNames: e.toolNames,
      params: e.params,
      model: e.model ?? null,
      firstSeenAt: e.time,
      ...(e.system !== undefined
        ? {
            system: this.#blobs.blobText(e.system, 'application/json'),
            systemTokensEst: estimateTokens(utf8Len(e.system)),
          }
        : {}),
      ...(e.tools !== undefined
        ? {
            tools: this.#blobs.blobText(e.tools, 'application/json'),
            toolsTokensEst: estimateTokens(utf8Len(e.tools)),
          }
        : {}),
    };
    this.#headers.set(h.hash, h);
  }

  #compactionStart(e: ObsEventOf<'compaction/start'>): void {
    const last = this.#nextStep > 0 ? this.#nextStep - 1 : undefined;
    const c: Compaction = {
      sessionId: this.sessionId,
      seq: this.#nextCompaction++,
      trigger: e.trigger,
      at: e.time > 0 ? e.time : null,
      epochBefore: this.#epoch,
      epochAfter: this.#epoch + 1,
      keptRefs: [],
      missing: [...e.missing],
      raw: e.raw,
      ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
      ...(last !== undefined ? { afterStepSeq: last } : {}),
      ...(e.preTokens !== undefined ? { preTokens: e.preTokens } : {}),
      ...(e.postTokens !== undefined ? { postTokens: e.postTokens } : {}),
    };
    const r = this.#context.compact(
      c.seq,
      c.epochAfter,
      e.keptNativeIds ?? [],
      this.#nextStep,
      e.raw,
    );
    c.keptRefs = r.keptRefs;
    if (r.shadowed) c.shadowed = r.shadowed;
    this.#epoch++;
    this.#stats.compactionCount++;
    this.#openCompaction = c;
    this.#awaitingNextStep.push(c);
    this.#dirtyCompactions.set(c.seq, c);
  }

  #compactionSummary(e: ObsEventOf<'compaction/summary'>): void {
    const [b] = this.#addBlocks(
      [
        {
          role: 'user',
          kind: 'summary',
          ...(e.text !== undefined ? { text: e.text } : {}),
          flags: e.encrypted ? ['compactSummary', 'encrypted'] : ['compactSummary'],
        },
      ],
      e.raw,
      undefined,
    );
    if (b) this.#context.summary(b, this.#nextStep);
    const c = this.#openCompaction;
    if (!c || !b) return;
    c.summaryBlockSeq = b.seq;
    if (e.encrypted && !c.missing.includes('summary')) c.missing.push('summary');
    this.#dirtyCompactions.set(c.seq, c);
  }

  /**
   * End of a compaction. Codex reports the new context (`replacement`) and the compaction call's
   * usage: the call's output tokens size the (encrypted) summary, and replacement items that are
   * not already kept blocks of the old epoch become new context blocks after the summary.
   */
  #compactionEnd(e: ObsEventOf<'compaction/end'>): void {
    const c = this.#openCompaction;
    if (c && e.callUsage) {
      c.callUsage = normalizeUsage(e.callUsage);
      c.missing = c.missing.filter((m) => m !== 'callUsage');
      const seq = c.summaryBlockSeq;
      const summary = seq !== undefined ? this.#dirtyBlocks.get(seq) : undefined;
      if (summary && c.callUsage.output > 0) {
        summary.tokensEst = c.callUsage.output;
        this.#context.setTokens(summary.seq, c.callUsage.output);
      }
      this.#dirtyCompactions.set(c.seq, c);
    }
    this.#context.settle(this.#nextStep);
    if (e.replacement && e.replacement.length > 0) {
      const unresolved = new Set(
        (c?.keptRefs ?? []).filter((k) => k.kind === 'native').map((k) => String(k.ref)),
      );
      const add = e.replacement.filter(
        (b) => b.nativeId === undefined || unresolved.has(b.nativeId),
      );
      this.#addBlocks(add, e.raw, undefined);
    }
    this.#openCompaction = null;
  }

  #subagentLink(e: ObsEventOf<'subagent/link'>): void {
    const parent = e.parentSessionId ?? this.sessionId;
    const child = e.childSessionId;
    if (!child) return;
    const key = `${parent}\u0000${child}\u0000${e.kind}`;
    const prev = this.#links.get(key);
    const link: SessionLink = {
      parentSessionId: parent,
      childSessionId: child,
      kind: e.kind,
      ...((e.nativeToolCallId ?? prev?.viaToolCallId) !== undefined
        ? { viaToolCallId: (e.nativeToolCallId ?? prev?.viaToolCallId) as string }
        : {}),
      ...((e.meta ?? prev?.meta) !== undefined ? { meta: e.meta ?? prev?.meta } : {}),
    };
    this.#links.set(key, link);
    if (child === this.sessionId) {
      const s = this.#session;
      s.parent = {
        sessionId: parent,
        ...(e.nativeToolCallId !== undefined ? { toolCallId: e.nativeToolCallId } : {}),
      };
      if (e.agentType !== undefined) s.agentType = e.agentType;
      if (e.agentName !== undefined) s.agentName = e.agentName;
    } else if (parent === this.sessionId && e.nativeToolCallId) {
      const tc = this.#tools.get(e.nativeToolCallId);
      if (tc) {
        tc.subagentSessionId = child;
        this.#dirtyTools.set(tc.seq, tc);
      }
    }
  }

  /**
   * Creates content blocks. Assistant blocks belong to `step`; input blocks belong to the open
   * turn (or `turnSeq`), or wait in the prelude for the next turn.
   */
  #addBlocks(
    inputs: ContentBlockInput[],
    raw: RawRef,
    step: Step | undefined,
    turnSeq?: number,
  ): ContentBlock[] {
    const out: ContentBlock[] = [];
    for (const input of inputs) {
      const flags = encodeContentFlags(input.flags ?? []);
      let content: ContentBlock['content'];
      let bytes: Uint8Array | undefined;
      if (input.data !== undefined) {
        bytes = base64Bytes(input.data);
        content = {
          text: null,
          blob: this.#blobs.blob(bytes, input.mediaType ?? 'application/octet-stream'),
          byteLen: bytes.length,
        };
      } else {
        content = this.#blobs.textOrBlob(input.text ?? '');
      }
      const ts = step?.turnSeq ?? turnSeq ?? this.#turn?.seq;
      const b: ContentBlock = {
        sessionId: this.sessionId,
        seq: this.#nextBlock++,
        role: input.role,
        kind: input.kind,
        content,
        // Images are sized for the model the session last used (the one that reads them next);
        // before the first request, for the next step's model (`#sizeImagesFor`).
        tokensEst: blockTokensEst(input.kind, content.byteLen, bytes, this.#session.model),
        flags,
        raw,
        ...(ts !== undefined ? { turnSeq: ts } : {}),
        ...(step ? { stepSeq: step.seq } : {}),
      };
      if (step && input.role === 'assistant') {
        let o = this.#stepOut.get(step.seq);
        if (!o) {
          o = { visible: 0, thinking: [] };
          this.#stepOut.set(step.seq, o);
          // Only recent steps get more output or usage.
          for (const k of this.#stepOut.keys()) if (k < step.seq - 8) this.#stepOut.delete(k);
        }
        if (input.kind === 'thinking' || input.kind === 'reasoning') o.thinking.push(b);
        else o.visible += b.tokensEst ?? 0;
      }
      if (ts === undefined) this.#prelude.push(b);
      if (input.kind === 'image' && !this.#session.model)
        this.#unsizedImages.push({ block: b, bytes });
      this.#dirtyBlocks.set(b.seq, b);
      this.#context.add(b, input, this.#nextStep);
      out.push(b);
    }
    return out;
  }

  // -------------------------------------------------------------------------

  /**
   * Snapshots of everything touched since the last drain, the blobs they introduced and the
   * stats delta since the last drain. Call after a dry replay too, to discard and re-baseline.
   */
  drain(): AssembledRows {
    const stats = this.#stats;
    const delta = statsDelta(stats, this.#baseline);
    this.#baseline = cloneStats(stats);
    const session: SessionUpsert = {
      ...structuredClone(this.#session),
      ...(Object.keys(delta).length > 0 ? { statsDelta: delta } : {}),
      ...(stats.peakContextTokens !== null ? { peakContextTokens: stats.peakContextTokens } : {}),
      ...(stats.lastContextTokens !== null ? { lastContextTokens: stats.lastContextTokens } : {}),
      ...(stats.contextWindow !== null ? { contextWindow: stats.contextWindow } : {}),
    };
    const snap = <T>(m: Map<number | string, T>): T[] => {
      const rows = [...m.values()].map((x) => structuredClone(x));
      m.clear();
      return rows;
    };
    const rows: AssembledRows = {
      blobs: this.#blobs.drain(),
      sessions: [session],
      sessionLinks: [...this.#links.values()].map((l) => structuredClone(l)),
      requestHeaders: snap(this.#headers),
      turns: snap(this.#dirtyTurns),
      steps: snap(this.#dirtySteps),
      contentBlocks: snap(this.#dirtyBlocks),
      toolCalls: snap(this.#dirtyTools),
      hookRuns: snap(this.#dirtyHooks),
      compactions: snap(this.#dirtyCompactions),
      contextItems: this.#context.drain(),
    };
    for (const k of [
      'turns',
      'steps',
      'contentBlocks',
      'toolCalls',
      'hookRuns',
      'compactions',
    ] as const) {
      (rows[k] as { seq: number }[]).sort((a, b) => a.seq - b.seq);
    }
    return rows;
  }
}
