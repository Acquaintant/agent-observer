import type { AgentKind, EpochMs, SessionId } from '@agent-observer/model';

/** Retention settings (design.md §5.6; `retention` in config.json). */
export interface RetentionPolicy {
  /** Prune large content of session trees whose last event is older than this. Default 180. */
  pruneAfterDays: number;
  /** Per-agent override of `pruneAfterDays` (a tree's agent is its root session's). */
  agents?: Partial<Record<AgentKind, { pruneAfterDays?: number }>>;
  /**
   * Prune the oldest session trees first while the database uses more than this many bytes.
   * Default 2 GiB. Trees with a live / idle session or an event in the last day are never
   * pruned for size.
   */
  maxDbBytes: number;
  /**
   * Raw API bodies (design.md §5.6) older than this many days lose their content (the pieces
   * and the response); what was derived from them stays. Absent: bodies are not aged out.
   */
  rawBodiesMaxAgeDays?: number;
  /** Report what would be pruned without changing anything (read-only; sizes are estimates). */
  dryRun?: boolean;
  /** Reference time; defaults to the current time. */
  now?: EpochMs;
}

export const DEFAULT_RETENTION_POLICY: Readonly<RetentionPolicy> = Object.freeze({
  pruneAfterDays: 180,
  maxDbBytes: 2 * 1024 * 1024 * 1024,
});

/** One pruned (or, in a dry run, prunable) session tree. */
export interface PrunedTree {
  rootSessionId: SessionId;
  /** Sessions of the tree (root and subagents). */
  sessions: number;
  /** Latest event of the tree. */
  lastEventAt: EpochMs | null;
  reason: 'age' | 'size';
  /** Estimated bytes the tree holds: referenced blobs and owned raw chunks (stored sizes), plus its share of the search index. Blobs shared with other trees are counted, so this may overestimate. */
  bytes: number;
}

export interface PruneReport {
  dryRun: boolean;
  /** Sessions whose blobs / search docs / raw archive were removed and status set to `pruned`. */
  prunedSessions: SessionId[];
  trees: PrunedTree[];
  blobsRemoved: number;
  rawChunksRemoved: number;
  searchDocsRemoved: number;
  /** Raw API bodies whose content was dropped for age (in a dry run: would be). */
  rawBodiesExpired: number;
  /** Database bytes in use (pages minus free pages) before and after. */
  bytesBefore: number;
  bytesAfter: number;
  /** Database file pages released by incremental_vacuum, in bytes. */
  bytesReleased: number;
}
