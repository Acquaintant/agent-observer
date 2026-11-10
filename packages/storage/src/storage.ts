import type {
  AgentKind,
  CompactionDetail,
  CompactionId,
  ContextCurve,
  ContextSnapshot,
  EpochMs,
  HeaderDiff,
  PageRequest,
  RawBodyResponse,
  RawRef,
  RequestHeader,
  SearchFilter,
  SearchHits,
  SessionFilter,
  SessionId,
  SessionNode,
  SessionStatus,
  SessionSummary,
  Turn,
  TurnDetail,
  TurnId,
} from '@agent-observer/model';
import type {
  FileCheckpoint,
  FileFilter,
  FileRegistration,
  IngestBatch,
  RawBodyBatch,
  RawBodyDir,
  RawBodyExpiry,
  RawBodyPending,
  RawBodyStats,
  RawBodyStatus,
  RawChunk,
} from './batch';
import type { BlobStore } from './blob-store';
import type { Change, ChangeSet, Resync } from './changes';
import type { PruneReport, RetentionPolicy } from './retention';

/**
 * Storage abstraction (design.md §5.1). Business code (ingest, server) depends only on these
 * interfaces; no SQL dialect leaks through them. Implementations: storage-sqlite (v1),
 * storage-postgres (later). Both must pass `runStorageContract`.
 */
export interface Storage {
  readonly ingest: IngestRepository;
  readonly query: QueryRepository;
  readonly blobs: BlobStore;
  /**
   * Creates or upgrades the schema. Idempotent. Throws `SchemaMismatchError` (see errors).
   * An older derived layer is reset automatically when `derivedResetLoss()` is empty; otherwise
   * `DerivedResetBlockedError`, unless `resetDerived: 'force'` (design.md §5.4 step 6).
   */
  migrate(options?: MigrateOptions): Promise<void>;
  close(): Promise<void>;
}

export interface MigrateOptions {
  /** `auto` (default): reset an older derived layer only when no session would be lost. */
  resetDerived?: 'auto' | 'force';
}

