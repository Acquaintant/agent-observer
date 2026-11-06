/**
 * Entities of the unified data model (design.md §3.1).
 *
 * All times are epoch milliseconds. Every entity is keyed by deterministic business keys
 * (session id + per-session sequence numbers, native call ids, content hashes) so that
 * re-ingesting a source produces identical keys (design.md §5.1). Every derived entity carries
 * the `RawRef` of the record it came from.
 */
import type { AgentKind, SessionId } from './ids';
import type { RawRef } from './raw';
import type { Usage, UsageSource } from './usage';

export type EpochMs = number;

/**
 * Reference to a large payload stored in the BlobStore. Identified by the sha256 (hex) of the
 * uncompressed bytes, so it is the same in every storage implementation.
 */
export interface BlobRef {
  hash: string;
  /** Uncompressed size in bytes. */
  size: number;
  mediaType: string;
}

/** Inline text up to 2 KiB, otherwise a 512-character preview plus a blob (design.md §5.3). */
export interface TextOrBlob {
  /** Full text when `blob` is absent, otherwise a preview. */
  text: string | null;
  blob?: BlobRef;
  /** Byte length of the full content. */
  byteLen: number;
}

export const INLINE_TEXT_MAX_BYTES = 2048;
export const PREVIEW_CHARS = 512;

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export type SessionStatus = 'live' | 'idle' | 'ended' | 'source_missing' | 'pruned';

export interface SessionStats {
  turnCount: number;
  stepCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  compactionCount: number;
  subagentCount: number;
  usage: Usage;
  peakContextTokens: number | null;
  lastContextTokens: number | null;
  /**
   * Window size in tokens. Codex records it; for Claude Code the store derives it on read from the
   * model id and the peak (`claudeContextWindow`). `null` = unknown (shown as "–").
   */
  contextWindow: number | null;
}

export interface SessionParent {
  sessionId: SessionId;
  /** Native id of the tool call in the parent that started this session, when known. */
  toolCallId?: string;
}

export interface Session {
  id: SessionId;
  agent: AgentKind;
  /** The agent's own session / thread id. */
  nativeId: string;
  cwd: string | null;
  gitBranch?: string;
  title?: string;
  firstPrompt?: string;
  model?: string;
  cliVersion?: string;
  startedAt: EpochMs | null;
  lastEventAt: EpochMs | null;
  endedAt?: EpochMs;
  status: SessionStatus;
  parent?: SessionParent;
  /** Top-level session of the tree; equals `id` for top-level sessions. */
  rootSessionId: SessionId;
  depth: number;
  agentType?: string;
  agentName?: string;
  stats: SessionStats;
  /** Incremented by every write transaction touching the session; drives SSE. */
  revision: number;
  adapterVersion: number;
  raw?: RawRef;
}

export type SessionLinkKind = 'subagent' | 'spawn' | 'resume' | 'fork';

export interface SessionLink {
  parentSessionId: SessionId;
  childSessionId: SessionId;
  kind: SessionLinkKind;
  viaToolCallId?: string;
  meta?: unknown;
}

// ---------------------------------------------------------------------------
// Turn / Step
// ---------------------------------------------------------------------------

export type TurnTrigger = 'human' | 'queued' | 'system' | 'subagent';
export type TurnStatus = 'open' | 'completed' | 'interrupted' | 'error';

/** One user (or system) input until the agent stops. */
export interface Turn {
  sessionId: SessionId;
  seq: number;
  nativeId?: string;
  trigger: TurnTrigger;
  promptPreview: string | null;
  /** Content block holding the full prompt, when there is one. */
  promptBlockSeq?: number;
  startedAt: EpochMs | null;
  endedAt?: EpochMs;
  durationMs?: number;
  status: TurnStatus;
  stepCount: number;
  toolCallCount: number;
  usage: Usage;
  raw?: RawRef;
}

