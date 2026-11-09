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
  /**
   * `compaction_prompt`: the prompt of a compaction call, known only from a captured raw request
   * (design.md §4.4); the one part of the raw bodies that is searchable.
   */
  kind: 'block' | 'tool_call' | 'compaction_prompt';
  /** Block seq, tool call native id, or compaction seq. */
  ref: number | string;
  turnSeq?: number;
  /** Step the hit belongs to (assistant output, tool call); absent for prompts. */
  stepSeq?: number;
  /** Masked text around the first match (design.md §6). */
  snippet: string;
  at: EpochMs | null;
  /** Keyset position of this hit; pass the last one as `cursor` for the next page. */
  cursor: string;
}

/** Narrows a full-text search (design.md §6 `GET /api/search`). */
export interface SearchFilter extends SessionFilter {
  /** Only hits in this session or the session tree it is the root of. */
  sessionId?: SessionId;
  kind?: SearchHit['kind'];
  /** Hit time bounds (inclusive, epoch ms). */
  from?: EpochMs;
  to?: EpochMs;
  /**
   * Account values to mask (design.md §6): a doc matches only when the terms are found in its
   * text with these values masked, i.e. in what the API would show.
   */
  privateValues?: readonly string[];
}

/**
 * Search cursor: `<at>|<sessionId>#b<seq>` (content block) or `#c<seq>` (tool call). Hits are
 * ordered by time, then session, kind and seq, all descending.
 */
/** One letter per hit kind, in cursors and in the hit order (descending). */
export const SEARCH_KIND_CODE: Record<SearchHit['kind'], 'b' | 'c' | 'p'> = {
  block: 'b',
  tool_call: 'c',
  compaction_prompt: 'p',
};

export function searchCursor(
  at: EpochMs | null,
  sessionId: SessionId,
  kind: SearchHit['kind'],
  seq: number,
): string {
  return `${at ?? 0}|${sessionId}#${SEARCH_KIND_CODE[kind]}${seq}`;
}

export function parseSearchCursor(
  cursor: string,
): { at: number; sessionId: SessionId; kind: SearchHit['kind']; seq: number } | null {
  const m = /^(\d{1,15})\|(.+)#([bcp])(\d{1,15})$/.exec(cursor);
  if (!m) return null;
  return {
    at: Number(m[1]),
    sessionId: m[2] as SessionId,
    kind: m[3] === 'b' ? 'block' : m[3] === 'c' ? 'tool_call' : 'compaction_prompt',
    seq: Number(m[4]),
  };
}

/** `GET /api/search` response. */
/**
 * A page of search hits. `continueCursor` is set on a short page when the store stopped after
 * checking its candidate budget (design.md §6): pass it as `page.cursor` to go on; no more
 * hits are known only when it is absent.
 */
export type SearchHits = SearchHit[] & { continueCursor?: string };

