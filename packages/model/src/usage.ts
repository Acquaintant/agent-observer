/**
 * Token usage of one model request, or an aggregate of several (design.md §3.1).
 *
 * The four token fields are disjoint, so their sum is the request's context size:
 * `input` is *non-cached* input tokens only. Anthropic reports it that way; for OpenAI-style
 * usage (where `input_tokens` includes `cached_input_tokens`) adapters subtract the cached
 * tokens before reporting.
 */
export interface Usage {
  /** Non-cached input tokens (excludes `cacheRead` and `cacheWrite`). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Reasoning tokens; a subset of `output` for providers that report it separately. */
  reasoning: number;
}

export type UsageField = keyof Usage;

export const USAGE_FIELDS: readonly UsageField[] = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'reasoning',
] as const;

export const EMPTY_USAGE: Readonly<Usage> = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
});

/** Where a step's usage numbers come from (`steps.usage_source`). */
export type UsageSource = 'reported' | 'estimated' | 'missing';

function clean(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** Fills in missing fields with 0 and drops negative / non-finite values. */
export function normalizeUsage(partial?: Partial<Usage> | null): Usage {
  return {
    input: clean(partial?.input),
    output: clean(partial?.output),
    cacheRead: clean(partial?.cacheRead),
    cacheWrite: clean(partial?.cacheWrite),
    reasoning: clean(partial?.reasoning),
  };
}

/** Field-wise sum of two usages (e.g. accumulate steps into a turn or session). */
export function addUsage(a: Partial<Usage>, b: Partial<Usage>): Usage {
  const x = normalizeUsage(a);
  const y = normalizeUsage(b);
  return {
    input: x.input + y.input,
    output: x.output + y.output,
    cacheRead: x.cacheRead + y.cacheRead,
    cacheWrite: x.cacheWrite + y.cacheWrite,
    reasoning: x.reasoning + y.reasoning,
  };
}

/** Field-wise sum of any number of usages. */
export function sumUsage(items: Iterable<Partial<Usage> | null | undefined>): Usage {
  let total: Usage = { ...EMPTY_USAGE };
  for (const item of items) if (item) total = addUsage(total, item);
  return total;
}

/**
 * Merges two reports of the *same* request. Agents may log a request's usage several times
 * (Claude Code repeats it on every content-block line of a message, with later lines carrying
 * the more complete numbers), so reports are cumulative snapshots: take the field-wise maximum,
 * never the sum. Merging is commutative, associative and idempotent, so re-parsing is safe.
 */
export function mergeUsage(a: Partial<Usage>, b: Partial<Usage>): Usage {
  const x = normalizeUsage(a);
  const y = normalizeUsage(b);
  return {
    input: Math.max(x.input, y.input),
    output: Math.max(x.output, y.output),
    cacheRead: Math.max(x.cacheRead, y.cacheRead),
    cacheWrite: Math.max(x.cacheWrite, y.cacheWrite),
    reasoning: Math.max(x.reasoning, y.reasoning),
  };
}

/** Tokens sent to the model for this request: input + cache read + cache write (schema.sql). */
export function contextTokens(u: Partial<Usage>): number {
  const n = normalizeUsage(u);
  return n.input + n.cacheRead + n.cacheWrite;
}

/** All tokens billed for this request. `reasoning` is treated as part of `output`. */
export function totalTokens(u: Partial<Usage>): number {
  const n = normalizeUsage(u);
  return contextTokens(n) + n.output;
}

export function isEmptyUsage(u: Partial<Usage>): boolean {
  const n = normalizeUsage(u);
  return USAGE_FIELDS.every((f) => n[f] === 0);
}
