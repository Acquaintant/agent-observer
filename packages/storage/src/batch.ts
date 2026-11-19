import type {
  AgentKind,
  Compaction,
  ContentBlock,
  ContextItem,
  EpochMs,
  FileCodec,
  FileRole,
  HookRun,
  RequestHeader,
  Session,
  SessionId,
  SessionLink,
  SessionStats,
  Step,
  ToolCall,
  Turn,
} from '@agent-observer/model';

// ---------------------------------------------------------------------------
// Files and checkpoints (archive layer: `sources`, `files`)
// ---------------------------------------------------------------------------

export type FileStatus = 'active' | 'idle' | 'missing' | 'superseded' | 'error';

/** Import progress of one source file (one row of `files`). */
export interface FileCheckpoint {
  fileId: number;
  agent: AgentKind;
  rootPath: string;
  /** The file belongs to an import source (`sources.origin = 'import'`), not a configured root. */
  imported: boolean;
  path: string;
  role: FileRole;
  nativeSessionId: string | null;
  codec: FileCodec;
  dev: number | null;
  ino: number | null;
  size: number;
  mtimeMs: EpochMs | null;
  /** Inode change time at the last full read (null when not recorded). */
  ctimeMs: EpochMs | null;
  /** sha256 of the first 4 KiB (decompressed), hex. */
  headHash: string | null;
  /** Position right after the last complete line that was read. */
  committedOffset: number;
  committedLine: number;
  /** Start of the earliest turn that has not ended; parsing resumes here. */
  resumeOffset: number;
  resumeLine: number;
  /** sha256 of the 4 KiB before `committedOffset`, hex. */
  tailFp: string | null;
  adapterVersion: number;
  status: FileStatus;
  supersededBy: number | null;
  missingSince: EpochMs | null;
  lastError: string | null;
  lastIngestAt: EpochMs | null;
}

/** Prefix of the path of a registration whose path was taken by another file (`markFileReplaced`). */
export const REPLACED_PATH_PREFIX: string = 'replaced:';

/**
 * The path to show for a registration: the one it had before another file took it
 * (`replaced:<fileId>:<path>` → `<path>`). The stored form is never shown to a user.
 */
export function originalPath(path: string): string {
  return path.startsWith(REPLACED_PATH_PREFIX) ? path.replace(/^replaced:\d+:/, '') : path;
}

/** Identity of a newly discovered file; `ensureFile` assigns its `fileId`. */
export interface FileRegistration {
  agent: AgentKind;
  rootPath: string;
  path: string;
  role: FileRole;
  codec: FileCodec;
  nativeSessionId?: string;
  /** Register under the agent's import source (`rootPath` must be `importRootPath(agent)`). */
  imported?: boolean;
}

export interface FileFilter {
  agent?: AgentKind;
  status?: FileStatus[];
  nativeSessionId?: string;
  /** Files whose `adapterVersion` is lower than this. */
  adapterVersionBelow?: number;
  /** Only files of import sources (true) or of configured roots (false). */
  imported?: boolean;
}

/** New checkpoint values written in the same transaction as the batch. */
export type FileCheckpointUpdate = Pick<FileCheckpoint, 'fileId'> &
  Partial<
    Pick<
      FileCheckpoint,
      | 'nativeSessionId'
      | 'dev'
      | 'ino'
      | 'size'
      | 'mtimeMs'
      | 'ctimeMs'
      | 'headHash'
      | 'committedOffset'
      | 'committedLine'
      | 'resumeOffset'
      | 'resumeLine'
      | 'tailFp'
      | 'adapterVersion'
      | 'status'
      | 'lastError'
      | 'lastIngestAt'
    >
  >;

/**
 * Compressed slice of raw source lines (`raw_chunks`, ~512 KiB of original text). Only sources
 * with archive policy `raw` (Claude Code) write these (design.md §5.3).
 */
export interface RawChunk {
  fileId: number;
  startOffset: number;
  endOffset: number;
  startLine: number;
  lineCount: number;
  /** Original bytes of [startOffset, endOffset); the implementation compresses them. */
  data: Uint8Array;
}

// ---------------------------------------------------------------------------
// Batch
// ---------------------------------------------------------------------------

/**
 * Session row fields written by ingest; stats are accumulated through `statsDelta`.
 *
 * `statsDelta` holds only the contribution of the rows in *this* batch and is added to the
 * stored stats. It is never cumulative. Because `truncateDerived` / `rebuildSession` recompute
 * aggregates from the remaining rows, re-parsing from `resume_offset` and re-committing yields
 * the same stats as a single-pass ingest.
 */
