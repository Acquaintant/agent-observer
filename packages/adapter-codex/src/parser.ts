/**
 * Codex rollout parser (design.md §4.2): one stateful instance per file.
 *
 *  - session_meta (own id)                 → session/start (+ subagent/link for sub-threads)
 *  - session_meta of another id            → ignored (a fork copies its parent's meta)
 *  - turn_context, additional_tools        → request header inputs (model, effort, policies)
 *  - event_msg task_started / task_complete
 *    / turn_aborted                        → turn/start (deferred to the prompt) / turn/end
 *  - response_item reasoning, assistant
 *    message, function/custom/… calls      → buffered step output (step-boundary.ts)
 *  - token_usage_record, token_count       → step/usage (step-boundary.ts: the step ends at its
 *                                            usage record; outputs that arrive mid-step are
 *                                            queued behind it)
 *  - *_call_output                         → tool/result (+ CommandExecution / FileChange
 *                                            items as `extra`, attributed to the one open
 *                                            exec-type call or the call whose input names the
 *                                            command; unattributable items are dropped)
 *  - item_completed WebSearch (hosted)     → web_search tool call + result
 *  - user / developer messages,
 *    agent_message                         → turn prompt or step/output input
 *  - item_completed SubAgentActivity       → subagent/link (parent side)
 *  - compacted                             → compaction/* (compacted.ts)
 *  - records before `subagent_history_start_ordinal` (a fork's inherited history)
 *                                          → context blocks flagged `replayed`, no turns; an
 *                                            inherited `compacted` replaces what came before
 *  - anything unrecognised                 → unknown (account fields scrubbed)
 */
import {
  type ContentBlockInput,
  type ContentFlag,
  codexSessionId,
  type ObsEvent,
  type ParseContext,
  type Parser,
  privateValues,
  type RawRecord,
  type RawRef,
  rawRefOf,
  type SessionId,
  type SessionLinkKind,
  scrubPrivate,
  type ToolStatus,
  type TurnTrigger,
} from '@agent-observer/model';
import { compactionEvents, latestCallUsage } from './compacted';
import { buildHeader, type Header, turnParams } from './header';
import { messageBlocks, messageText, outputText, reasoningBlock, replayBlocks } from './items';
import { arr, isObj, num, type Obj, obj, str, time } from './json';
import {
  codexToolKind,
  codexUsage,
  defined,
  IGNORED_EVENTS,
  IGNORED_ITEMS,
  IGNORED_ITEMS_RESPONSE,
  IGNORED_TYPES,
  INJECTED_USER_RE,
  toolName,
  turnTrigger,
} from './rules';
import { StepBoundary, type StepHead } from './step-boundary';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Command output kept per command in a tool call's `extra` (the full output is the result). */
const EXTRA_OUTPUT_CHARS = 64 * 1024;

/** Tools whose runs produce item_completed CommandExecution / FileChange items. */
const EXEC_TOOLS: ReadonlySet<string> = new Set([
  'exec',
  'exec_command',
  'write_stdin',
  'shell',
  'shell_command',
  'local_shell',
  'container.exec',
  'apply_patch',
]);

interface OpenCall {
  id: string;
  name: string;
  /** Raw input text, for matching a CommandExecution's command. */
  text: string;
}

interface PendingTurn {
  time: number;
  raw: RawRef;
  nativeId?: string;
  trigger: TurnTrigger;
}

/** CommandExecution / FileChange items of a call, collected until its output arrives. */
interface CallExtra {
  commands: Obj[];
  changes: Obj[];
  exitCode?: number;
  durationMs?: number;
  failed: boolean;
}

export class CodexParser implements Parser {
  readonly #sessionId: SessionId;
  readonly #uuid: string;
  /** `.jsonl.zst` (Codex compresses rollouts once they are finished), or a dead `.jsonl`. */
  readonly #finished: boolean;
  #safe: RawRef;
  #pendingSinceSafe = false;
  #lastTime = 0;
  #privates = new Set<string>();

