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
  | 'parent'
  | 'agentType'
  | 'agentName'
  | 'gitBranch'
  | 'cliVersion'
  | 'stats'
  | 'revision'
>;

/** `GET /api/sessions` response. */
export interface SessionListResponse {
  sessions: SessionSummary[];
  /** Pass as `cursor` to get the next page; `null` on the last page. */
  nextCursor: string | null;
  /** With `q`: the matches; `sessions` then holds the sessions they belong to. */
  hits?: SearchHit[];
}

/**
 * Keyset cursor for the session list (ordered by last event, newest first, then id). Opaque to
 * clients; storage implementations decode it with `parseSessionCursor`.
 */
export function sessionCursor(s: Pick<SessionSummary, 'lastEventAt' | 'id'>): string {
  return `${s.lastEventAt ?? 0}|${s.id}`;
}

export function parseSessionCursor(cursor: string): { lastEventAt: number; id: string } | null {
  const bar = cursor.indexOf('|');
  if (bar < 0) return null;
  const lastEventAt = Number(cursor.slice(0, bar));
  if (!Number.isSafeInteger(lastEventAt)) return null;
  return { lastEventAt, id: cursor.slice(bar + 1) };
}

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
