/**
 * Hosts the ingest coordinator (architecture.md §4): in a worker_thread when the built worker
 * entry is available (production), otherwise in the main thread (running from TypeScript
 * sources, e.g. tests). Restarts a crashed worker; checkpoints make that safe.
 *
 * One host lives as long as the server and is started and stopped as the ingest mode asks
 * (design.md §5.4 step 8): `start({ follow: true })` is the live mode (first scan, then watch and
 * poll, background maintenance); `start({ follow: false })` only opens the writer for the jobs
 * it is then given (`job()`: one scan or one import), and `stop()` closes it again.
 *
 * The worker's heap is bounded (`resourceLimits`). A file that crashes it (out of memory, or two
 * crashes in a row while it was the current file) is quarantined: the next worker marks it
 * `error` ("too large / crashed the ingest worker") and skips it until its stat changes, instead
 * of restarting into the same crash forever.
 */
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type ResourceLimits, Worker } from 'node:worker_threads';
import {
  Coordinator,
  coalesceChanges,
  type HostToWorker,
  type IngestJob,
  type IngestJobResult,
  type IngestProgress,
  type IngestWorkerConfig,
  type QuarantinedFile,
  runIngestJob,
  type WorkerToHost,
} from '@agent-observer/ingest';
import type { SessionId } from '@agent-observer/model';
import type { ChangeSet, PruneReport, RetentionPolicy, Storage } from '@agent-observer/storage';
import { openStorage } from './storage';

export interface IngestHostOptions {
  dbPath: string;
  config: IngestWorkerConfig;
  /** Force a mode; default: worker when the built entry exists. */
  mode?: 'worker' | 'thread';
  /** Coalesced change notifications (design.md §5.5). */
  onChanges?: (changes: ChangeSet) => void;
  /** A prune (scheduled or requested) committed. */
  onPrune?: (report: PruneReport) => void;
  onProgress?: (progress: IngestProgress) => void;
  onError?: (message: string) => void;
  /** A log line from ingest that is not an error. */
  onNotice?: (message: string) => void;
  /** Worker entry; default: the built `ingest-worker.mjs` next to this module (tests override). */
  workerUrl?: URL;
  /** First restart delay; doubles per consecutive crash up to 30 s. Default 1000 ms. */
  restartBaseMs?: number;
  /** A worker that ran this long before exiting counts as healthy: the backoff resets. */
  healthyMs?: number;
  /** Worker heap bounds; default `WORKER_RESOURCE_LIMITS`. */
  resourceLimits?: ResourceLimits;
}

/**
 * Worker heap bounds. A full first ingest of 1.4 GB of Codex rollouts peaks at about
 * 560–650 MB process RSS (design.md §5.4); the old generation stays well below this.
 */
export const WORKER_RESOURCE_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 384,
  maxYoungGenerationSizeMb: 32,
};

export interface IngestStatus {
  mode: 'worker' | 'thread';
  running: boolean;
  progress: IngestProgress | null;
  lastError: string | null;
  /** Total restarts since start. */
  restarts: number;
  /** Search index backfill of rows imported before schema 7 (null: not started yet). */
  searchBackfill: { indexed: number; done: boolean } | null;
  /** Last committed prune: when, and how much. */
  lastPrune: { at: number; sessions: number; bytesFreed: number } | null;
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
  /** File the worker was ingesting (from its progress messages). */
  #current: string | null = null;
  /** The file of the last crash and how many crashes in a row it was current for. */
  #crash: { path: string; count: number } | null = null;
  #outOfMemory = false;
  readonly #quarantine: QuarantinedFile[] = [];

  constructor(opts: IngestHostOptions) {
    this.#opts = opts;
    const mode = opts.mode ?? (workerEntryAvailable() ? 'worker' : 'thread');
    this.status = {
      mode,
      running: false,
      progress: null,
      lastError: null,
      restarts: 0,
      searchBackfill: null,
      lastPrune: null,
    };
  }

