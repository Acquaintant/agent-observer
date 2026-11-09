/**
 * Ingest modes of a running server (design.md §5.4 step 8).
 *
 *  - `live`: the ingest host follows the roots (watch + poll) and this process holds the writer
 *    lock for as long as the mode lasts.
 *  - `manual`: nothing is watched and the lock is free, so `ingest --once`, `rebuild` or
 *    `import` can run from another terminal. A requested scan or import takes the lock, opens the
 *    writer for that one job (the same worker, so the HTTP thread never parses a file), waits for
 *    the search backfill and remask as `ingest --once` does, closes the writer and releases the
 *    lock.
 *
 * One job at a time; a second scan request joins the running scan. The mode can be switched at
 * runtime and is not persisted: the next start uses the config and the flags again.
 */
import type { IngestJob } from '@agent-observer/ingest';
import {
  IMPORT_JOB_FILES,
  type ImportReport,
  type IngestJobState,
  type IngestMode,
} from '@agent-observer/model';
import type { IngestHost } from './ingest-host';
import { acquireWriterLock, type WriterLock } from './writer-lock';

/** Another job (or a mode switch) is in the way; the request was not started. */
export class IngestBusyError extends Error {
  override readonly name = 'IngestBusyError';
}

export interface IngestControlOptions {
  dbPath: string;
  host: IngestHost;
  mode: IngestMode;
  /** The writer lock this process already holds (live mode at start). */
  lock: WriterLock | null;
  /** The mode or the job changed (pushed to the page with the progress event). */
  onState?: () => void;
  log?: (line: string) => void;
}

/** Longest `detail` of a report entry kept in the job state. */
const DETAIL_MAX = 300;

/**
 * What of an import report rides on every status answer and progress event: the counts, and the
 * first few entries that say why a file was not imported.
 */
export function boundImportReport(r: ImportReport): ImportReport {
  const notable = r.files.filter((f) => f.status !== 'imported' && f.status !== 'unchanged');
  const files = notable
    .slice(0, IMPORT_JOB_FILES)
    .map((f) =>
      f.detail !== undefined && f.detail.length > DETAIL_MAX
        ? { ...f, detail: `${f.detail.slice(0, DETAIL_MAX)}…` }
        : f,
    );
  const omitted = r.files.length - files.length;
  return { ...r, files, ...(omitted > 0 ? { omitted } : {}) };
}

export class IngestControl {
  readonly #opts: IngestControlOptions;
  #mode: IngestMode;
  #lock: WriterLock | null;
  #job: IngestJobState | null = null;
  #running: Promise<void> | null = null;
  #switching = false;
  #jobId = 0;
  /** The last finished import, in full (only the CLI that asked for it reads it). */
  #lastImport: { id: number; report: ImportReport } | null = null;

  constructor(opts: IngestControlOptions) {
    this.#opts = opts;
    this.#mode = opts.mode;
    this.#lock = opts.lock;
  }

  get mode(): IngestMode {
    return this.#mode;
  }

  /** The running job, or the last one that finished. */
  get job(): IngestJobState | null {
    return this.#job;
  }

  /** The full report of import job `id`, while it is the last import that finished. */
  importReport(id: number): ImportReport | null {
    return this.#lastImport?.id === id ? this.#lastImport.report : null;
  }

  /** Live mode: starts following. Manual mode: nothing to start. */
  async start(): Promise<void> {
    if (this.#mode === 'live') await this.#opts.host.start({ follow: true });
  }

  /**
   * Starts a scan or an import and returns at once; `job` then reports its state. A scan
   * requested while a scan runs joins it (`started: false`). Throws `IngestBusyError` when
   * something else is running, `WriterLockError` when (manual mode) another process holds the
   * writer lock.
   */
  request(job: IngestJob): { started: boolean; job: IngestJobState } {
    if (this.#switching) throw new IngestBusyError('the ingest mode is being switched');
    const cur = this.#job;
    if (cur?.state === 'running') {
      if (cur.kind === 'scan' && job.kind === 'scan') return { started: false, job: cur };
      throw new IngestBusyError(`a ${cur.kind} is running; try again when it has finished`);
    }
    const host = this.#opts.host;
    let work: Promise<Awaited<ReturnType<IngestHost['job']>>>;
    if (this.#mode === 'live') work = host.job(job);
    else {
      const lock = acquireWriterLock(this.#opts.dbPath);
      work = (async () => {
        try {
          await host.start({ follow: false });
          return await host.job({ ...job, settle: true });
        } finally {
          await host.stop().catch(() => {});
          lock.release();
        }
      })();
    }
    const state: IngestJobState = {
      id: ++this.#jobId,
      kind: job.kind,
      state: 'running',
      startedAt: Date.now(),
    };
    this.#job = state;
    this.#running = work
      .then(
        (r) => {
          if (r.kind === 'scan') state.scan = r.summary;
          else {
            state.import = boundImportReport(r.report);
            this.#lastImport = { id: state.id, report: r.report };
          }
          state.state = 'done';
        },
        (e: unknown) => {
          state.state = 'error';
          state.error = e instanceof Error ? e.message : String(e);
          this.#opts.log?.(`ingest: ${job.kind} failed: ${state.error}`);
        },
      )
      .then(() => {
        state.finishedAt = Date.now();
        this.#running = null;
        this.#opts.onState?.();
      });
    this.#opts.onState?.();
    return { started: true, job: state };
  }

  /**
   * Switches the mode. To manual: stops following once the file being read is committed, then
   * releases the writer lock. To live: takes the lock (`WriterLockError` when another process
   * holds it) and starts following as at startup. `IngestBusyError` while a manual job runs.
   */
  async setMode(mode: IngestMode): Promise<IngestMode> {
    if (this.#switching) throw new IngestBusyError('the ingest mode is being switched');
    if (mode === this.#mode) return mode;
    const host = this.#opts.host;
    if (mode === 'live') {
      if (this.#job?.state === 'running')
        throw new IngestBusyError(`a ${this.#job.kind} is running; try again when it has finished`);
      const lock = acquireWriterLock(this.#opts.dbPath);
      this.#switching = true;
      try {
        await host.start({ follow: true });
      } catch (e) {
        lock.release();
        throw e;
      } finally {
        this.#switching = false;
      }
      this.#lock = lock;
    } else {
      this.#switching = true;
      try {
        // A job the live writer was doing ends with it (its state is settled by `request`).
        await host.stop();
        await this.#running;
      } finally {
        this.#switching = false;
        this.#lock?.release();
        this.#lock = null;
      }
    }
    this.#mode = mode;
    this.#opts.log?.(`ingest: mode ${mode}`);
    this.#opts.onState?.();
    return mode;
  }

  async close(): Promise<void> {
    await this.#opts.host.stop();
    await this.#running;
    this.#lock?.release();
    this.#lock = null;
  }
}
