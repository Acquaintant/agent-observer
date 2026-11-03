/** Batch limits (design.md §5.4 step 4): ~2000 lines, 8 MiB or 50 ms per transaction. */
export interface BatchLimits {
  lines: number;
  bytes: number;
  ms: number;
}

export const DEFAULT_BATCH_LIMITS: Readonly<BatchLimits> = Object.freeze({
  lines: 2000,
  bytes: 8 * 1024 * 1024,
  ms: 50,
});

export class Batcher {
  readonly #limits: BatchLimits;
  readonly #now: () => number;
  #lines = 0;
  #bytes = 0;
  #started: number | null = null;

  constructor(limits: Partial<BatchLimits> = {}, now: () => number = Date.now) {
    this.#limits = { ...DEFAULT_BATCH_LIMITS, ...limits };
    this.#now = now;
  }

  /** Adds work; returns true when the batch should be committed now. */
  add(lines: number, bytes: number): boolean {
    this.#started ??= this.#now();
    this.#lines += lines;
    this.#bytes += bytes;
    return (
      this.#lines >= this.#limits.lines ||
      this.#bytes >= this.#limits.bytes ||
      this.#now() - this.#started >= this.#limits.ms
    );
  }

  reset(): void {
    this.#lines = 0;
    this.#bytes = 0;
    this.#started = null;
  }
}
