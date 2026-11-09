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