/** Write side; used only by the single ingest writer. */
export interface IngestRepository {
  getFileCheckpoint(path: string): Promise<FileCheckpoint | null>;
  listFiles(filter?: FileFilter): Promise<FileCheckpoint[]>;
  /**
   * Returns the checkpoint for `file.path`, creating the file row (and its source row) when it
   * does not exist yet. Needed so parsers can stamp RawRefs with a `fileId` before the first
   * batch is committed.
   */
  ensureFile(file: FileRegistration): Promise<FileCheckpoint>;
  /** Commits a batch and its checkpoint in one transaction; returns what changed (for SSE). */
  commitBatch(batch: IngestBatch): Promise<ChangeSet>;
  /**
   * Deletes derived data that came from `fileId` at or after `fromOffset` (called before
   * re-parsing from `resume_offset`).
   *
   * Must also recompute the aggregates of every affected session (and turn) — counters, token
   * sums, peak/last context tokens — from the rows that remain, in the same transaction.
   * Otherwise re-committing the re-parsed tail would add its `statsDelta` a second time.
   */
  truncateDerived(fileId: number, fromOffset: number): Promise<void>;
  /**
   * Drops the session's derived data and resets its files so they are re-imported. Session
   * aggregates are reset to zero (they are rebuilt by the following batches). Throws
   * `SourceMissingError` (and changes nothing) while any of the session's files is `missing`,
   * unless `fromArchive` is set: the caller then re-imports the missing files from
   * `readRawArchive` (they keep the `missing` status).
   * The raw archive is kept, except for `discardRawOf` (a rewritten file), whose raw_chunks are
   * deleted in the same transaction.
   */
  rebuildSession(
    sessionId: SessionId,
    opts?: { discardRawOf?: number; fromArchive?: boolean },
  ): Promise<void>;
  /**
   * The archived raw bytes of `fileId` from offset 0 to the end of its raw archive, or null when
   * the archive is empty, has a gap, or ends before `committed_offset` (design.md §5.4 step 6).
   */
  readRawArchive(fileId: number): Promise<Uint8Array | null>;
  /**
   * Drops the whole derived layer and resets every (non-superseded) file checkpoint for a full
   * re-import; the archive layer and learned account values are kept (design.md §5.4 step 6).
   * `migrate()` calls it when the stored derived schema version is older than the build's.
   */
  resetDerived(): Promise<void>;
  /**
   * Sessions a `resetDerived()` would lose: those with a non-superseded file whose source is gone
   * (status `missing`, or the path no longer exists) and that has no complete raw archive.
   * Read-only; works on a reader connection.
   */
  derivedResetLoss(): Promise<SessionId[]>;
  markFileMissing(fileId: number): Promise<void>;
  /**
   * The path of an imported file now holds another session's file (design.md §5.4 step 8).
   * Like `markFileMissing` (the sessions read `source_missing`; rows and raw archive are kept),
   * and the registration gives up its path: it becomes `replaced:<fileId>:<path>`
   * (`REPLACED_PATH_PREFIX`; not a file-system path, never opened), so the path can be
   * registered again for the new content.
   */
  markFileReplaced(fileId: number): Promise<void>;
  /**
   * Sets the liveness status (`live` / `idle` / `ended`) of sessions whose source files did not
   * change, e.g. when the agent process exits. Bumps the revision of every session whose status
   * actually changed and returns those changes. `pruned` sessions are left as they are: only new
   * writes (a resume) or a rebuild leave that state (design.md §5.6). `source_missing` may also
   * be set (e.g. on sessions a `--reset-derived` lost), even on placeholder rows.
   */
  setSessionStatus(sessionIds: SessionId[], status: SessionStatus): Promise<ChangeSet>;
  /**
   * `.jsonl` → `.jsonl.zst`, or moved into archived_sessions (design.md §5.4): the new file holds
   * the old one's bytes (decompressed) as a prefix. Moves the checkpoint (offsets, fingerprints,
   * adapter version) to the new file, marks the old one `superseded` (`superseded_by`), moves its
   * session_files rows to the new file and re-points every derived row's `raw_file_id`, so raw
   * lines are read from the surviving copy and the new file's checkpoint governs re-imports.
   * The old file's raw archive (Claude sources) moves to the new file with the checkpoint.
   */
  markFileSuperseded(oldFileId: number, newFileId: number): Promise<void>;
  /**
   * One-off repair of stores written before "the last flush was not final" was recorded
   * (design.md §5.4 step 3): the checkpoints of the files of these agents that stopped inside
   * a turn (`resume_offset < committed_offset`) lose their recorded mtime, so the next scan
   * flushes each as final once (a session that had ended without another byte gets the step
   * its parser was holding back). Compressed files too: a `.zst` may have taken over the
   * checkpoint of a `.jsonl` that was read while live. Files whose sessions are all `pruned`
   * are left out: only new bytes or a rebuild take a session out of that state. Whether a
   * reopened file's earlier parse had already flushed as final is not known: the scan
   * compares what a single pass gives with what the store has, and writes only when rows are
   * missing. Done once per store (it leaves a mark in `app_state`); returns how many
   * checkpoints were reopened, 0 on every later call.
   */
  reopenUnfinalized(agents: readonly AgentKind[]): Promise<number>;
  /**
   * A session's status and how many rows of each kind it has (null when there is no such
   * session). Ingest asks before a final flush that brings no new bytes: a pruned session is
   * left alone, and a file whose rows are already complete is not written again.
   */
  sessionRowCounts(sessionId: SessionId): Promise<SessionRowCounts | null>;
  /**
   * Archives raw lines; only Claude Code sources call this. Bytes below the file's archived end
   * are dropped (re-imports do not duplicate the archive); a chunk that directly follows a small
   * last chunk is merged into it, up to 512 KiB.
   */
  putRawChunk(chunk: RawChunk): Promise<void>;
  /**
   * Retention (design.md §5.6): for session trees older than the policy (or the oldest ones while
   * the database is over `maxDbBytes`) drops blob references, search docs and the raw archive
   * of their files, sets the sessions `pruned` (structure and stats stay), sweeps unreferenced
   * blobs and releases free pages (incremental_vacuum). Source files are never touched.
   * `policy.dryRun` only reads (it works on a read-only connection).
   */
  prune(policy: RetentionPolicy): Promise<PruneReport>;
  /** The checkpoint of a raw-bodies directory, created at the first call (design.md §4.4). */
  ensureRawBodyDir(path: string): Promise<RawBodyDir>;
  /**
   * Upserts captured API calls (by directory + request id) with their blobs and the directory
   * checkpoint in one transaction, then links what can be linked: a body to the step whose
   * `nativeRequestId` is its message id (in the session or one of its subagents), a `compact`
   * body to the compaction it precedes. Bodies are archive-layer rows: a derived reset keeps
   * them and only clears the links, which `commitBatch` restores as the steps come back.
   * Rows whose content was dropped (`expired`, `pruned`) are left as they are, and so is the
   * blob store: only blobs a written row references are stored. Returns how many of the
   * batch's bodies are linked.
   */
  commitRawBodies(batch: RawBodyBatch): Promise<{ linked: number }>;
  /**
   * Bodies of a directory without their content, by row id: `pending` (the default: those
   * waiting for a file), `missing` (given up) or `restorable` (given up or expired: what
   * `rebuild --raw-bodies` looks at). `afterRowId` / `limit` page through them.
   */
  listPendingRawBodies(
    dirId: number,
    opts?: { which?: 'pending' | 'missing' | 'restorable'; afterRowId?: number; limit?: number },
  ): Promise<RawBodyPending[]>;
  /**
   * The status of the bodies with these request ids (those that exist): ingest does not read
   * the files of a body whose content was dropped for good.
   */
  rawBodyStatuses(
    dirId: number,
    requestIds: readonly string[],
  ): Promise<Map<string, RawBodyStatus>>;
  /**
   * Drops the content of raw bodies older than `maxAgeDays` (their pieces and response, and
   * the blobs nothing else references); the rows, their counts and the compaction prompts
   * stay. Nothing else is touched: no session data, no file. It does not depend on
   * `retention.auto`: ingest calls it at the end of every scan (design.md §5.6).
   */
  expireRawBodies(opts: {
    maxAgeDays: number;
    now?: EpochMs;
    dryRun?: boolean;
  }): Promise<RawBodyExpiry>;
  /**
   * Indexes up to `maxRows` rows written before the search index was maintained (a database
   * upgraded from schema 6; design.md §5.3). Idempotent; `done` once nothing is left.
   */
  backfillSearchIndex(maxRows: number): Promise<{ indexed: number; done: boolean }>;
  /**
   * Account values the server knows besides the store's (design.md §6): held in memory only,
   * never written. Docs are masked with them from now on; `backfillSearchIndex` remasks docs
   * written before (design.md §5.3).
   */
  setExtraPrivateValues(values: readonly string[]): void;
}

