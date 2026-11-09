/**
 * Captured request bodies (design.md §4.4, §5.3) are stored in pieces and put back together on
 * demand. What is shared by every implementation is here: a JSON parse that keeps the text of
 * numbers JavaScript cannot hold, and the inverse of the adapter's split.
 */

interface RawJsonApi {
  rawJSON?: (text: string) => unknown;
  isRawJSON?: (value: unknown) => boolean;
}
const RAW: RawJsonApi = JSON as unknown as RawJsonApi;

/** True for a number kept as its source text (`parseJsonExact`): never walk into it. */
export function isRawJson(value: unknown): boolean {
  return typeof RAW.isRawJSON === 'function' && RAW.isRawJSON(value);
}

/**
 * `JSON.parse` that does not round numbers: a number whose text is not what JavaScript would
 * print for it (an integer above 2^53, `1.0`, `1e3`, `-0`) is kept as that text and written
 * back unchanged by `JSON.stringify`. On a runtime without `JSON.rawJSON` (older browsers) it
 * is a plain parse, and such numbers are rounded as usual.
 */
export function parseJsonExact(text: string): unknown {
  const raw = RAW.rawJSON;
  if (typeof raw !== 'function') return JSON.parse(text);
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown =>
    typeof value === 'number' && context?.source !== undefined && context.source !== String(value)
      ? raw(context.source)
      : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

/** The top-level keys of a request whose values are stored as pieces. */
export type RawPieceKey = 'system' | 'tools' | 'messages';

/** How a request was laid out, so that it can be put back as it was sent. */
export interface RawRequestLayout {
  /** Its top-level keys, in order. */
  keys: string[];
  /** The keys among them stored as pieces (the others are in the params). */
  pieces: RawPieceKey[];
  /** `system` was one string (its single piece), not a list of blocks. */
  systemString?: boolean;
}

/**
 * One `cache_control` marker taken out of a piece: piece `part` had it at `path` (through
 * `content` lists only), as key number `index` of that object.
 */
export interface RawCacheMark {
  part: number;
  path: (string | number)[];
  value: unknown;
  index?: number;
}

const KIND_OF: Record<RawPieceKey, 'system' | 'tool' | 'message'> = {
  system: 'system',
  tools: 'tool',
  messages: 'message',
};

function plain(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !isRawJson(v);
}

/** Sets an own property whatever its name (`__proto__` included, as `JSON.parse` does). */
function put(o: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Puts the markers back into the parsed pieces, each at the position it had. */
export function restoreCacheMarks(parts: unknown[], marks: readonly RawCacheMark[]): void {
  for (const m of marks) {
    let at: unknown = parts[m.part];
    for (const key of Array.isArray(m.path) ? m.path : []) {
      if (at === null || typeof at !== 'object') break;
      at = (at as Record<string | number, unknown>)[key];
    }
    if (!plain(at)) continue;
    const entries = Object.entries(at);
    const i = typeof m.index === 'number' ? Math.min(Math.max(0, m.index), entries.length) : -1;
    if (i < 0 || i === entries.length) {
      put(at, 'cache_control', m.value);
      continue;
    }
    for (const [k] of entries) delete at[k];
    entries.splice(i, 0, ['cache_control', m.value]);
    for (const [k, v] of entries) put(at, k, v);
  }
}

/**
 * The request as it was sent (apart from `metadata.user_id`, which is never stored): the
 * inverse of the adapter's `splitRawRequest`. `parts` are the parsed pieces in stored order.
 */
export function joinRawRequest(input: {
  params: Record<string, unknown>;
  layout: RawRequestLayout | null;
  parts: readonly { kind: 'system' | 'tool' | 'message'; value: unknown }[];
  cacheMarks: readonly RawCacheMark[];
}): Record<string, unknown> {
  const values = input.parts.map((p) => p.value);
  restoreCacheMarks(values, input.cacheMarks);
  const of = (key: RawPieceKey) => values.filter((_, i) => input.parts[i]?.kind === KIND_OF[key]);
  const layout = input.layout;
  if (!layout) {
    // No layout to follow: the order Claude Code sends.
    const { model, ...rest } = input.params;
    const system = of('system');
    const tools = of('tools');
    return {
      ...(model !== undefined ? { model } : {}),
      messages: of('messages'),
      ...(system.length > 0 ? { system } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...rest,
    };
  }
  const out: Record<string, unknown> = {};
  const pieces = new Set<string>(layout.pieces);
  for (const key of layout.keys) {
    if (pieces.has(key)) {
      const list = of(key as RawPieceKey);
      put(out, key, key === 'system' && layout.systemString ? (list[0] ?? '') : list);
    } else if (Object.hasOwn(input.params, key)) put(out, key, input.params[key]);
  }
  return out;
}

/**
 * The content blocks of a captured response (`{ content: [...] }`): what goes back to the model
 * as the assistant message of the next request. Empty when the response has another shape.
 */
function responseContent(response: unknown): unknown[] {
  if (!plain(response)) return [];
  return Array.isArray(response.content) ? response.content : [];
}

/** The model's text in a captured response: its `text` blocks, joined. */
export function rawResponseText(response: unknown): string {
  return responseContent(response)
    .map((b) => (plain(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter((t) => t.length > 0)
    .join('\n\n');
}

/** The JSON of a captured response's content blocks (null when it has none). */
export function rawResponseContentJson(response: unknown): string | null {
  const content = responseContent(response);
  return content.length > 0 ? JSON.stringify(content) : null;
}

/** A line of a response shorter than this is not looked for in the summary. */
const SUMMARY_LINE_MIN = 16;
/**
 * How much is compared (the cost is lines × summary length): the first characters and lines of
 * a response, against the first characters of the summary. A summary is a few KB; the caps are
 * there so that a response near the file limit cannot stall the commit that links it.
 */
export const SUMMARY_MATCH_CHARS: number = 256 * 1024;
export const SUMMARY_MATCH_LINES: number = 2000;
export const SUMMARY_MATCH_SUMMARY_CHARS: number = 1024 * 1024;

/**
 * How much of a response's text is in the transcript's summary record: the total length of
 * its lines (of some length) found there. Claude Code does not copy the model's text as it
 * is: it drops the `<analysis>` part, rewrites the `<summary>` tags and puts its own words
 * around the rest, so the text as a whole is not in the record, but its lines are.
 */
export function summaryOverlap(responseText: string, summary: string): number {
  const hay =
    summary.length > SUMMARY_MATCH_SUMMARY_CHARS
      ? summary.slice(0, SUMMARY_MATCH_SUMMARY_CHARS)
      : summary;
  const lines = responseText.slice(0, SUMMARY_MATCH_CHARS).split('\n', SUMMARY_MATCH_LINES);
  let n = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length >= SUMMARY_LINE_MIN && hay.includes(line)) n += line.length;
  }
  return n;
}

/**
 * Which of the compaction calls of one compaction produced its summary (design.md §4.4): a
 * compaction can make more than one `compact` call (a first one that returns next to nothing,
 * then the real one). The summary call is the one most of whose text is found in the summary
 * record of the transcript (`summaryOverlap`; a text of a few characters does not count: it is
 * in any summary); when none is (or the summary is not known), the longest response; when no
 * response is there to read, the last call. `calls` are in time order.
 */
export function pickSummaryCall<T>(
  calls: readonly { id: T; text: string | null }[],
  summary: string | null,
): T | null {
  type Call = { id: T; text: string | null };
  const read = calls.filter((c) => c.text !== null && c.text.trim().length > 0);
  if (read.length === 0) return calls.at(-1)?.id ?? null;
  const best = (xs: readonly Call[], rank: (c: Call) => number): Call =>
    xs.reduce((a, c) => (rank(c) >= rank(a) ? c : a));
  if (summary !== null) {
    // Each response is compared once.
    const overlap = new Map(read.map((c) => [c, summaryOverlap(c.text as string, summary)]));
    const found = read.filter((c) => (overlap.get(c) ?? 0) > 0);
    if (found.length > 0) return best(found, (c) => overlap.get(c) ?? 0).id;
  }
  return best(read, (c) => (c.text as string).length).id;
}