export interface SearchResponse {
  hits: SearchHit[];
  /** The sessions the hits belong to (for titles and agent tags). */
  sessions: SessionSummary[];
  nextCursor: string | null;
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
  /**
   * The compaction call as Claude Code's raw bodies captured it: `prompt` is the compaction
   * prompt, `response` the summary as the model returned it (the model's text; `summary`
   * above is Claude Code's wrapped version of it). Absent when it was not captured (and
   * always for Codex, which exposes no bodies). A compaction can make more than one call:
   * this is the one that produced the summary.
   */
  rawBody?: RawBody;
  /** Every captured call of this compaction, in time order (`rawBody` is one of them). */
  rawCalls?: RawBody[];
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

/**
 * `GET /api/stream` (SSE, design.md §5.5) `change` event: the change_log entries up to `seq`
 * (the event id), folded per session. Small on purpose: clients re-fetch what they show.
 */
export interface StreamChange {
  seq: number;
  sessions: StreamSessionChange[];
}

export interface StreamSessionChange {
  id: SessionId;
  revision: number;
  kinds: ChangeKind[];
  /** Turns whose rows changed (seq), when known. */
  turns?: number[];
}

/** `resync` event: the client's position is gone (trimmed log, new database); reload all. */
export interface StreamResync {
  seq: number;
}

/**
 * `GET /api/cleanup` (design.md §5.6, §7): Claude Code deletes transcripts that were not
 * modified for `cleanupPeriodDays` (read from Claude's settings.json, never written).
 */
export interface CleanupReminder {
  cleanupPeriodDays: number;
  /** Where the period came from: Claude's settings.json, or Claude Code's default (30). */
  source: 'settings' | 'default';
  /** Sessions within this many days of deletion are listed in `expiring`. */
  warnDays: number;
  /** Sessions whose source transcript Claude Code deletes within `warnDays`, soonest first. */
  expiring: { sessionId: SessionId; deletesAt: EpochMs }[];
  /** Earliest deletion time over all live transcripts; null without Claude transcripts. */
  oldestDeletesAt: EpochMs | null;
  /** Claude sessions whose source transcript is already gone (kept from the archive). */
  sourceMissing: number;
  /**
   * What the retention policy would prune now (a dry run), so the UI can say so while automatic
   * pruning is off (design.md §5.6). Absent when the server does not compute it.
   */
  retention?: { autoPrune: boolean; sessions: number; bytes: number };
}

/**
 * How `serve` ingests (design.md §5.4 step 8): `live` watches the roots and holds the writer
 * lock; `manual` watches nothing and takes the lock only while a requested scan or import runs.
 */
export type IngestMode = 'live' | 'manual';

/** What the pipeline did with one file. */
export type IngestOutcome = 'unchanged' | 'ingested' | 'rebuilt' | 'missing' | 'skipped' | 'error';

/** What one scan did, in numbers (`ingest --once`, `POST /api/ingest/scan`). */
export interface ScanSummary {
  files: number;
  outcomes: Partial<Record<IngestOutcome, number>>;
  sessions: number;
  /** `<path>: <message>` of every file whose ingest failed. */
  errors: string[];
}

/** One file of an explicit import (design.md §5.4 step 8). Never carries file content. */
export interface ImportFileResult {
  path: string;
  /**
   * `imported`: rows were written; `unchanged`: already imported, nothing new; `duplicate`: a
   * copy of a session that another file (`detail`: its path) already represents; `skipped`: not
   * a session file (`detail` says why); `error`: the pipeline failed on it (`detail`).
   */
  status: 'imported' | 'unchanged' | 'duplicate' | 'skipped' | 'error';
  agent?: AgentKind;
  sessionId?: SessionId;
  detail?: string;
}

export interface ImportReport {
  /** `.jsonl` / `.jsonl.zst` files found under the given paths. */
  found: number;
  imported: number;
  unchanged: number;
  duplicates: number;
  skipped: number;
  errors: number;
  /** Distinct sessions the imported and unchanged files belong to. */
  sessions: number;
  /**
   * One entry per file. The copy kept in the job state (`/api/status`, the `progress` event) is
   * cut down to the first `IMPORT_JOB_FILES` entries that need a word (skipped, duplicate,
   * error); `omitted` then counts the entries left out. The full report is what the CLI prints
   * (`POST /api/ingest/import/report`).
   */
  files: ImportFileResult[];
  omitted?: number;
}

/** Entries of an import report kept in the job state. */
export const IMPORT_JOB_FILES = 50;

/**
 * The scan or import a server last ran, or is running (`/api/status`, the SSE `progress` event,
 * and the 202 answer of `POST /api/ingest/scan | import`). One at a time.
 */
export interface IngestJobState {
  id: number;
  kind: 'scan' | 'import';
  state: 'running' | 'done' | 'error';
  startedAt: EpochMs;
  finishedAt?: EpochMs;
  scan?: ScanSummary;
  import?: ImportReport;
  error?: string;
}

/** Answer of `POST /api/ingest/scan` and `POST /api/ingest/import`. */
export interface IngestJobResponse {
  /** False when the request joined a scan that was already running. */
  started: boolean;
  job: IngestJobState;
}

// ---------------------------------------------------------------------------
// Raw request / response bodies (design.md §4.4; Claude Code only)
// ---------------------------------------------------------------------------

/**
 * Why a step (or compaction) has no body to show: `not_captured` (nothing arrived for it: the
 * capture was off, or the call is not one Claude Code logs), `expired` (older than
 * `retention.rawBodies.maxAgeDays`), `file_removed` (the index named files that were gone
 * before they were read), `pending` (the index names files that are not written yet: they are
 * waited for), `pruned` (the session was pruned: its bodies went with its content).
 */
export type RawBodyAbsence = 'not_captured' | 'pending' | 'expired' | 'file_removed' | 'pruned';

/** One piece of a captured request, stored once per distinct content. */
export interface RawBodyPart {
  kind: 'system' | 'tool' | 'message';
  /** Message role. */
  role?: string;
  /** Tool name. */
  name?: string;
  /** UTF-8 bytes of the piece's JSON. */
  bytes: number;
  /** Its JSON, through `/api/blobs/<ref>`. */
  blob: BlobRef;
}

/** A captured API call of Claude Code, linked to a step or to a compaction. */
export interface RawBody {
  requestId: string;
  messageId?: string;
  /** Claude Code's `query_source` of the call (`sdk`, `repl_main_thread`, `compact`, …). */
  querySource: string;
  model?: string;
  at: EpochMs;
  /** `thread` of the request: `create` sends the whole context, `continue` only what is new. */
  thread?: { type: string; previousMessageId?: string };
  /** Set when the call is known but (part of) its content is gone, with the reason. */
  absent?: RawBodyAbsence;
  /** A compaction call: true for the one that produced the compaction's summary. */
  summaryCall?: boolean;
  /** Size of the request file, and its pieces in order (system, tools, messages). */
  request?: {
    bytes: number;
    /** Everything but system / tools / messages (model, max_tokens, betas, thinking, …). */
    params: unknown;
    parts: RawBodyPart[];
  };
  response?: { bytes: number; blob: BlobRef };
  /**
   * What the model was sent for this call, counted from the bodies themselves: this request's
   * messages, plus (a `continue` request) those of the requests before it in the thread and the
   * responses between them. `complete` is false when a link of that chain was not captured.
   * Of an earlier response only its content blocks count (what goes back as the assistant
   * message; not the envelope or the usage); `priorResponseBytes` is that share of
   * `messageBytes`, and it is an approximation: the thread's copy of those messages is the
   * API's, not a file, and thinking is blanked in the captured responses.
   */
  exact?: {
    messages: number;
    messageBytes: number;
    priorResponseBytes: number;
    systemBytes: number;
    tools: number;
    toolBytes: number;
    complete: boolean;
  };
  /**
   * The compaction prompt: the text of the last user message of a `compact` request (the
   * instruction). The rest of that request is in `request`.
   */
  prompt?: { bytes: number; blob: BlobRef; preview: string };
}

/** `GET /api/sessions/:id/steps/:seq/raw-body` and `GET /api/compactions/:id/raw-body`. */
export interface RawBodyResponse {
  body: RawBody | null;
  /** Set when `body` is null, or when the body is known but its content is gone. */
  absent?: RawBodyAbsence;
}

/** `GET /api/raw-bodies/status`: the setup page (design.md §7). */
export interface RawBodiesStatus {
  /** The directory Claude Code is to write to (config `sources.claude-code.rawBodiesDir`). */
  dir: string | null;
  exists: boolean;
  /** What the directory holds now. agent-observer never deletes anything in it. */
  files: number;
  bytes: number;
  /** Body files no index line names. */
  unindexed: number;
  /** The environment variable to set, as a shell line and as a user-settings entry. */
  envLine: string;
  settingsLine: string;
  /** Days the content of a body is kept (`retention.rawBodies.maxAgeDays`); 0: kept forever. */
  maxAgeDays: number;
  /**
   * The last time content past that age was dropped (it happens by itself, at the end of every
   * scan), and of how many calls; null when nothing was dropped yet.
   */
  lastExpiry: { at: EpochMs; bodies: number } | null;
  /**
   * False while nothing was ever captured (no index line read, no body stored): the session
   * pages then show nothing about raw bodies.
   */
  everCaptured: boolean;
  /** Index lines read so far, and how many of them could not be parsed. */
  indexLines: number;
  badLines: number;
  bodies: {
    linked: number;
    unlinked: number;
    expired: number;
    /** Dropped with their session's content (the session was pruned). */
    pruned: number;
    missing: number;
    pending: number;
  };
  /** Time of the oldest and of the newest body, or null when none arrived. */
  firstAt: EpochMs | null;
  lastAt: EpochMs | null;
  /** Bytes the bodies take in the store (compressed, shared pieces counted once). */
  storedBytes: number;
}

export interface BlobResponseMeta {
  ref: BlobRef;
}

export interface ApiError {
  error: { code: string; message: string };
}