export type SessionUpsert = Omit<Session, 'stats' | 'revision'> & {
  /** Counter increments contributed by this batch (added to the stored stats). */
  statsDelta?: Partial<
    Omit<SessionStats, 'peakContextTokens' | 'lastContextTokens' | 'contextWindow'>
  >;
  /** Absolute values; the stored peak is max(stored, given). */
  peakContextTokens?: number;
  lastContextTokens?: number;
  contextWindow?: number;
};

/** A blob that rows in this batch reference by hash; written first in the transaction. */
export interface PendingBlob {
  hash: string;
  mediaType: string;
  bytes: Uint8Array;
}

/**
 * One unit of ingest work, committed atomically together with the file checkpoint
 * (design.md §5.4 step 4): blobs → raw chunks → derived rows → session stats → revision →
 * change_log → checkpoint.
 */
export interface IngestBatch {
  file: FileCheckpointUpdate;
  /**
   * When set, `truncateDerived(file.fileId, truncateFrom)` runs first, in the same transaction,
   * so re-parsing from `resume_offset` replaces the tail atomically (readers never see the
   * truncated state).
   */
  truncateFrom?: number;
  blobs: PendingBlob[];
  rawChunks: RawChunk[];
  sessions: SessionUpsert[];
  sessionFiles: { sessionId: SessionId; fileId: number; ord: number }[];
  sessionLinks: SessionLink[];
  requestHeaders: RequestHeader[];
  turns: Turn[];
  steps: Step[];
  contentBlocks: ContentBlock[];
  toolCalls: ToolCall[];
  hookRuns: HookRun[];
  compactions: Compaction[];
  contextItems: ContextItem[];
  /**
   * Account values (e-mails, account / organization ids) learned from private fields in this
   * batch's records (design.md §6). The store keeps their union, never returns them through the
   * API, and the server masks them in every response.
   */
  privateValues?: string[];
}

export function emptyBatch(file: FileCheckpointUpdate): IngestBatch {
  return {
    file,
    blobs: [],
    rawChunks: [],
    sessions: [],
    sessionFiles: [],
    sessionLinks: [],
    requestHeaders: [],
    turns: [],
    steps: [],
    contentBlocks: [],
    toolCalls: [],
    hookRuns: [],
    compactions: [],
    contextItems: [],
  };
}

// ---------------------------------------------------------------------------
// Raw API bodies (design.md §4.4, §5.3; Claude Code)
// ---------------------------------------------------------------------------

/** Checkpoint of one raw-bodies directory: how far its `index.jsonl` was read. */
export interface RawBodyDir {
  dirId: number;
  path: string;
  dev: number | null;
  ino: number | null;
  size: number;
  mtimeMs: EpochMs | null;
  headHash: string | null;
  committedOffset: number;
  committedLine: number;
  /** Index lines that could not be read as an entry (counted, skipped). */
  badLines: number;
  /**
   * The given-up bodies (`*_missing`) are looked at again only when the directory changed:
   * its mtime (whole microseconds) when all of them were last looked at…
   */
  givenUpDirMtime: number | null;
  /** …and, while such a look is under way (a batch per scan), the mtime it started from… */
  sweepDirMtime: number | null;
  /** …and how far it got (`RawBodyPending.rowId`). */
  sweepAfter: number;
}

export type RawBodyStatus =
  | 'ok'
  | 'pending'
  | 'request_missing'
  | 'response_missing'
  | 'expired'
  | 'pruned';

