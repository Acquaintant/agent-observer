import type { EpochMs, SessionId } from '@agent-observer/model';

/** Retention settings (design.md §5.6; `retention` in config.json). */
export interface RetentionPolicy {
  /** Prune large content of sessions whose last event is older than this. Default 180. */
  pruneAfterDays: number;
  /** Prune oldest sessions first while the database is larger than this. Default 2 GiB. */
  maxDbBytes: number;
  /** Reference time; defaults to the current time. */
  now?: EpochMs;
}

export const DEFAULT_RETENTION_POLICY: Readonly<RetentionPolicy> = Object.freeze({
  pruneAfterDays: 180,
  maxDbBytes: 2 * 1024 * 1024 * 1024,
});

export interface PruneReport {
  /** Sessions whose blobs / search docs were removed and status set to `pruned`. */
  prunedSessions: SessionId[];
  blobsRemoved: number;
  bytesBefore: number;
  bytesAfter: number;
}
