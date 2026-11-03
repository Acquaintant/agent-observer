/**
 * Hosts the ingest coordinator (architecture.md §4): in a worker_thread when the built worker
 * entry is available (production), otherwise in the main thread (running from TypeScript
 * sources, e.g. tests). Restarts a crashed worker; checkpoints make that safe.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  Coordinator,
  type HostToWorker,
  type IngestProgress,
  type IngestWorkerConfig,
  type WorkerToHost,
} from '@agent-observer/ingest';
import type { SessionId } from '@agent-observer/model';
import type { ChangeSet, Storage } from '@agent-observer/storage';
import { openStorage } from './storage';

export interface IngestHostOptions {
  dbPath: string;
  config: IngestWorkerConfig;
  /** Force a mode; default: worker when the built entry exists. */
  mode?: 'worker' | 'thread';
  onChanges?: (changes: ChangeSet) => void;
  onError?: (message: string) => void;
  /** Worker entry; default: the built `ingest-worker.mjs` next to this module (tests override). */
  workerUrl?: URL;
  /** First restart delay; doubles per consecutive crash up to 30 s. Default 1000 ms. */
  restartBaseMs?: number;
  /** A worker that ran this long before exiting counts as healthy: the backoff resets. */
  healthyMs?: number;
}

export interface IngestStatus {
  mode: 'worker' | 'thread';
  running: boolean;
  progress: IngestProgress | null;
  lastError: string | null;
  /** Total restarts since start. */
  restarts: number;
}

const WORKER_URL = new URL('./ingest-worker.mjs', import.meta.url);

export function workerEntryAvailable(): boolean {
  return WORKER_URL.protocol === 'file:' && existsSync(fileURLToPath(WORKER_URL));
}

export class IngestHost {
  readonly #opts: IngestHostOptions;
  readonly status: IngestStatus;
  #worker: Worker | undefined;
  #thread: { storage: Storage; coordinator: Coordinator } | undefined;
  #stopping = false;
  /** Consecutive crashes without a healthy run in between (drives the backoff). */
  #failures = 0;

  constructor(opts: IngestHostOptions) {
    this.#opts = opts;
    const mode = opts.mode ?? (workerEntryAvailable() ? 'worker' : 'thread');
    this.status = { mode, running: false, progress: null, lastError: null, restarts: 0 };
  }

  #error(message: string): void {
    this.status.lastError = message;
    this.#opts.onError?.(message);
  }

  #onMessage = (m: WorkerToHost): void => {
    switch (m.type) {
      case 'changes':
        this.#opts.onChanges?.(m.changes);
        break;
      case 'progress':
        this.status.progress = m.progress;
        break;
      case 'error':
        this.#error(m.message);
        break;
      case 'ready':
        this.#post({ type: 'start' });
        break;
      case 'stopped':
        break;
    }
  };

  #post(m: HostToWorker): void {
    this.#worker?.postMessage(m);
  }

  #spawn(): void {
    const spawnedAt = Date.now();
    const w = new Worker(this.#opts.workerUrl ?? WORKER_URL, {
      workerData: { dbPath: this.#opts.dbPath, config: this.#opts.config },
    });
    w.on('message', this.#onMessage);
    w.on('error', (e) => this.#error(`ingest worker crashed: ${e.message}`));
    w.on('exit', (code) => {
      this.#worker = undefined;
      this.status.running = false;
      if (this.#stopping) return;
      if (Date.now() - spawnedAt >= (this.#opts.healthyMs ?? 60_000)) this.#failures = 0;
      this.#failures++;
      this.status.restarts++;
      const base = this.#opts.restartBaseMs ?? 1000;
      const delay = Math.min(30_000, base * 2 ** Math.min(this.#failures - 1, 5));
      this.#error(`ingest worker exited with code ${code}; restarting in ${delay} ms`);
      setTimeout(() => {
        if (!this.#stopping) this.#spawn();
      }, delay).unref();
    });
    this.#worker = w;
    this.status.running = true;
  }

  async start(): Promise<void> {
    this.#stopping = false;
    if (this.status.mode === 'worker') {
      this.#spawn();
      return;
    }
    const storage = await openStorage({ dbPath: this.#opts.dbPath });
    await storage.migrate();
    const c = this.#opts.config;
    const coordinator = new Coordinator({
      repo: storage.ingest,
      roots: c.roots,
      ...(c.claudeSessionsDirs ? { claudeSessionsDirs: c.claudeSessionsDirs } : {}),
      ...(c.pollIntervalMs !== undefined ? { pollIntervalMs: c.pollIntervalMs } : {}),
      onChanges: (cs) => this.#opts.onChanges?.(cs),
      onProgress: (p) => {
        this.status.progress = p;
      },
      onError: (m) => this.#error(m),
    });
    this.#thread = { storage, coordinator };
    this.status.running = true;
    coordinator.start().catch((e) => this.#error(String(e)));
  }

  rebuild(sessionId: SessionId): void {
    if (this.#worker) this.#post({ type: 'rebuild', sessionId });
    else this.#thread?.coordinator.rebuild(sessionId).catch((e) => this.#error(String(e)));
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    const w = this.#worker;
    if (w) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          w.terminate().then(
            () => resolve(),
            () => resolve(),
          );
        }, 5000);
        w.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        w.postMessage({ type: 'stop' } satisfies HostToWorker);
      });
    }
    const t = this.#thread;
    this.#thread = undefined;
    if (t) {
      await t.coordinator.stop();
      await t.storage.close();
    }
    this.status.running = false;
  }
}