/** One captured API call, as ingest writes it (an upsert by directory + request id). */
export interface RawBodyRow {
  requestId: string;
  /** The session of the index line (`claude:<uuid>`); it may not be ingested yet. */
  sessionId: SessionId;
  messageId?: string;
  messageUuid?: string;
  querySource: string;
  model?: string;
  /** The index line's timestamp; when it has none, the time the line was first seen. */
  at: EpochMs;
  /** `at` is the first-seen time (no timestamp in the line): a row that exists keeps its own. */
  atMissing?: boolean;
  /**
   * The time the call counts from, for the retention and for waiting on its files: `at`, or
   * the time the line was first seen when `at` is later than that (a clock that is ahead). A
   * row that exists keeps the earlier of its own and this one.
   */
  ageAt: EpochMs;
  indexLine: number;
  requestFile?: string;
  responseFile?: string;
  /**
   * `pending`: a file the index names is not there yet (looked for again until the call is
   * ten minutes old); `request_missing` / `response_missing`: it did not come in that time, or
   * the directory was cleaned (taken up again if the file appears later);
   * `expired`: older than the retention, its content is not kept; `pruned`: its session was
   * pruned. Rows that are `expired` or `pruned` stay so: a later commit does not change them.
   */
  status: RawBodyStatus;
  /** How often its files were looked at. */
  attempts: number;
  /**
   * What the two files looked like at that look (`<size>:<mtime>|<size>:<mtime>`, `-` for one
   * that was not there): a body without its content is looked at again when this changes.
   */
  filesSig?: string;
  thread?: { type: string; previousMessageId?: string };
  /** JSON of the request without system / tools / messages / metadata.user_id. */
  params?: string;
  /** JSON of index fields this version does not know. */
  extra?: string;
  /**
   * JSON of the `cache_control` markers taken out of the pieces (`[{ part, path, value }]`):
   * they move with every request, and inside the pieces they would keep equal pieces apart.
   */
  cacheMarks?: string;
  /**
   * JSON of the request's layout (`RawRequestLayout`): its top-level keys in order and which
   * of them are the pieces, so that it is put back as it was sent.
   */
  layout?: string;
  requestBytes?: number;
  responseBytes?: number;
  /**
   * Bytes of the response's content blocks: what a later `continue` request of the thread
   * has in its context for this call (not the envelope, not the usage).
   */
  responseContentBytes?: number;
  /** The request's pieces in order; each `hash` is a blob of the same batch or of the store. */
  parts?: {
    kind: 'system' | 'tool' | 'message';
    role?: string;
    name?: string;
    hash: string;
    bytes: number;
  }[];
  responseHash?: string;
  /** The compaction prompt (a `compact` call): kept when the body itself expires. */
  promptHash?: string;
  promptBytes?: number;
}

/** Bodies and the directory checkpoint, committed in one transaction. */
export interface RawBodyBatch {
  dirId: number;
  checkpoint?: Partial<Omit<RawBodyDir, 'dirId' | 'path' | 'badLines'>>;
  /** Index lines skipped in this batch (added to the directory's count). */
  badLines?: number;
  bodies: RawBodyRow[];
  /** Only those a written row references are stored: a commit leaves no blob without a row. */
  blobs: PendingBlob[];
  /**
   * `rebuild --raw-bodies`: these rows may replace `expired` ones (their files are still
   * there and they are within the age limit again). `pruned` rows are never replaced.
   */
  restore?: boolean;
  /** Account values found in the bodies (`metadata.user_id`); design.md §6. */
  privateValues?: string[];
}

/**
 * A body without its content: waiting for a file (`pending`), given up (`*_missing`), or (for
 * `rebuild --raw-bodies`) `expired`. `rowId` orders them and is the cursor of a paged listing.
 */
export type RawBodyPending = { rowId: number } & Pick<
  RawBodyRow,
  | 'status'
  | 'ageAt'
  | 'filesSig'
  | 'requestId'
  | 'sessionId'
  | 'messageId'
  | 'messageUuid'
  | 'querySource'
  | 'model'
  | 'at'
  | 'indexLine'
  | 'requestFile'
  | 'responseFile'
  | 'attempts'
>;

/** Counts for `doctor` and the setup page. */
export interface RawBodyStats {
  indexLines: number;
  badLines: number;
  linked: number;
  unlinked: number;
  expired: number;
  /** Dropped with the content of their (pruned) session. */
  pruned: number;
  missing: number;
  pending: number;
  firstAt: EpochMs | null;
  lastAt: EpochMs | null;
  /** The last expiry that dropped something (`expireRawBodies`, `prune`). */
  lastExpiry: { at: EpochMs; bodies: number } | null;
  /** Stored (compressed) bytes of the blobs the bodies reference, shared ones counted once. */
  storedBytes: number;
  /** Request / response file names the index rows name (to tell which files are unindexed). */
  fileNames: string[];
}

/** What an expiry of raw bodies did (or, as a dry run, would do). */
export interface RawBodyExpiry {
  /** Calls whose content was dropped. */
  expired: number;
  /** Blobs no longer referenced by anything, removed with it. */
  blobsRemoved: number;
}

/**
 * `lastError` of an imported file whose path came to hold other content than what was imported
 * (design.md §5.4 step 8): the file reads as missing and is left alone while its stat stays the
 * same.
 */
export const IMPORT_CHANGED_ERROR = 'the path no longer holds the file that was imported';
