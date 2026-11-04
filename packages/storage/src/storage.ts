import type {
  CompactionDetail,
  CompactionId,
  ContextCurve,
  ContextSnapshot,
  HeaderDiff,
  PageRequest,
  RawRef,
  RequestHeader,
  SearchHit,
  SessionFilter,
  SessionId,
  SessionNode,
  SessionStatus,
  SessionSummary,
  Turn,
  TurnDetail,
  TurnId,
} from '@agent-observer/model';
import type { FileCheckpoint, FileFilter, FileRegistration, IngestBatch, RawChunk } from './batch';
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
  /** Creates or upgrades the schema. Idempotent. Throws `SchemaMismatchError` (see errors). */
  migrate(): Promise<void>;
  close(): Promise<void>;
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
  markFileMissing(fileId: number): Promise<void>;
  /**
   * Sets the liveness status (`live` / `idle` / `ended`) of sessions whose source files did not
   * change, e.g. when the agent process exits. Bumps the revision of every session whose status
   * actually changed and returns those changes.
   */
  setSessionStatus(sessionIds: SessionId[], status: SessionStatus): Promise<ChangeSet>;
  /**
   * `.jsonl` → `.jsonl.zst`, or moved into archived_sessions (design.md §5.4): the new file holds
   * the old one's bytes (decompressed) as a prefix. Moves the checkpoint (offsets, fingerprints,
   * adapter version) to the new file, marks the old one `superseded` (`superseded_by`), moves its
   * session_files rows to the new file and re-points every derived row's `raw_file_id`, so raw
   * lines are read from the surviving copy and the new file's checkpoint governs re-imports.
   */
  markFileSuperseded(oldFileId: number, newFileId: number): Promise<void>;
  /**
   * Archives raw lines; only Claude Code sources call this. Bytes below the file's archived end
   * are dropped (re-imports do not duplicate the archive); a chunk that directly follows a small
   * last chunk is merged into it, up to 512 KiB.
   */
  putRawChunk(chunk: RawChunk): Promise<void>;
  prune(policy: RetentionPolicy): Promise<PruneReport>;
}

/** Read side; used by the HTTP server over a read-only connection. */
export interface QueryRepository {
  listSessions(filter: SessionFilter, page: PageRequest): Promise<SessionSummary[]>;
  searchSessions(text: string, filter: SessionFilter, page: PageRequest): Promise<SearchHit[]>;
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
  /** Raw JSON line from the source file or raw_chunks; `null` when neither has it. */
  getRaw(ref: RawRef): Promise<string | null>;
  /** Change log entries after `changeSeq`, or `'resync'` when they were already trimmed. */
  changesSince(changeSeq: number): Promise<Change[] | Resync>;
  /**
   * Every account value learned so far (`IngestBatch.privateValues`). Only for masking output;
   * never sent to clients.
   */
  privateValues(): Promise<string[]>;
}

/** Factory signature implementations export and the contract tests consume. */
export type StorageFactory = () => Promise<Storage> | Storage;