  // session
  #isChild = false;
  #agentPath: string | undefined;
  #startOrdinal: number | undefined;
  // header inputs
  #system: string | undefined;
  #tools: unknown[] | undefined;
  #params: Record<string, unknown> = {};
  #header: Header | undefined;
  #emittedHeaders = new Set<string>();
  #contextWindow: number | undefined;
  // turns
  #pendingTurn: PendingTurn | null = null;
  #inTurn = false;
  #turnsStarted = 0;
  // tool calls without output yet, in call order
  #openCalls: OpenCall[] = [];
  /** Web search ids seen (response_item web_search_call or item_completed WebSearch). */
  #webSearches = new Set<string>();
  /** Image generations still running (no output record follows; see `#imageResult`). */
  #generating = new Map<string, string | undefined>();
  /** A fork's inherited history, emitted once it is complete (an inherited `compacted` resets it). */
  #inheritedBlocks: { time: number; raw: RawRef; blocks: ContentBlockInput[] }[] = [];
  #extras = new Map<string, CallExtra>();
  #compactionMs: number | undefined;
  readonly #steps: StepBoundary;

  constructor(ctx: ParseContext) {
    const native = ctx.file.nativeSessionId?.toLowerCase();
    if (!native) throw new Error(`cannot derive a session id for ${ctx.file.path}`);
    this.#uuid = native;
    this.#finished = ctx.file.codec === 'zstd' || ctx.final === true;
    this.#sessionId = ctx.sessionId ?? codexSessionId(native);
    this.#safe = { fileId: ctx.fileId, line: ctx.startLine, offset: ctx.startOffset, len: 0 };
    this.#steps = new StepBoundary((out, at, raw) => this.#stepHead(out, at, raw));
  }

  get sessionId(): SessionId {
    return this.#sessionId;
  }

