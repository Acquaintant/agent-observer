/**
 * worker_thread side of the ingest host (architecture.md §4). The concrete storage is chosen by
 * the server, which owns the worker entry file and passes a factory here; ingest itself only
 * knows the storage interfaces.
 *
 * Messages (typed): host → worker `start | scan | rebuild | stop`;
 * worker → host `ready | changes | progress | error | stopped`.
 */
import { parentPort } from 'node:worker_threads';
import type { SessionId } from '@agent-observer/model';
import type { ChangeSet, Storage } from '@agent-observer/storage';
import {
  Coordinator,
  type IngestProgress,
  type IngestRoots,
  type QuarantinedFile,
} from './coordinator';

export interface IngestWorkerConfig {
  roots: IngestRoots;
  claudeSessionsDirs?: string[];
  pollIntervalMs?: number;
  /** Files that crashed an earlier worker (`CoordinatorOptions.quarantine`). */
  quarantine?: QuarantinedFile[];
}

export type HostToWorker =
  | { type: 'start' }
  | { type: 'scan' }
  | { type: 'rebuild'; sessionId: SessionId }
  | { type: 'stop' };

export type WorkerToHost =
  | { type: 'ready' }
  | { type: 'changes'; changes: ChangeSet }
  | { type: 'progress'; progress: IngestProgress }
  | { type: 'error'; message: string; path?: string }
  | { type: 'error-cleared'; path: string }
  | { type: 'stopped' };

/** Runs the coordinator against `storage`, driven by messages on `port`. */
export async function serveIngest(
  storage: Storage,
  config: IngestWorkerConfig,
  port: {
    postMessage(m: WorkerToHost): void;
    on(e: 'message', l: (m: HostToWorker) => void): unknown;
    /** Closing the port lets the worker thread exit once stopped. */
    close?(): void;
  },
): Promise<void> {
  const send = (m: WorkerToHost) => port.postMessage(m);
  await storage.migrate();
  const coordinator = new Coordinator({
    repo: storage.ingest,
    roots: config.roots,
    ...(config.claudeSessionsDirs !== undefined
      ? { claudeSessionsDirs: config.claudeSessionsDirs }
      : {}),
    ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
    ...(config.quarantine !== undefined ? { quarantine: config.quarantine } : {}),
    onChanges: (changes) => send({ type: 'changes', changes }),
    onProgress: (progress) => send({ type: 'progress', progress }),
    onError: (message, path) => send({ type: 'error', message, ...(path ? { path } : {}) }),
    onErrorCleared: (path) => send({ type: 'error-cleared', path }),
  });
  const fail = (e: unknown) =>
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  port.on('message', (m) => {
    switch (m.type) {
      case 'start':
        coordinator.start().catch(fail);
        break;
      case 'scan':
        coordinator.scanOnce().catch(fail);
        break;
      case 'rebuild':
        coordinator.rebuild(m.sessionId).catch(fail);
        break;
      case 'stop':
        coordinator
          .stop()
          .then(() => storage.close())
          .then(() => {
            send({ type: 'stopped' });
            port.close?.();
          })
          .catch(fail);
        break;
    }
  });
  send({ type: 'ready' });
}

/** Entry point for a worker file: `runIngestWorker((cfg) => createXStorage(...), workerData)`. */
export async function runIngestWorker(
  makeStorage: () => Promise<Storage> | Storage,
  config: IngestWorkerConfig,
): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('runIngestWorker must run inside a worker_thread');
  try {
    await serveIngest(await makeStorage(), config, port);
  } catch (e) {
    port.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
}
