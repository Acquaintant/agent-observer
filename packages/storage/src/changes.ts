import type { Change, SessionId, SessionSummary } from '@agent-observer/model';

export type { Change, ChangeKind } from '@agent-observer/model';

/** Per-session result of one committed batch. */
export interface SessionChange {
  sessionId: SessionId;
  /** Revision after the commit. */
  revision: number;
  /** Updated list row (stats included), for the session-list SSE channel. */
  summary: SessionSummary;
}

/**
 * What one `commitBatch` changed; sent from the ingest worker to the main thread and pushed
 * over SSE (design.md §5.5).
 */
export interface ChangeSet {
  sessions: SessionChange[];
  /** change_log entries written by the batch, in order. Empty when nothing changed. */
  changes: Change[];
  /** Highest change_log seq after the commit (the SSE event id). */
  lastChangeSeq: number;
}

/** Returned by `changesSince` when the requested seq has already been trimmed. */
export const RESYNC = 'resync' as const;
export type Resync = typeof RESYNC;