  /** Prune requests sent to the worker, by id. */
  readonly #prunes = new Map<
    number,
    { resolve: (r: PruneReport) => void; reject: (e: Error) => void }
  >();
  #pruneId = 0;

  #pruned(report: PruneReport): void {
    if (report.dryRun) return;
    if (report.prunedSessions.length > 0) {
      this.status.lastPrune = {
        at: Date.now(),
        sessions: report.prunedSessions.length,
        bytesFreed: Math.max(0, report.bytesBefore - report.bytesAfter),
      };
    }
    this.#opts.onPrune?.(report);
  }

  /** File the current `lastError` is about (cleared once that file ingests cleanly). */
  #errorPath: string | null = null;

  #error(message: string, path?: string): void {
    this.status.lastError = message;
    this.#errorPath = path ?? null;
    this.#opts.onError?.(message);
  }

  #errorCleared(path: string): void {
    if (this.#errorPath !== path) return;
    this.status.lastError = null;
    this.#errorPath = null;
  }

  #onMessage = (m: WorkerToHost): void => {
    switch (m.type) {
      case 'changes':
        this.#opts.onChanges?.(m.changes);
        break;
      case 'progress':
        this.status.progress = m.progress;
        this.#current = m.progress.current ?? null;
        this.#opts.onProgress?.(m.progress);
        break;
      case 'error':
        this.#error(m.message, m.path);
        break;
      case 'error-cleared':
        this.#errorCleared(m.path);
        break;
      case 'notice':
        this.#opts.onNotice?.(m.message);
        break;
      case 'ready':
        // The account values first, so the first scan already masks them.
        if (this.#privateValues.length > 0)
          this.#post({ type: 'private-values', values: [...this.#privateValues] });
        if (this.#follow) this.#post({ type: 'start' });
        this.#ready?.resolve();
        // The restarted worker is up: "exited …; restarting in N ms" is no longer the state
        // of things (it stays while the restart is pending or keeps failing).
        if (this.#restartNote !== null && this.status.lastError === this.#restartNote) {
          this.status.lastError = null;
          this.#errorPath = null;
        }
        this.#restartNote = null;
        break;
      case 'job-done': {
        const waiting = this.#jobs.get(m.id);
        this.#jobs.delete(m.id);
        if (m.result) waiting?.resolve(m.result);
        else waiting?.reject(new Error(m.error ?? 'ingest job failed'));
        break;
      }
      case 'backfill':
        this.status.searchBackfill = { indexed: m.indexed, done: m.done };
        break;
      case 'pruned': {
        if (m.report) this.#pruned(m.report);
        const waiting = m.id === undefined ? undefined : this.#prunes.get(m.id);
        if (m.id !== undefined) this.#prunes.delete(m.id);
        if (m.report) waiting?.resolve(m.report);
        else if (m.error) {
          if (waiting) waiting.reject(new Error(m.error));
          else this.#error(`prune: ${m.error}`);
        }
        break;
      }
      case 'stopped':
        break;
    }
  };

  #privateValues: readonly string[] = [];
  /** Live mode: the worker is sent `start` when it is ready. */
  #follow = true;
  /** Settles when the current worker is ready for messages (rejects when it exits first). */
  #ready: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } | undefined;
  /** Jobs sent to the worker, by id. */
  readonly #jobs = new Map<
    number,
    { resolve: (r: IngestJobResult) => void; reject: (e: Error) => void }
  >();
  #jobId = 0;

  #post(m: HostToWorker): void {
    this.#worker?.postMessage(m);
  }

  #spawn(): void {
    const spawnedAt = Date.now();
    this.#current = null;
    this.#outOfMemory = false;
    let resolve = () => {};
    let reject = (_e: Error) => {};
    const promise = new Promise<void>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    promise.catch(() => {});
    const ready = { promise, resolve, reject };
    this.#ready = ready;
    const config: IngestWorkerConfig =
      this.#quarantine.length > 0
        ? { ...this.#opts.config, quarantine: [...this.#quarantine] }
        : this.#opts.config;
    const w = new Worker(this.#opts.workerUrl ?? WORKER_URL, {
      workerData: { dbPath: this.#opts.dbPath, config },
      resourceLimits: this.#opts.resourceLimits ?? WORKER_RESOURCE_LIMITS,
    });
    w.on('message', this.#onMessage);
    w.on('error', (e) => {
      if ((e as { code?: unknown }).code === 'ERR_WORKER_OUT_OF_MEMORY') this.#outOfMemory = true;
      this.#error(`ingest worker crashed: ${e.message}`);
    });
    w.on('exit', (code) => {
      ready.reject(new Error('ingest worker exited'));
      // A worker that is no longer the current one has nothing of the host's to take down.
      if (this.#worker !== w) return;
      this.#worker = undefined;
      this.status.running = false;
      for (const p of this.#prunes.values()) p.reject(new Error('ingest worker exited'));
      this.#prunes.clear();
      for (const j of this.#jobs.values()) j.reject(new Error('ingest worker exited'));
      this.#jobs.clear();
      if (this.#stopping) return;
      this.#noteCrash();
      if (!this.#follow) {
        // A one-shot writer (manual mode) is not brought back: its job has failed, and the
        // caller closes the host and releases the writer lock.
        this.#error(`ingest worker exited with code ${code}`);
        return;
      }
      if (Date.now() - spawnedAt >= (this.#opts.healthyMs ?? 60_000)) this.#failures = 0;
      this.#failures++;
      this.status.restarts++;
      const base = this.#opts.restartBaseMs ?? 1000;
      const delay = Math.min(30_000, base * 2 ** Math.min(this.#failures - 1, 5));
      const note = `ingest worker exited with code ${code}; restarting in ${delay} ms`;
      this.#error(note);
      this.#restartNote = note;
      // The restart belongs to this start(): a stop() or another start() before it fires
      // cancels it (otherwise it would open a second writer, or one without the lock).
      const generation = this.#generation;
      this.#restartTimer = setTimeout(() => {
        this.#restartTimer = undefined;
        if (!this.#stopping && generation === this.#generation && !this.#worker) this.#spawn();
      }, delay);
      this.#restartTimer.unref();
    });
    this.#worker = w;
    this.status.running = true;
  }

  /** Quarantines the current file after an out-of-memory crash or a second crash on it. */
  #noteCrash(): void {
    const path = this.#current;
    if (!path) {
      this.#crash = null;
      return;
    }
    const count = this.#crash?.path === path ? this.#crash.count + 1 : 1;
    this.#crash = { path, count };
    if (!this.#outOfMemory && count < 2) return;
    this.#crash = null;
    try {
      const st = statSync(path);
      const q = this.#quarantine.filter((x) => x.path !== path);
      q.push({ path, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
      this.#quarantine.splice(0, this.#quarantine.length, ...q);
      this.#failures = 0;
      this.#error(`${path}: too large / crashed the ingest worker; skipped until it changes`, path);
    } catch {
      // gone: nothing to skip
    }
  }

  /**
   * Opens the writer. `follow` (default): the live mode. `follow: false`: nothing runs until
   * `job()` asks for it.
   */
  async start(opts: { follow?: boolean } = {}): Promise<void> {
    await this.#stopP;
    this.#cancelRestart();
    this.#stopping = false;
    this.#follow = opts.follow ?? true;
    if (this.status.mode === 'worker') {
      if (!this.#worker) this.#spawn();
      return;
    }
    if (this.#thread) return;
    const storage = await openStorage({ dbPath: this.#opts.dbPath });
    await storage.migrate();
    const c = this.#opts.config;
    const changes = coalesceChanges((cs) => this.#opts.onChanges?.(cs));
    const coordinator = new Coordinator({
      repo: storage.ingest,
      roots: c.roots,
      ...(c.claudeSessionsDirs ? { claudeSessionsDirs: c.claudeSessionsDirs } : {}),
      ...(c.pollIntervalMs !== undefined ? { pollIntervalMs: c.pollIntervalMs } : {}),
      ...(c.retention !== undefined ? { retention: c.retention } : {}),
      ...(c.rawBodies !== undefined ? { rawBodies: c.rawBodies } : {}),
      onChanges: (cs) => changes.push(cs),
      onPrune: (r) => this.#pruned(r),
      onBackfill: (p) => {
        this.status.searchBackfill = p;
      },
      onProgress: (p) => {
        this.status.progress = p;
        this.#opts.onProgress?.(p);
      },
      onError: (m, path) => this.#error(m, path),
      onErrorCleared: (path) => this.#errorCleared(path),
      onNotice: (m) => this.#opts.onNotice?.(m),
    });
    coordinator.setPrivateValues(this.#privateValues);
    this.#thread = { storage, coordinator };
    this.status.running = true;
    if (this.#follow) coordinator.start().catch((e) => this.#error(String(e)));
  }

  /**
   * One scan or one import in the writer, queued behind whatever it is doing (design.md §5.4
   * step 8). Rejects when the writer is not open, or when the worker exits before it answers.
   */
  async job(job: IngestJob): Promise<IngestJobResult> {
    if (this.#thread) return runIngestJob(this.#thread.coordinator, job);
    if (!this.#worker || !this.#ready) throw new Error('ingest is not running');
    await this.#ready.promise;
    const w = this.#worker;
    if (!w) throw new Error('ingest is not running');
    const id = ++this.#jobId;
    return new Promise((resolve, reject) => {
      this.#jobs.set(id, { resolve, reject });
      w.postMessage({ type: 'job', id, job } satisfies HostToWorker);
    });
  }

  /**
   * Prunes now in the writer (design.md §5.6), queued behind ingest work. Rejects when ingest is
   * not running.
   */
  prune(policy: RetentionPolicy): Promise<PruneReport> {
    if (this.#thread) {
      return this.#thread.coordinator.prune(policy).then((r) => {
        this.#pruned(r);
        return r;
      });
    }
    const w = this.#worker;
    if (!w) return Promise.reject(new Error('ingest is not running'));
    const id = ++this.#pruneId;
    return new Promise((resolve, reject) => {
      this.#prunes.set(id, { resolve, reject });
      w.postMessage({ type: 'prune', id, policy } satisfies HostToWorker);
    });
  }

  /**
   * The server's account values (design.md §6) for the writer: sent over the worker channel
   * (held in the worker's memory only, never persisted) and again after a worker restart.
   */
  setPrivateValues(values: readonly string[]): void {
    this.#privateValues = [...values];
    if (this.#worker) this.#post({ type: 'private-values', values: [...values] });
    this.#thread?.coordinator.setPrivateValues(values);
  }

  rebuild(sessionId: SessionId): void {
    if (this.#worker) this.#post({ type: 'rebuild', sessionId });
    else this.#thread?.coordinator.rebuild(sessionId).catch((e) => this.#error(String(e)));
  }

  #stopP: Promise<void> | undefined;

  /** Closes the writer once its current file is committed; safe to call again while stopping. */
  stop(): Promise<void> {
    this.#stopP ??= this.#stop().finally(() => {
      this.#stopP = undefined;
    });
    return this.#stopP;
  }

  /** `lastError` text of the crash whose restart is pending (cleared when the worker is up). */
  #restartNote: string | null = null;
  /** Pending restart of a crashed worker, and the start() it belongs to. */
  #restartTimer: NodeJS.Timeout | undefined;
  #generation = 0;

  #cancelRestart(): void {
    this.#generation++;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
  }

  async #stop(): Promise<void> {
    this.#stopping = true;
    this.#cancelRestart();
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
    // A scan cut short by the stop is not "in progress" any more.
    const p = this.status.progress;
    if (p && p.phase !== 'idle') {
      this.status.progress = { phase: 'idle', filesDone: p.filesDone, filesTotal: p.filesTotal };
      this.#current = null;
      this.#opts.onProgress?.(this.status.progress);
    }
  }
}