/** Read side; used by the HTTP server over a read-only connection. */
export interface QueryRepository {
  listSessions(filter: SessionFilter, page: PageRequest): Promise<SessionSummary[]>;
  /**
   * Full-text search over prompts, assistant text, summaries and tool calls (design.md §6),
   * newest first; `page.cursor` is a hit's `cursor` (or a page's `continueCursor`).
   * InvalidArgumentError for a bad cursor.
   */
  searchSessions(text: string, filter: SearchFilter, page: PageRequest): Promise<SearchHits>;
  /** The root session and all of its subagents. */
  getSessionTree(rootSessionId: SessionId): Promise<SessionNode[]>;
  getTurns(sessionId: SessionId): Promise<Turn[]>;
  /** Steps, content block previews, tool calls and hooks of one turn. */
  getTurnDetail(turnId: TurnId): Promise<TurnDetail>;
  /** Context tokens per step plus every compaction (drawn as drops). */
  getContextCurve(sessionId: SessionId): Promise<ContextCurve>;
  /** Trigger, summary, shadowed / kept items and the context before and after. */
  getCompaction(compactionId: CompactionId): Promise<CompactionDetail>;
  /**
   * What the model saw when step `stepSeq` was sent: request header estimate plus the items of
   * the step's epoch added at or before it and not yet dropped. NotFoundError for unknown steps.
   */
  getContextAt(sessionId: SessionId, stepSeq: number): Promise<ContextSnapshot>;
  getRequestHeader(hash: string): Promise<RequestHeader>;
  diffRequestHeaders(a: string, b: string): Promise<HeaderDiff>;
  /**
   * One ingested raw JSON line, from raw_chunks or the source file; `null` when the range is
   * not a known record or neither has it (source deleted). Throws `SourceChangedError` when
   * the record is known and the source file is there but changed since it was imported.
   */
  getRaw(ref: RawRef): Promise<string | null>;
  /**
   * The captured API call linked to a step or to a compaction (design.md §4.4), with the size
   * of each piece and, when the thread can be followed, what exactly the model was sent.
   * `body: null` with `absent: 'not_captured'` when nothing is linked.
   */
  getRawBody(target: RawBodyTarget): Promise<RawBodyResponse>;
  /**
   * The request put back together (params, system, tools, messages) or the response, as
   * parsed JSON; null when there is no body or its content is gone.
   */
  getRawBodyJson(target: RawBodyTarget, which: 'request' | 'response'): Promise<unknown | null>;
  getRawBodyStats(): Promise<RawBodyStats>;
  /** Change log entries after `changeSeq`, or `'resync'` when they were already trimmed. */
  changesSince(changeSeq: number): Promise<Change[] | Resync>;
  /** Highest change_log seq (0 when empty); the SSE stream starts here (design.md §5.5). */
  lastChangeSeq(): Promise<number>;
  /**
   * Every account value learned so far (`IngestBatch.privateValues`). Only for masking output;
   * never sent to clients.
   */
  privateValues(): Promise<string[]>;
}

/**
 * What a raw body hangs on: a step, or a compaction, of a session. A compaction can have
 * several calls: the one that produced its summary, unless `requestId` names another.
 */
export type RawBodyTarget =
  | { sessionId: SessionId; stepSeq: number }
  | { sessionId: SessionId; compactionSeq: number; requestId?: string };

/** Factory signature implementations export and the contract tests consume. */
export type StorageFactory = () => Promise<Storage> | Storage;

/** `IngestRepository.sessionRowCounts`. */
export interface SessionRowCounts {
  status: SessionStatus;
  turns: number;
  steps: number;
  contentBlocks: number;
  toolCalls: number;
  compactions: number;
}