  safePoint(): RawRef {
    return { ...this.#safe };
  }

  /**
   * A live `.jsonl` may still be written: output items waiting for their usage stay buffered
   * (nothing is emitted), so the file task keeps this parser and continues at the committed end
   * on the next append instead of re-parsing the file. A `.zst`, or a `.jsonl` that was not live
   * when the parser was created (`ParseContext.final`), is finished: what is buffered is emitted
   * (the last step without usage).
   */
  flush(): ObsEvent[] {
    const out: ObsEvent[] = [];
    if (this.#finished) {
      this.#emitInherited(out);
      this.#steps.close(out);
    }
    return out;
  }

  push(record: RawRecord): ObsEvent[] {
    const out: ObsEvent[] = [];
    if (record.parseError !== undefined || !isObj(record.json)) {
      this.#advance(record, out, false);
      return out;
    }
    const j = record.json;
    const t = time(j.timestamp);
    if (t !== undefined && t > this.#lastTime) this.#lastTime = t;
    const at = t ?? this.#lastTime;
    const raw = rawRefOf(record);
    const type = str(j.type);
    const p = obj(j.payload) ?? {};
    const ordinal = num(j.ordinal);
    const inherited =
      this.#startOrdinal !== undefined && ordinal !== undefined && ordinal < this.#startOrdinal;
    let turnEnded = false;
    if (!inherited) this.#emitInherited(out);
    if (this.#steps.held && this.#releases(type, p)) this.#steps.release(out);
    if (inherited && type !== 'session_meta') {
      this.#inherited(type, p, at, raw, out);
    } else {
      switch (type) {
        case 'session_meta':
          this.#sessionMeta(p, at, raw, out);
          break;
        case 'turn_context':
          this.#turnContext(p);
          break;
        case 'response_item':
          this.#responseItem(j, p, at, raw, out);
          break;
        case 'event_msg':
          turnEnded = this.#eventMsg(j, p, at, raw, out);
          break;
        case 'token_usage_record':
          this.#tokenUsageRecord(p, at, raw, out);
          break;
        case 'compacted':
          this.#compacted(p, at, raw, out);
          break;
        default:
          if (type === undefined || !IGNORED_TYPES.has(type)) this.#unknown(j, type, at, raw, out);
      }
    }
    this.#advance(record, out, turnEnded);
    return out;
  }

  // ---------------------------------------------------------------------------

  /**
   * Whether a record ends a held usage record's step (step-boundary.ts): everything except a
   * `compacted` for that response, and records that do not belong to a request (notifications,
   * item_completed mirrors, world state).
   */
  #releases(type: string | undefined, p: Obj): boolean {
    if (type === 'compacted') return str(p.compaction_response_id) !== this.#steps.held?.responseId;
    if (type === 'event_msg') {
      const t = str(p.type);
      return t === 'task_started' || t === 'task_complete' || t === 'turn_aborted';
    }
    return type !== 'world_state' && type !== 'inter_agent_communication_metadata';
  }

  #unknown(j: Obj, type: string | undefined, at: number, raw: RawRef, out: ObsEvent[]): void {
    out.push({
      type: 'unknown',
      time: at,
      raw,
      ...(type !== undefined ? { recordType: type } : {}),
      json: scrubPrivate(j, privateValues(j, this.#privates)),
    });
  }

  #sessionMeta(p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    privateValues(p, this.#privates);
    const id = str(p.id)?.toLowerCase();
    // A forked thread starts with its own meta, then a copy of its parent's.
    if (id !== this.#uuid) return;
    const spawn = obj(obj(obj(p.source)?.subagent)?.thread_spawn);
    const parent = str(p.parent_thread_id) ?? str(spawn?.parent_thread_id);
    const forked = str(p.forked_from_id);
    const agentType = str(p.agent_role) ?? str(spawn?.agent_role);
    const agentName = str(p.agent_nickname) ?? str(spawn?.agent_nickname);
    this.#agentPath = str(p.agent_path) ?? str(spawn?.agent_path) ?? this.#agentPath;
    const start = num(p.subagent_history_start_ordinal);
    if (start !== undefined) this.#startOrdinal = start;
    const base = obj(p.base_instructions);
    const text = str(base?.text) ?? str(p.base_instructions);
    if (text !== undefined) this.#setHeader({ system: text });
    const dyn = arr(p.dynamic_tools);
    if (dyn && this.#tools === undefined) this.#setHeader({ tools: dyn });
    const parentId = parent ?? forked;
    const kind: SessionLinkKind = parent !== undefined ? 'spawn' : 'fork';
    const linked =
      parentId !== undefined && UUID_RE.test(parentId) && parentId.toLowerCase() !== id;
    this.#isChild = linked && kind === 'spawn';
    out.push(
      defined({
        type: 'session/start',
        time: at,
        raw,
        sessionId: this.#sessionId,
        agent: 'codex' as const,
        nativeId: this.#uuid,
        cwd: str(p.cwd),
        gitBranch: str(obj(p.git)?.branch),
        cliVersion: str(p.cli_version),
        parent: linked ? { nativeId: (parentId as string).toLowerCase(), kind } : undefined,
        agentType,
        agentName,
      }),
    );
    if (linked) {
      out.push(
        defined({
          type: 'subagent/link',
          time: at,
          raw,
          childSessionId: this.#sessionId,
          parentSessionId: codexSessionId(parentId as string),
          kind,
          agentType,
          agentName,
          meta: defined({
            agentPath: this.#agentPath,
            depth: num(spawn?.depth),
            threadSource: str(p.thread_source),
            forkedFrom: forked,
          }),
        }),
      );
    }
  }

  #setHeader(h: { system?: string; tools?: unknown[]; params?: Record<string, unknown> }): void {
    if (h.system !== undefined) this.#system = h.system;
    if (h.tools !== undefined) this.#tools = h.tools;
    if (h.params !== undefined) this.#params = h.params;
    this.#header = undefined;
  }

  #turnContext(p: Obj): void {
    this.#setHeader({ params: turnParams(p) });
  }

  /** Model, effort and request header of the step about to be emitted. */
  #stepHead(out: ObsEvent[], at: number, raw: RawRef): StepHead {
    this.#ensureTurn(out);
    // Activity outside a task (a window that starts mid-turn): ingest opens an implicit turn.
    this.#inTurn = true;
    this.#header ??= buildHeader({
      ...(this.#system !== undefined ? { system: this.#system } : {}),
      ...(this.#tools !== undefined ? { tools: this.#tools } : {}),
      params: this.#params,
    });
    const h = this.#header;
    if (!this.#emittedHeaders.has(h.hash)) {
      this.#emittedHeaders.add(h.hash);
      out.push(
        defined({
          type: 'request/header',
          time: at,
          raw,
          hash: h.hash,
          system: h.system,
          tools: h.tools,
          toolNames: h.toolNames,
          params: h.params,
          model: h.model,
        }),
      );
    }
    return defined({
      model: str(this.#params.model),
      effort: str(this.#params.effort),
      requestHeaderHash: h.hash,
      contextWindow: this.#contextWindow,
    });
  }

  // turns ---------------------------------------------------------------------

  /** Emits the deferred turn/start (without a prompt) when activity begins first. */
  #ensureTurn(out: ObsEvent[], blocks: ContentBlockInput[] = []): void {
    const t = this.#pendingTurn;
    if (!t) return;
    this.#pendingTurn = null;
    this.#inTurn = true;
    this.#turnsStarted++;
    out.push(
      defined({
        type: 'turn/start',
        time: t.time,
        raw: t.raw,
        nativeId: t.nativeId,
        trigger: t.trigger,
        blocks,
      }),
    );
  }

  #taskStarted(p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    this.#endTurn(out, at, raw, 'interrupted');
    const cw = num(p.model_context_window);
    if (cw !== undefined) this.#contextWindow = cw;
    const attribution = obj(p.turn_attribution);
    const nativeId = str(p.turn_id);
    // A spawned thread's first turn is its spawn, whatever the attribution says.
    const trigger =
      this.#isChild && this.#turnsStarted === 0
        ? 'subagent'
        : turnTrigger(str(attribution?.turn_trigger), this.#isChild);
    this.#pendingTurn = {
      time: at,
      raw,
      trigger,
      ...(nativeId !== undefined ? { nativeId } : {}),
    };
  }

  /** Closes the open turn; returns true when one was open. */
  #endTurn(
    out: ObsEvent[],
    at: number,
    raw: RawRef,
    status: 'completed' | 'interrupted' | 'error',
    p?: Obj,
  ): boolean {
    // Image generations that never reported completion end with their turn.
    for (const [callId, id] of this.#generating) {
      this.#steps.defer(out, this.#result(callId, 'interrupted', '', id, at, raw));
    }
    this.#generating.clear();
    this.#steps.endTurn(out);
    if (!this.#inTurn && !this.#pendingTurn) return false;
    this.#ensureTurn(out);
    this.#inTurn = false;
    out.push(
      defined({
        type: 'turn/end',
        time: at,
        raw,
        nativeId: p ? str(p.turn_id) : undefined,
        status,
        durationMs: p ? num(p.duration_ms) : undefined,
        ttftMs: p ? num(p.time_to_first_token_ms) : undefined,
        lastMessage: p ? str(p.last_agent_message) : undefined,
      }),
    );
    return true;
  }

  // records -------------------------------------------------------------------

  #eventMsg(j: Obj, p: Obj, at: number, raw: RawRef, out: ObsEvent[]): boolean {
    const type = str(p.type);
    switch (type) {
      case 'task_started':
        this.#taskStarted(p, at, raw, out);
        return false;
      case 'task_complete':
        return this.#endTurn(out, at, raw, p.error ? 'error' : 'completed', p);
      case 'turn_aborted':
        return this.#endTurn(out, at, raw, 'interrupted', p);
      case 'token_count': {
        const info = obj(p.info);
        const cw = num(info?.model_context_window);
        if (cw !== undefined) this.#contextWindow = cw;
        const last = obj(info?.last_token_usage);
        if (last) this.#steps.usage(out, codexUsage(last), undefined, at, raw, this.#contextWindow);
        return false;
      }
      case 'item_completed':
        this.#itemCompleted(j, obj(p.item) ?? {}, p, at, raw, out);
        return false;
      case 'exec_command_end':
      case 'patch_apply_end':
        this.#legacyEnd(type, p);
        return false;
      default:
        if (type === undefined || !IGNORED_EVENTS.has(type))
          this.#unknown(j, `event_msg/${type ?? ''}`, at, raw, out);
        return false;
    }
  }

