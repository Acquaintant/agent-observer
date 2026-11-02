/**
 * Response shapes shared by the server and the web UI (design.md §6), and returned by
 * `QueryRepository`. Kept minimal in M0; fields are added as the milestones need them.
 */
import type {
  BlobRef,
  Compaction,
  ContentBlock,
  ContextItem,
  EpochMs,
  HookRun,
  RequestHeader,
  Session,
  SessionLink,
  SessionStatus,
  Step,
  ToolCall,
  Turn,
} from './entities';
import type { AgentKind, SessionId } from './ids';

export interface PageRequest {
  limit: number;
  /** Opaque cursor returned by the previous page. */
  cursor?: string;
}

export interface SessionFilter {
  agent?: AgentKind;
  cwd?: string;
  status?: SessionStatus[];
  /** Only top-level sessions (default true for the session list). */
  rootsOnly?: boolean;
}

/** A row of the session list; never includes blob content. */
export type SessionSummary = Pick<
  Session,
  | 'id'
  | 'agent'
  | 'cwd'
  | 'title'
  | 'firstPrompt'
  | 'model'
  | 'startedAt'
  | 'lastEventAt'
  | 'status'
  | 'rootSessionId'
  | 'depth'
  | 'stats'
  | 'revision'
>;

export interface SearchHit {
  sessionId: SessionId;
  kind: 'block' | 'tool_call';
  /** Block seq or tool call native id. */
  ref: number | string;
  turnSeq?: number;
  snippet: string;
  at: EpochMs | null;
}

export interface SessionNode {
  session: SessionSummary;
  link?: SessionLink;
}

export interface TurnDetail {
  turn: Turn;
  steps: Step[];
  /** Previews only; full content is fetched through the blob endpoint. */
  blocks: ContentBlock[];
  toolCalls: ToolCall[];
  hooks: HookRun[];
  compactions: Compaction[];
}

export interface CurvePoint {
  stepSeq: number;
  turnSeq: number;
  contextTokens: number | null;
  outputTokens: number;
  epoch: number;
  at: EpochMs | null;
  /** Set on the first step after a compaction. */
  compactionSeq?: number;
}

export interface CompactionDetail {
  compaction: Compaction;
  summary?: ContentBlock;
  shadowedItems: ContextItem[];
  keptItems: ContextItem[];
  before: ContextSnapshot;
  after: ContextSnapshot;
}

/** What the model saw when a given step was sent. */
export interface ContextSnapshot {
  sessionId: SessionId;
  stepSeq: number;
  epoch: number;
  requestHeaderHash?: string;
  items: ContextItem[];
  tokensEst: number;
}

export interface HeaderDiff {
  a: RequestHeader;
  b: RequestHeader;
  toolsAdded: string[];
  toolsRemoved: string[];
  systemChanged: boolean;
  paramsChanged: string[];
}

export type ChangeKind =
  | 'session_upsert'
  | 'turn'
  | 'step'
  | 'tool_call'
  | 'compaction'
  | 'rebuild';

/** One entry of the change log; its `seq` is the SSE event id (design.md §5.5). */
export interface Change {
  seq: number;
  sessionId: SessionId;
  revision: number;
  kind: ChangeKind;
  payload: unknown;
  at: EpochMs;
}

export interface BlobResponseMeta {
  ref: BlobRef;
}

export interface ApiError {
  error: { code: string; message: string };
}
