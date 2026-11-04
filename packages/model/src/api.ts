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
  | 'adapterVersion'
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

/** `GET /api/sessions/:id/curve` (design.md §6, §7): context tokens per step + compactions. */
export interface ContextCurve {
  points: CurvePoint[];
  /** Every compaction of the session, including one that no step has followed yet. */
  compactions: CurveCompaction[];
  /**
   * Number of context items of the session. 0 with steps present means the context model is
   * unavailable (parsed by an adapter before M2 and the source is gone, design.md §5.4 step 6).
   */
  contextItemCount: number;
}

/** A compaction as drawn on the curve: a drop between `afterStepSeq` and `beforeStepSeq`. */
export type CurveCompaction = Pick<
  Compaction,
  | 'seq'
  | 'trigger'
  | 'at'
  | 'epochBefore'
  | 'epochAfter'
  | 'afterStepSeq'
  | 'beforeStepSeq'
  | 'preTokens'
  | 'postTokens'
>;

export interface CurvePoint {
  stepSeq: number;
  turnSeq: number;
  contextTokens: number | null;
  outputTokens: number;
  epoch: number;
  at: EpochMs | null;
  /** Compactions right before this step (several when they ran back to back), in order. */
  compactionSeqs?: number[];
}

/** `GET /api/compactions/:id` (design.md §7: trigger, shadowed content, summary, before/after). */
export interface CompactionDetail {
  compaction: Compaction;
  summary?: ContentBlock;
  /** Items of the old epoch the compaction dropped and did not carry over. */
  shadowedItems: ContextItem[];
  /** `kept` items of the new epoch: content carried over verbatim. */
  keptItems: ContextItem[];
  /**
   * The context window at the moment of the compaction: every item of `epochBefore` it dropped
   * (including content added after the last request). `stepSeq` is the last request before it
   * (`afterStepSeq`, or -1), `reportedTokens` that request's context tokens.
   */
  before: ContextSnapshot;
  /**
   * The context of the first request after the compaction (`stepSeq` = `beforeStepSeq`, or the
   * seq that request will get when none followed yet; `reportedTokens` null then).
   */
  after: ContextSnapshot;
}

/** `GET /api/sessions/:id/context?step=N`: what the model saw when step N was sent. */
export interface ContextSnapshot {
  sessionId: SessionId;
  stepSeq: number;
  epoch: number;
  requestHeaderHash?: string;
  /** Context items in context order (by seq). */
  items: ContextItem[];
  /** Previews of the items' content blocks (by seq), so the UI can show them without a fetch. */
  blocks: ContentBlock[];
  /** Estimated tokens of the system prompt and tool definitions (from the request header). */
  headerTokensEst: number;
  /** `headerTokensEst` plus the items' estimates. */
  tokensEst: number;
  /** Context tokens the API reported for this request; null when unknown. */
  reportedTokens: number | null;
}

export interface HeaderDiff {
  a: RequestHeader;
  b: RequestHeader;
  toolsAdded: string[];
  toolsRemoved: string[];
  /** Tools present in both whose definition (description, schema) differs. */
  toolsChanged: string[];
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
