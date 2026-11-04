/**
 * Unified, append-only event stream (design.md §3.2).
 *
 * Adapters only translate raw records into these events; they do not build structure. The
 * ingest assembler turns the stream into the Session → Turn → Step tree, assigns sequence
 * numbers and pairs tool calls with their results.
 */
import type {
  CompactionMissingField,
  CompactionTrigger,
  ContentFlag,
  ContentKind,
  ContentRole,
  EpochMs,
  SessionLinkKind,
  ToolKind,
  ToolStatus,
  TurnStatus,
  TurnTrigger,
} from './entities';
import type { AgentKind, SessionId } from './ids';
import type { RawRef } from './raw';
import type { Usage } from './usage';

export const OBS_EVENT_TYPES = [
  'session/start',
  'turn/start',
  'step/start',
  'step/output',
  'step/usage',
  'tool/call',
  'tool/result',
  'hook/run',
  'request/header',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'subagent/link',
  'turn/end',
  'unknown',
] as const;

export type ObsEventType = (typeof OBS_EVENT_TYPES)[number];

interface EventBase<T extends ObsEventType> {
  type: T;
  /** Event time. Adapters fall back to the last known timestamp of the file when absent. */
  time: EpochMs;
  raw: RawRef;
}

/** Content emitted by an adapter, before ingest assigns sequence numbers and blobs. */
export interface ContentBlockInput {
  role: ContentRole;
  kind: ContentKind;
  /** Text content (also used for serialised JSON of tool inputs / outputs). */
  text?: string;
  /** Inline binary payload (e.g. base64 image data), stored as a blob by ingest. */
  data?: string;
  mediaType?: string;
  flags?: ContentFlag[];
  /** Native ids (message uuid, item id, …) used to link compactions and context items. */
  nativeId?: string;
  /** For tool_use / tool_result blocks. */
  toolCallId?: string;
}

export interface SessionStartEvent extends EventBase<'session/start'> {
  sessionId: SessionId;
  agent: AgentKind;
  nativeId: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  cliVersion?: string;
  title?: string;
  /** Set when the file itself declares its parent (Codex `parent_thread_id`, `forked_from_id`). */
  parent?: { nativeId: string; kind: SessionLinkKind };
  agentType?: string;
  agentName?: string;
}

export interface TurnStartEvent extends EventBase<'turn/start'> {
  nativeId?: string;
  trigger: TurnTrigger;
  /** The prompt (or system input) that started the turn. */
  blocks: ContentBlockInput[];
}

export interface StepStartEvent extends EventBase<'step/start'> {
  /** Claude `message.id`; Codex `response_id`. */
  nativeRequestId?: string;
  model?: string;
  effort?: string;
  /** `request/header` hash in effect for this request. */
  requestHeaderHash?: string;
}

export interface StepOutputEvent extends EventBase<'step/output'> {
  nativeRequestId?: string;
  blocks: ContentBlockInput[];
}

export interface StepUsageEvent extends EventBase<'step/usage'> {
  nativeRequestId?: string;
  /**
   * Partial usage of this one request; repeated reports for the same request are merged with
   * `mergeUsage` (field-wise max). Adapters must never pass running / cumulative session totals
   * (e.g. Codex `total_token_usage`) here — only the per-request numbers.
   */
  usage: Partial<Usage>;
  contextWindow?: number;
  stopReason?: string;
  ttftMs?: number;
  endedAt?: EpochMs;
  error?: string;
}

export interface ToolCallEvent extends EventBase<'tool/call'> {
  nativeCallId: string;
  nativeRequestId?: string;
  name: string;
  kind: ToolKind;
  input: unknown;
}

export interface ToolResultEvent extends EventBase<'tool/result'> {
  nativeCallId: string;
  /** Native id of the record carrying the result (Claude message uuid); links kept refs. */
  nativeId?: string;
  status: ToolStatus;
  /** Result text (serialised JSON for structured output). */
  output?: string;
  /** Agent-specific structured result (e.g. Claude `toolUseResult`); not persisted. */
  detail?: unknown;
  /**
   * Structured execution detail that is persisted with the call (`ToolCall.extra`) and shown by
   * the inspector: Codex commands run (exit code, duration, output) and file changes (diffs).
   */
  extra?: unknown;
  exitCode?: number;
  durationMs?: number;
  endedAt?: EpochMs;
}

export interface HookRunEvent extends EventBase<'hook/run'> {
  event: string;
  command?: string;
  decision?: string;
  exitCode?: number;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  nativeToolCallId?: string;
}

export interface RequestHeaderEvent extends EventBase<'request/header'> {
  hash: string;
  /** Serialised system prompt. */
  system?: string;
  /** Serialised tool definitions. */
  tools?: string;
  toolNames: string[];
  params: Record<string, unknown>;
  model?: string;
}

export interface CompactionStartEvent extends EventBase<'compaction/start'> {
  trigger: CompactionTrigger;
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  /** Native ids (uuids / item ids) of content kept verbatim in the new context. */
  keptNativeIds?: string[];
  /** Native id of the last record before the boundary (Claude `logicalParentUuid`). */
  shadowedUntilNativeId?: string;
  missing: CompactionMissingField[];
}

export interface CompactionSummaryEvent extends EventBase<'compaction/summary'> {
  /** Summary text (Claude); absent when the summary is encrypted (Codex). */
  text?: string;
  encrypted: boolean;
}

export interface CompactionEndEvent extends EventBase<'compaction/end'> {
  /** Codex `replacement_history`, i.e. the post-compaction context, as blocks. */
  replacement?: ContentBlockInput[];
  /** Codex `compaction_response_id`, used to link the compaction call's usage. */
  callResponseId?: string;
  callUsage?: Partial<Usage>;
}

export interface SubagentLinkEvent extends EventBase<'subagent/link'> {
  /** Child session id when it is known from the parent side. */
  childSessionId?: SessionId;
  childNativeId?: string;
  parentSessionId?: SessionId;
  nativeToolCallId?: string;
  kind: SessionLinkKind;
  agentType?: string;
  agentName?: string;
  meta?: unknown;
}

export interface TurnEndEvent extends EventBase<'turn/end'> {
  nativeId?: string;
  status: TurnStatus;
  durationMs?: number;
  ttftMs?: number;
  /** Final assistant message, when the agent reports it separately. */
  lastMessage?: string;
}

/** Any record the adapter does not understand; kept verbatim so nothing is lost. */
export interface UnknownEvent extends EventBase<'unknown'> {
  /** The record's own type tag, when it has one. */
  recordType?: string;
  reason?: string;
  json: unknown;
}

export type ObsEvent =
  | SessionStartEvent
  | TurnStartEvent
  | StepStartEvent
  | StepOutputEvent
  | StepUsageEvent
  | ToolCallEvent
  | ToolResultEvent
  | HookRunEvent
  | RequestHeaderEvent
  | CompactionStartEvent
  | CompactionSummaryEvent
  | CompactionEndEvent
  | SubagentLinkEvent
  | TurnEndEvent
  | UnknownEvent;

export type ObsEventOf<T extends ObsEventType> = Extract<ObsEvent, { type: T }>;

export function isObsEventType(value: string): value is ObsEventType {
  return (OBS_EVENT_TYPES as readonly string[]).includes(value);
}

export function isEventOf<T extends ObsEventType>(
  event: ObsEvent,
  type: T,
): event is ObsEventOf<T> {
  return event.type === type;
}