/** One model request and its response. */
export interface Step {
  sessionId: SessionId;
  seq: number;
  turnSeq: number;
  seqInTurn: number;
  /** Claude `message.id`; Codex `response_id`. */
  nativeRequestId?: string;
  model: string | null;
  effort?: string;
  /** Hash of the deduplicated system prompt + tool definitions snapshot. */
  requestHeaderHash?: string;
  /** Incremented by every compaction. */
  contextEpoch: number;
  usage: Usage;
  usageSource: UsageSource;
  /** Tokens in the request context (input + cache read + cache write). */
  contextTokens: number | null;
  ttftMs?: number;
  startedAt: EpochMs | null;
  endedAt?: EpochMs;
  stopReason?: string;
  error?: string;
  raw?: RawRef;
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

export type ContentRole = 'system' | 'user' | 'assistant' | 'tool' | 'developer';
export type ContentKind =
  | 'text'
  | 'thinking'
  | 'reasoning'
  | 'tool_use'
  | 'tool_result'
  | 'image'
  | 'attachment'
  | 'meta'
  | 'summary';

/** Bit flags stored in `content_blocks.flags`. */
export const ContentFlags = {
  meta: 1,
  sidechain: 2,
  synthetic: 4,
  encrypted: 8,
  compactSummary: 16,
  /**
   * Content the agent placed into the context without a request of this session producing it:
   * a forked Codex thread's inherited history, or a compaction's replacement history. Assistant
   * blocks with this flag do not open a step.
   */
  replayed: 32,
} as const;
export type ContentFlag = keyof typeof ContentFlags;

export function encodeContentFlags(flags: Iterable<ContentFlag>): number {
  let bits = 0;
  for (const f of flags) bits |= ContentFlags[f];
  return bits;
}

export function decodeContentFlags(bits: number): ContentFlag[] {
  return (Object.keys(ContentFlags) as ContentFlag[]).filter((f) => (bits & ContentFlags[f]) !== 0);
}

export function hasContentFlag(bits: number, flag: ContentFlag): boolean {
  return (bits & ContentFlags[flag]) !== 0;
}

export interface ContentBlock {
  sessionId: SessionId;
  /** Session-wide order. */
  seq: number;
  turnSeq?: number;
  /** Absent for user input and tool results. */
  stepSeq?: number;
  role: ContentRole;
  kind: ContentKind;
  content: TextOrBlob;
  tokensEst?: number;
  /** Bit set of `ContentFlags`. */
  flags: number;
  raw?: RawRef;
}

// ---------------------------------------------------------------------------
// Tools and hooks
// ---------------------------------------------------------------------------

export type ToolKind = 'builtin' | 'mcp' | 'custom' | 'shell' | 'subagent';
export type ToolStatus = 'pending' | 'ok' | 'error' | 'denied' | 'interrupted';

export interface ToolCall {
  sessionId: SessionId;
  seq: number;
  turnSeq: number;
  stepSeq: number;
  nativeCallId: string;
  name: string;
  kind: ToolKind;
  /** Parsed input when it is small JSON; large inputs live in `inputBlob`. */
  input: unknown;
  inputBlob?: BlobRef;
  inputSummary?: string;
  output: TextOrBlob | null;
  /** Content block holding the tool result, when there is one. */
  outputBlockSeq?: number;
  status: ToolStatus;
  exitCode?: number;
  startedAt?: EpochMs;
  endedAt?: EpochMs;
  durationMs?: number;
  subagentSessionId?: SessionId;
  /** Structured execution detail as JSON text (`ToolResultEvent.extra`; Codex only). */
  extra?: TextOrBlob;
  raw?: RawRef;
  resultRaw?: RawRef;
}

export interface HookRun {
  sessionId: SessionId;
  seq: number;
  turnSeq?: number;
  stepSeq?: number;
  /** PreToolUse | PostToolUse | Stop | SessionStart | UserPromptSubmit | … */
  event: string;
  command?: string;
  decision?: string;
  exitCode?: number;
  durationMs?: number;
  stdout?: BlobRef;
  stderr?: BlobRef;
  preview?: string;
  toolCallId?: string;
  at?: EpochMs;
  raw?: RawRef;
}

// ---------------------------------------------------------------------------
// Compaction and the context-window model
// ---------------------------------------------------------------------------

export type CompactionTrigger = 'auto' | 'manual' | 'overflow' | 'unknown';

/** Parts of a compaction the sources do not record; the UI labels them "not recorded". */
export type CompactionMissingField = 'prompt' | 'summary' | 'rawOutput' | 'callUsage' | 'tokens';

export interface ShadowedRange {
  fromItemSeq: number;
  toItemSeq: number;
}

/** Content carried over verbatim into the post-compaction context. */
export interface KeptRef {
  kind: 'block' | 'tool_call' | 'native';
  /** Block seq, native tool call id, or a native message id / uuid. */
  ref: string | number;
}

export interface Compaction {
  sessionId: SessionId;
  seq: number;
  trigger: CompactionTrigger;
  at: EpochMs | null;
  durationMs?: number;
  afterStepSeq?: number;
  beforeStepSeq?: number;
  epochBefore: number;
  epochAfter: number;
  preTokens?: number;
  postTokens?: number;
  /** Context range that was compacted away; the raw data is kept and only marked. */
  shadowed?: ShadowedRange;
  keptRefs: KeptRef[];
  /** Claude: the summary text block. Codex: an `encrypted`-flagged block. */
  summaryBlockSeq?: number;
  /** Usage of the compaction call itself (Codex can link it). */
  callUsage?: Usage;
  missing: CompactionMissingField[];
  raw?: RawRef;
}

export type ContextItemKind =
  | 'message'
  | 'tool_use'
  | 'tool_result'
  | 'summary'
  | 'kept'
  | 'attachment';

/**
 * When each piece of content entered the context window and when it left it (design.md §3.1).
 *
 * Items belong to one epoch. `addedStepSeq` is the first request that contained the item — the
 * step that was next when its content appeared, which may not exist yet. A compaction drops
 * every item of the old epoch (`droppedStepSeq` = the first request after it,
 * `droppedByCompactionSeq` = its seq); content it carries over verbatim reappears in the new
 * epoch as `kept` items pointing at the same block, after the `summary` item.
 */
export interface ContextItem {
  sessionId: SessionId;
  seq: number;
  epoch: number;
  blockSeq?: number;
  toolCallId?: string;
  kind: ContextItemKind;
  tokensEst?: number;
  /** First request that contained the item. */
  addedStepSeq: number;
  /** First request that no longer contained the item. */
  droppedStepSeq?: number;
  droppedByCompactionSeq?: number;
  /**
   * Record that created the item: the content block's record, or the compaction boundary for
   * `kept` items. Used to truncate a file's tail (`truncateDerived`) consistently.
   */
  raw?: RawRef;
}

// ---------------------------------------------------------------------------
// Request header (system prompt + tool definitions snapshot)
// ---------------------------------------------------------------------------

/** Deduplicated by `hash` = sha256(normalised system || tools || params). */
export interface RequestHeader {
  hash: string;
  system?: BlobRef;
  tools?: BlobRef;
  toolNames: string[];
  params: Record<string, unknown>;
  model: string | null;
  systemTokensEst?: number;
  toolsTokensEst?: number;
  firstSeenAt: EpochMs;
}

export function emptySessionStats(): SessionStats {
  return {
    turnCount: 0,
    stepCount: 0,
    toolCallCount: 0,
    toolErrorCount: 0,
    compactionCount: 0,
    subagentCount: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    peakContextTokens: null,
    lastContextTokens: null,
    contextWindow: null,
  };
}
