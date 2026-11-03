/**
 * @agent-observer/server — Hono HTTP API on 127.0.0.1; chooses the storage implementation and
 * hosts the ingest worker (architecture.md §3.7). Also exposes the one-shot commands the CLI
 * runs (`ingest --once`, `rebuild`, `doctor`).
 */
export { type AppDeps, createApp } from './app';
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
  resolveConfig,
  type SourceConfig,
} from './config';
export { type DoctorCheck, runDoctor } from './doctor';
export {
  IngestHost,
  type IngestHostOptions,
  type IngestStatus,
  workerEntryAvailable,
} from './ingest-host';
export { type OnceReport, runIngestOnce, runRebuild } from './once';
export { PRIVATE_KEYS, scrubPrivate, stripPrivate } from './privacy';
export { type RunningServer, type ServeOptions, startServer } from './serve';
export { migrateStorage, openStorage } from './storage';
export { acquireWriterLock, type WriterLock, WriterLockError } from './writer-lock';
