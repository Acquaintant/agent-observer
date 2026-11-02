/**
 * @agent-observer/ingest — ObsEvent → Session / Turn / Step tree, stats, checkpoints and
 * batching; runs in a worker thread as the single writer (architecture.md §3.6). Depends only on
 * the storage *interfaces*.
 *
 * M0: package skeleton only; implemented in M1.
 */
export type { IngestBatch, IngestRepository } from '@agent-observer/storage';
