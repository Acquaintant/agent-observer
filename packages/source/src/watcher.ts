import { EventEmitter } from 'node:events';
import { type FSWatcher, watch } from 'node:fs';
import { join } from 'node:path';

export interface WatcherOptions {
  roots: string[];
  /** Stat-poll fallback interval (design.md §5.4: 2–5 s). Default 3000. */
  pollIntervalMs?: number;
  /** Debounce for fs.watch events (architecture.md §5: 100 ms). */
  debounceMs?: number;
}

export interface SourceWatcherEvents {
  /** Paths reported by fs.watch (debounced, deduplicated). */
  change: [paths: string[]];
  /** Periodic tick: rescan everything (macOS may coalesce or drop fs events). */
  poll: [];
  error: [error: Error];
}

/**
 * fs.watch on every root plus a periodic poll tick (design.md §5.4 step 1). The watcher knows
 * nothing about file contents; consumers stat the reported paths and compare with checkpoints.
 */
export class SourceWatcher extends EventEmitter<SourceWatcherEvents> {
  readonly #opts: Required<WatcherOptions>;
  readonly #watchers: FSWatcher[] = [];
  #timer: NodeJS.Timeout | undefined;
  #debounce: NodeJS.Timeout | undefined;
  #pending = new Set<string>();

  constructor(opts: WatcherOptions) {
    super();
    this.#opts = { pollIntervalMs: 3000, debounceMs: 100, ...opts };
  }

  start(): void {
    for (const root of this.#opts.roots) {
      try {
        const w = watch(root, { recursive: true, persistent: false }, (_event, name) => {
          if (name) this.#queue(join(root, name.toString()));
        });
        w.on('error', (e) => this.emit('error', e));
        this.#watchers.push(w);
      } catch {
        // Root missing or not watchable: the poll tick still covers it.
      }
    }
    this.#timer = setInterval(() => this.emit('poll'), this.#opts.pollIntervalMs);
    this.#timer.unref();
  }

  #queue(path: string): void {
    this.#pending.add(path);
    if (this.#debounce) return;
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      const paths = [...this.#pending];
      this.#pending.clear();
      this.emit('change', paths);
    }, this.#opts.debounceMs);
    this.#debounce.unref();
  }

  stop(): void {
    for (const w of this.#watchers.splice(0)) w.close();
    if (this.#timer) clearInterval(this.#timer);
    if (this.#debounce) clearTimeout(this.#debounce);
    this.#timer = undefined;
    this.#debounce = undefined;
    this.#pending.clear();
  }
}
