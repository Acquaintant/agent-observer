/**
 * @agent-observer/server — Hono HTTP API on 127.0.0.1; chooses the storage implementation and
 * hosts the ingest worker (architecture.md §3.7). Also exposes the one-shot commands the CLI
 * runs (`ingest --once`, `rebuild`, `doctor`).
 */
export { type AppDeps, createApp, MUTATION_HEADER } from './app';
export {
  CLAUDE_CLEANUP_DEFAULT_DAYS,
  CLEANUP_WARN_DAYS,
  claudeSettingsPath,
  cleanupReminder,
  cleanupSettingsPaths,
  managedSettingsPath,
  readCleanupPeriod,
} from './cleanup';
export {
  ConfigError,
  type ConfigFile,
  type ConfigFlags,
  DEFAULT_PORT,
  defaultConfigPath,
  LISTEN_HOST,
  loadConfig,
  parseConfig,
  type ResolvedConfig,
  type RetentionConfig,
  resolveConfig,
  type SourceConfig,
} from './config';
export { type DoctorCheck, runDoctor } from './doctor';
export { IngestBusyError, IngestControl, type IngestControlOptions } from './ingest-control';
export {
  IngestHost,
  type IngestHostOptions,
  type IngestStatus,
  workerEntryAvailable,
} from './ingest-host';
export {
  formatOnceReport,
  formatPruneReport,
  formatRestoreReport,
  type ImportRun,
  type OnceReport,
  type RawBodiesRestoreReport,
  runImport,
  runIngestOnce,
  runPrune,
  runRebuild,
  runRestoreRawBodies,
} from './once';
export { PRIVATE_KEYS, scrubPrivate, stripPrivate } from './privacy';
export { RAW_BODIES_ENV, rawBodiesStatus } from './raw-bodies-status';
export { type RunningServer, type ServeOptions, startServer } from './serve';
export {
  createServerToken,
  readServerToken,
  SERVER_TOKEN_FILE,
  type ServerToken,
  serverTokenPath,
} from './server-token';
export { EventHub, type EventHubOptions, foldChanges, type StreamFrame } from './sse';
export { migrateStorage, openStorage } from './storage';
export { acquireWriterLock, type WriterLock, WriterLockError } from './writer-lock';