  #extraFor(callId: string | undefined): CallExtra | undefined {
    const id = callId;
    if (id === undefined) return undefined;
    let x = this.#extras.get(id);
    if (!x) {
      x = { commands: [], changes: [], failed: false };
      this.#extras.set(id, x);
    }
    return x;
  }

  /**
   * The call an item_completed CommandExecution / FileChange belongs to: its item id is not a
   * call id, so the one open exec-type call, or the open call whose input contains the command
   * (or a changed file's name). Undefined when ambiguous or none (e.g. a background
   * unified_exec_startup completion): the item is dropped.
   */
  #execCallFor(needles: string[]): string | undefined {
    const execs = this.#openCalls.filter((c) => EXEC_TOOLS.has(c.name));
    const hay = (c: OpenCall) => needles.some((n) => n.length > 0 && c.text.includes(n));
    const matching = this.#openCalls.filter(hay);
    if (matching.length === 1) return matching[0]?.id;
    if (execs.length === 1) return execs[0]?.id;
    return undefined;
  }

  #itemCompleted(j: Obj, item: Obj, p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const type = str(item.type);
    const startedMs = num(p.started_at_ms);
    const completedMs = num(p.completed_at_ms);
    switch (type) {
      case 'CommandExecution': {
        const cmd = arr(item.command)?.filter((c): c is string => typeof c === 'string') ?? [];
        const last = cmd.at(-1) ?? '';
        const x = this.#extraFor(this.#execCallFor([last, JSON.stringify(last).slice(1, -1)]));
        if (!x) return;
        const d = obj(item.duration);
        const durationMs =
          d !== undefined
            ? Math.round((num(d.secs) ?? 0) * 1000 + (num(d.nanos) ?? 0) / 1e6)
            : startedMs !== undefined && completedMs !== undefined
              ? completedMs - startedMs
              : undefined;
        const exitCode = num(item.exit_code);
        const output = str(item.aggregated_output) ?? '';
        x.commands.push(
          defined({
            command: arr(item.command)?.filter((c) => typeof c === 'string'),
            cwd: str(item.cwd),
            parsed: arr(item.parsed_cmd)
              ?.map((c) => (isObj(c) ? str(c.cmd) : undefined))
              .filter((c) => c !== undefined),
            status: str(item.status),
            exitCode,
            durationMs,
            output:
              output.length > EXTRA_OUTPUT_CHARS ? output.slice(0, EXTRA_OUTPUT_CHARS) : output,
            outputTruncated: output.length > EXTRA_OUTPUT_CHARS ? true : undefined,
          }),
        );
        if (item.status === 'failed' || item.status === 'declined') x.failed = true;
        if (exitCode !== undefined) x.exitCode = exitCode;
        if (durationMs !== undefined) x.durationMs = (x.durationMs ?? 0) + durationMs;
        return;
      }
      case 'FileChange': {
        const changes = obj(item.changes) ?? {};
        const names = Object.keys(changes).map((k) => k.split('/').pop() ?? k);
        const x = this.#extraFor(this.#execCallFor(names));
        if (!x) return;
        for (const [path, c] of Object.entries(changes)) {
          if (!isObj(c)) continue;
          x.changes.push(
            defined({
              path,
              type: str(c.type),
              diff: str(c.unified_diff),
              content: str(c.content),
              movePath: str(c.move_path),
            }),
          );
        }
        if (item.status === 'failed' || item.status === 'declined') x.failed = true;
        return;
      }
      case 'WebSearch': {
        // Hosted web search: recorded only as item_completed in recent rollouts.
        const id = str(item.id);
        if (!id || this.#webSearches.has(id)) return;
        this.#toolCall(
          'web_search_call',
          {
            id,
            call_id: id,
            status: str(item.status) ?? 'completed',
            action: item.action ?? { query: item.query },
          },
          at,
          raw,
          out,
        );
        return;
      }
      case 'ContextCompaction':
        if (startedMs !== undefined && completedMs !== undefined)
          this.#compactionMs = Math.max(0, completedMs - startedMs);
        return;
      case 'SubAgentActivity': {
        const child = str(item.agent_thread_id);
        if (item.kind !== 'started' || !child || !UUID_RE.test(child)) return;
        if (child.toLowerCase() === this.#uuid) return;
        const callId = str(item.id);
        // Behind the step that holds the spawn call (it may still wait for its usage record).
        this.#steps.defer(
          out,
          defined({
            type: 'subagent/link',
            time: at,
            raw,
            childSessionId: codexSessionId(child),
            childNativeId: child.toLowerCase(),
            nativeToolCallId: callId,
            kind: 'spawn' as const,
          }),
        );
        return;
      }
      default:
        if (type === undefined || !IGNORED_ITEMS.has(type))
          this.#unknown(j, `item_completed/${type ?? ''}`, at, raw, out);
    }
  }

  /** Older rollouts: exec_command_end / patch_apply_end carry the call id. */
  #legacyEnd(type: string, p: Obj): void {
    const x = this.#extraFor(str(p.call_id));
    if (!x) return;
    if (type === 'exec_command_end') {
      const exitCode = num(p.exit_code);
      const d = obj(p.duration);
      const durationMs =
        d !== undefined
          ? Math.round((num(d.secs) ?? 0) * 1000 + (num(d.nanos) ?? 0) / 1e6)
          : undefined;
      const output = str(p.aggregated_output) ?? str(p.formatted_output) ?? '';
      x.commands.push(
        defined({
          command: arr(p.command)?.filter((c) => typeof c === 'string'),
          cwd: str(p.cwd),
          exitCode,
          durationMs,
          output: output.slice(0, EXTRA_OUTPUT_CHARS),
          outputTruncated: output.length > EXTRA_OUTPUT_CHARS ? true : undefined,
        }),
      );
      if (exitCode !== undefined) x.exitCode = exitCode;
      if (durationMs !== undefined) x.durationMs = (x.durationMs ?? 0) + durationMs;
    } else {
      for (const [path, c] of Object.entries(obj(p.changes) ?? {})) {
        if (isObj(c)) x.changes.push({ path, ...c });
      }
      if (p.success === false) x.failed = true;
    }
  }

  #tokenUsageRecord(p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const thread = str(p.thread_id)?.toLowerCase();
    if (thread !== undefined && thread !== this.#uuid) return;
    const u = obj(p.usage);
    if (!u) return;
    this.#steps.usage(out, codexUsage(u), str(p.response_id), at, raw, this.#contextWindow);
  }

  #responseItem(j: Obj, p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const type = str(p.type);
    const id = str(p.id);
    switch (type) {
      case 'reasoning':
        this.#steps.add(
          { type: 'step/output', time: at, raw, blocks: [reasoningBlock(p, [])] },
          out,
        );
        return;
      case 'message': {
        const role = str(p.role);
        if (role === 'assistant') {
          const blocks = messageBlocks(p.content, 'assistant', [], id);
          if (blocks.length > 0)
            this.#steps.add({ type: 'step/output', time: at, raw, blocks }, out);
          return;
        }
        this.#input(
          p.content,
          role === 'developer' ? 'developer' : role === 'system' ? 'system' : 'user',
          id,
          at,
          raw,
          out,
        );
        return;
      }
      case 'agent_message': {
        const author = str(p.author);
        if (author !== undefined && author === this.#agentPath) {
          const blocks = messageBlocks(p.content, 'assistant', [], id);
          if (blocks.length > 0)
            this.#steps.add({ type: 'step/output', time: at, raw, blocks }, out);
          return;
        }
        this.#input(p.content, 'agent', id, at, raw, out);
        return;
      }
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call':
      case 'tool_search_call':
      case 'web_search_call':
      case 'image_generation_call':
        this.#toolCall(type, p, at, raw, out);
        return;
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output':
        this.#toolOutput(p, at, raw, out);
        return;
      case 'additional_tools': {
        const tools = arr(p.tools);
        if (tools) this.#setHeader({ tools });
        return;
      }
      case 'compaction':
        // The encrypted summary item; the `compacted` record that follows carries it too.
        return;
      default:
        if (type !== undefined && IGNORED_ITEMS_RESPONSE.has(type)) return;
        this.#unknown(j, `response_item/${type ?? ''}`, at, raw, out);
    }
  }

  /** User / developer / inter-agent input: the turn's prompt, or context within the turn. */
  #input(
    content: unknown,
    role: 'user' | 'developer' | 'system' | 'agent',
    id: string | undefined,
    at: number,
    raw: RawRef,
    out: ObsEvent[],
  ): void {
    const text = messageText(content);
    const injected = role === 'user' && INJECTED_USER_RE.test(text);
    const flags: ContentFlag[] = injected || role === 'developer' ? ['meta'] : [];
    const blocks = messageBlocks(content, role === 'agent' ? 'user' : role, flags, id);
    const prompt = (role === 'user' && !injected) || role === 'agent';
    const opens = prompt && (this.#pendingTurn !== null || !this.#inTurn);
    // A user prompt (or the message that opens a turn) ends the request; other input that
    // arrives mid-request (inter-agent messages, injected context) waits behind it.
    if (opens || (role === 'user' && !injected)) this.#steps.close(out);
    else this.#steps.soft(out);
    if (blocks.length === 0) return;
    if (prompt && this.#pendingTurn) {
      this.#ensureTurn(out, blocks);
      return;
    }
    if (prompt && !this.#inTurn) {
      // No task_started (older rollouts): the prompt opens the turn.
      this.#pendingTurn = {
        time: at,
        raw,
        trigger:
          this.#isChild && (role === 'agent' || this.#turnsStarted === 0) ? 'subagent' : 'human',
      };
      this.#ensureTurn(out, blocks);
      return;
    }
    this.#steps.defer(out, { type: 'step/output', time: at, raw, blocks });
  }

  #toolCall(type: string, p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const callId = str(p.call_id) ?? str(p.id);
    if (!callId) return;
    let name: string;
    let input: unknown;
    let text: string;
    if (type === 'function_call') {
      name = toolName(str(p.name) ?? 'unknown', str(p.namespace));
      text = str(p.arguments) ?? '';
      try {
        input = JSON.parse(text);
      } catch {
        input = { arguments: text };
      }
    } else if (type === 'custom_tool_call') {
      name = str(p.name) ?? 'unknown';
      text = str(p.input) ?? '';
      input = name === 'apply_patch' ? { patch: text } : { command: text };
    } else if (type === 'image_generation_call') {
      name = 'image_generation';
      // `result` is the base64 image itself: never part of the input / text.
      input =
        str(p.revised_prompt) !== undefined ? { revised_prompt: str(p.revised_prompt) } : null;
      text = JSON.stringify(input);
    } else {
      name = type === 'local_shell_call' ? 'local_shell' : type.replace(/_call$/, '');
      input = p.action ?? p.arguments ?? null;
      text = JSON.stringify(input);
    }
    this.#steps.add(
      {
        type: 'step/output',
        time: at,
        raw,
        blocks: [
          {
            role: 'assistant',
            kind: 'tool_use',
            text,
            toolCallId: callId,
            ...(str(p.id) ? { nativeId: str(p.id) as string } : {}),
          },
        ],
      },
      out,
    );
    this.#steps.add(
      {
        type: 'tool/call',
        time: at,
        raw,
        nativeCallId: callId,
        name,
        kind: codexToolKind(name),
        input,
      },
      out,
    );
    this.#openCalls.push({ id: callId, name, text });
    if (this.#openCalls.length > 256) this.#openCalls.shift();
    if (type === 'image_generation_call') this.#imageResult(callId, p, at, raw, out);
    // Web search has no separate output record: it is complete when logged (and does not end
    // the request: the model keeps generating).
    if (type === 'web_search_call') {
      this.#webSearches.add(callId);
      const id = str(p.id);
      if (id) this.#webSearches.add(id);
      this.#steps.defer(
        out,
        this.#result(callId, str(p.status) === 'failed' ? 'error' : 'ok', '', str(p.id), at, raw),
      );
    }
  }

  /**
   * Image generation has no output record either: the call item carries its end state and the
   * image (`result`, base64). Complete it when the item says it is done; one still generating
   * is completed as `interrupted` when its turn ends.
   */
  #imageResult(callId: string, p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const status = str(p.status);
    if (status === 'in_progress' || status === 'generating') {
      this.#generating.set(callId, str(p.id));
      return;
    }
    this.#generating.delete(callId);
    const image = str(p.result);
    const output =
      status === 'failed'
        ? 'image generation failed'
        : image !== undefined
          ? `[image: ${Math.round((image.length * 3) / 4 / 1024)} KiB]`
          : '[image]';
    this.#steps.defer(
      out,
      this.#result(callId, status === 'failed' ? 'error' : 'ok', output, str(p.id), at, raw),
    );
  }

  #toolOutput(p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    // Codex runs tools while the response streams: the output does not end the request
    // (except in token_count-era rollouts).
    this.#steps.soft(out);
    const callId = str(p.call_id);
    const text = outputText(p.output ?? (p.tools !== undefined ? p.tools : ''));
    if (!callId) {
      this.#steps.defer(out, {
        type: 'step/output',
        time: at,
        raw,
        blocks: [{ role: 'tool', kind: 'tool_result', text }],
      });
      return;
    }
    let status: ToolStatus = 'ok';
    // Older function outputs are JSON with metadata.exit_code.
    let exit: number | undefined;
    if (typeof p.output === 'string' && p.output.startsWith('{')) {
      try {
        const o = JSON.parse(p.output) as unknown;
        exit = isObj(o) ? num(obj(o.metadata)?.exit_code) : undefined;
      } catch {
        // plain text
      }
    }
    const x = this.#extras.get(callId);
    if (x?.failed) status = 'error';
    if (exit !== undefined && exit !== 0) status = 'error';
    this.#steps.defer(out, this.#result(callId, status, text, str(p.id), at, raw, exit));
  }

  #result(
    callId: string,
    status: ToolStatus,
    text: string,
    nativeId: string | undefined,
    at: number,
    raw: RawRef,
    exit?: number,
  ): ObsEvent {
    const x = this.#extras.get(callId);
    this.#extras.delete(callId);
    this.#openCalls = this.#openCalls.filter((c) => c.id !== callId);
    const extra =
      x && (x.commands.length > 0 || x.changes.length > 0)
        ? defined({
            commands: x.commands.length > 0 ? x.commands : undefined,
            changes: x.changes.length > 0 ? x.changes : undefined,
          })
        : undefined;
    const exitCode = exit ?? (x && x.commands.length === 1 ? x.exitCode : undefined);
    return defined({
      type: 'tool/result',
      time: at,
      raw,
      nativeCallId: callId,
      nativeId,
      status,
      output: text,
      exitCode,
      durationMs: x?.durationMs,
      endedAt: at,
      extra,
    }) as ObsEvent;
  }

  #compacted(p: Obj, at: number, raw: RawRef, out: ObsEvent[]): void {
    const id = str(p.compaction_response_id);
    // The usage record right before is the compaction request's own: not a step.
    const held = this.#steps.takeHeld(id);
    this.#steps.close(out);
    const callUsage = held?.usage ?? latestCallUsage(p);
    for (const it of (arr(p.replacement_history) ?? []).filter(isObj)) {
      const tools = it.type === 'additional_tools' ? arr(it.tools) : undefined;
      if (tools) this.#setHeader({ tools });
    }
    const inTurn = this.#inTurn || this.#pendingTurn !== null;
    this.#ensureTurn(out);
    compactionEvents(
      {
        p,
        at,
        raw,
        inTurn,
        ...(callUsage ? { callUsage } : {}),
        ...(this.#compactionMs !== undefined ? { durationMs: this.#compactionMs } : {}),
      },
      out,
    );
    this.#compactionMs = undefined;
  }

  /**
   * A forked thread's inherited history: context only (no turns, steps or compactions). Held
   * until it ends, because an inherited `compacted` replaces everything inherited before it
   * (the parent's context was compacted before the fork).
   */
  #inherited(type: string | undefined, p: Obj, at: number, raw: RawRef, _out: ObsEvent[]): void {
    let blocks: ContentBlockInput[] = [];
    if (type === 'compacted') {
      this.#inheritedBlocks = [];
      for (const it of (arr(p.replacement_history) ?? []).filter(isObj)) {
        const t = str(it.type);
        if (t === 'additional_tools') {
          const tools = arr(it.tools);
          if (tools) this.#setHeader({ tools });
        } else if (t !== 'compaction' && t !== 'compaction_summary')
          blocks.push(...replayBlocks(it));
      }
    } else if (type === 'response_item') {
      if (p.type === 'additional_tools') {
        const tools = arr(p.tools);
        if (tools) this.#setHeader({ tools });
      } else if (p.type !== 'compaction') blocks = replayBlocks(p);
    } else if (type === 'turn_context') {
      this.#turnContext(p);
    }
    if (blocks.length > 0) this.#inheritedBlocks.push({ time: at, raw, blocks });
  }

  #emitInherited(out: ObsEvent[]): void {
    if (this.#inheritedBlocks.length === 0) return;
    for (const b of this.#inheritedBlocks) out.push({ type: 'step/output', ...b });
    this.#inheritedBlocks = [];
  }

  /**
   * design.md §5.4 step 3: the next resume offset. It moves right after a turn ends (with
   * nothing buffered), and past records that leave nothing pending while no turn is open.
   */
  #advance(record: RawRecord, out: ObsEvent[], turnEnded: boolean): void {
    const after: RawRef = {
      fileId: record.fileId,
      line: record.line + 1,
      offset: record.nextOffset ?? record.offset + record.len + 1,
      len: 0,
    };
    const idle =
      !this.#inTurn &&
      this.#pendingTurn === null &&
      !this.#steps.pending &&
      this.#inheritedBlocks.length === 0;
    if (turnEnded && idle) {
      this.#safe = after;
      this.#pendingSinceSafe = false;
      return;
    }
    const meaningful = out.some((e) => e.type !== 'session/start' && e.type !== 'subagent/link');
    if (idle && !this.#pendingSinceSafe && !meaningful) {
      this.#safe = after;
      return;
    }
    if (meaningful || !idle) this.#pendingSinceSafe = true;
  }
}
