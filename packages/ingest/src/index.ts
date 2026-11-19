/**
 * @agent-observer/ingest — ObsEvent → Session / Turn / Step tree, stats, checkpoints and
 * batching; runs in a worker thread as the single writer (architecture.md §3.6). Depends only on
 * the storage *interfaces*.
 */
export type { IngestBatch, IngestRepository } from '@agent-observer/storage';
export { type AssembledRows, Assembler, type AssemblerOptions } from './assembler';
export { Batcher, type BatchLimits, DEFAULT_BATCH_LIMITS } from './batcher';
export {
  BlobCollector,
  blockTokensEst,
  IMAGE_TOKENS_EST,
  imageDims,
  imageTokensEst,
} from './blobs';
export { type CompactResult, ContextModel, contextKind } from './context-model';
export {
  Coordinator,
  type CoordinatorOptions,
  type IngestProgress,
  type IngestRoots,
  type QuarantinedFile,
  type ScanReport,
  summarizeScan,
  WORKER_CRASH_ERROR,
} from './coordinator';
export {
  DEFAULT_ADAPTERS,
  type FileState,
  type FileTaskDeps,
  type FileTaskOutcome,
  type FileTaskResult,
  fileOfCheckpoint,
  flushVanished,
  ingestFile,
  notFinal,
  rebuildFromArchive,
  registrationOf,
  sessionIdForFile,
} from './file-task';
export {
  ingestRawBodies,
  RAW_BODY_GIVEN_UP_BATCH,
  RAW_BODY_PENDING_MS,
  type RawBodiesConfig,
  type RawBodyRestore,
  type RawBodyScan,
  restoreRawBodies,
} from './raw-bodies';
export {
  BACKFILL_SLICE,
  Maintenance,
  type MaintenanceHooks,
  type RetentionSchedule,
} from './retention';
export { statsDelta } from './stats';
export {
  coalesceChanges,
  type HostToWorker,
  type IngestJob,
  type IngestJobResult,
  type IngestWorkerConfig,
  runIngestJob,
  runIngestWorker,
  serveIngest,
  type WorkerToHost,
} from './worker';
