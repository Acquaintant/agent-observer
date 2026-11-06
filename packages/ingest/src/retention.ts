/**
 * Background maintenance run by the coordinator inside the single writer (architecture.md
 * §3.6): the scheduled retention prune (design.md §5.6) and the search-index backfill of rows
 * written before schema 7 (design.md §5.3). Both go through the coordinator's work queue, so
 * they never overlap with ingest; the backfill runs in small slices so live appends still land
 * within about a second.
 */
import type { PruneReport, RetentionPolicy } from '@agent-observer/storage';

export interface RetentionSchedule {
  policy: RetentionPolicy;
  /** Time between runs. */
  intervalMs: number;
  /** Delay of the first run after the initial scan. Default 60 s. */
  firstDelayMs?: number;
}

/** Rows indexed per backfill slice (one write transaction each). */
export const BACKFILL_SLICE = 500;
/** Longest wait between retries of a failed backfill slice. */
export const BACKFILL_RETRY_MAX_MS = 300_000;

export interface MaintenanceHooks {
  /** Runs `fn` on the coordinator's queue. */
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  prune(policy: RetentionPolicy): Promise<PruneReport>;
  backfill(maxRows: number): Promise<{ indexed: number; done: boolean }>;
  onPrune?: (report: PruneReport) => void;
  onBackfill?: (progress: { indexed: number; done: boolean }) => void;
  onError?: (message: string) => void;
}

export class Maintenance {
  readonly #hooks: MaintenanceHooks;
  readonly #schedule: RetentionSchedule | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #backfilling: Promise<void> | null = null;
  #wake: (() => void) | null = null;
  /** The backfill loop finished (`kick` restarts it). */
  #idle = false;

  constructor(hooks: MaintenanceHooks, schedule?: RetentionSchedule) {
    this.#hooks = hooks;
    this.#schedule = schedule;
  }

  start(): void {
    this.#stopped = false;
    this.#backfilling ??= this.#backfill();
    const s = this.#schedule;
    if (!s) return;
    const tick = (delay: number) => {
      this.#timer = setTimeout(() => {
        if (this.#stopped) return;
        this.runPrune(s.policy)
          .then((r) => this.#hooks.onPrune?.(r))
          .catch((e) => this.#hooks.onError?.(`prune: ${e instanceof Error ? e.message : e}`))
          .finally(() => {
            if (!this.#stopped) tick(s.intervalMs);
          });
      }, delay);
      this.#timer.unref();
    };
    tick(s.firstDelayMs ?? 60_000);
  }

  /** Prunes now (queued behind ingest work). `onPrune` reports scheduled runs only. */
  runPrune(policy: RetentionPolicy): Promise<PruneReport> {
    return this.#hooks.enqueue(() => this.#hooks.prune(policy));
  }

  /** Sleeps unless stopped first (stop wakes it). */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t: NodeJS.Timeout = setTimeout(() => done(), ms);
      t.unref();
      const done = () => {
        clearTimeout(t);
        this.#wake = null;
        resolve();
      };
      this.#wake = done;
    });
  }

  /**
   * Runs the backfill loop again after it finished (the account-value set changed, so docs may
   * need remasking). No-op while it is running or before `start`.
   */
  kick(): void {
    if (this.#stopped || !this.#idle) return;
    this.#idle = false;
    this.#backfilling = this.#backfill();
  }

  async #backfill(): Promise<void> {
    let indexed = 0;
    let failures = 0;
    while (!this.#stopped) {
      let r: { indexed: number; done: boolean };
      try {
        r = await this.#hooks.enqueue(() => this.#hooks.backfill(BACKFILL_SLICE));
        failures = 0;
      } catch (e) {
        this.#hooks.onError?.(`search backfill: ${e instanceof Error ? e.message : e}`);
        // Retried with backoff (1 s doubling, at most 5 min) rather than given up until restart.
        await this.#sleep(Math.min(BACKFILL_RETRY_MAX_MS, 1000 * 2 ** failures++));
        continue;
      }
      indexed += r.indexed;
      if (r.indexed > 0 || r.done) this.#hooks.onBackfill?.({ indexed, done: r.done });
      if (r.done) {
        this.#idle = true;
        return;
      }
      // Let watcher events in between slices.
      await this.#sleep(5);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#backfilling;
    this.#backfilling = null;
  }
}
