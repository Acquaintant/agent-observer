/** Ingest worker_thread entry (architecture.md §4): owns the only write connection. */
import { workerData } from 'node:worker_threads';
import { type IngestWorkerConfig, runIngestWorker } from '@agent-observer/ingest';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';

const data = workerData as { dbPath: string; config: IngestWorkerConfig };
await runIngestWorker(() => createSqliteStorage({ path: data.dbPath }), data.config);
