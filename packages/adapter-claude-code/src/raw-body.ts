import {
  isRawJson,
  type RawCacheMark,
  type RawPieceKey,
  type RawRequestLayout,
} from '@agent-observer/model';

/**
 * Raw API bodies written by Claude Code with `OTEL_LOG_RAW_API_BODIES=file:<dir>` (design.md
 * §4.4). The mechanism is undocumented and may change between Claude Code versions, so nothing
 * here insists on a shape: what is recognised is taken apart, what is not is kept as it is.
 *
 * Pure functions: JSON in, pieces out (the source layer reads the files, ingest stores them).
 */
/** One line of `<dir>/index.jsonl`: which files hold the request and response of one call. */
export interface RawIndexEntry {
  sessionId: string;
  requestId: string;
  messageId?: string;
  messageUuid?: string;
  querySource: string;
  model?: string;
  /** Epoch ms of `timestamp` (0 when absent or unreadable). */
  at: number;
  requestFile?: string;
  responseFile?: string;
  /** Fields this version does not know, kept as they came. */
  extra?: Record<string, unknown>;
}

const INDEX_KEYS = new Set([
  'timestamp',
  'session_id',
  'query_source',
  'model',
  'request_id',
  'message_id',
  'message_uuid',
  'request_file',
  'response_file',
]);

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : undefined;

/** Null when the line is not an index entry (no session or request id). */
export function parseRawIndexLine(json: unknown): RawIndexEntry | null {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  const sessionId = str(o.session_id);
  const requestId = str(o.request_id);
  if (!sessionId || !requestId) return null;
  const at = Date.parse(str(o.timestamp) ?? '');
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!INDEX_KEYS.has(k)) extra[k] = v;
  const opt = <K extends string>(k: K, v: string | undefined) =>
    (v === undefined ? {} : { [k]: v }) as { [P in K]?: string };
  return {
    sessionId,
    requestId,
    querySource: str(o.query_source) ?? 'unknown',
    at: Number.isFinite(at) ? at : 0,
    ...opt('messageId', str(o.message_id)),
    ...opt('messageUuid', str(o.message_uuid)),
    ...opt('model', str(o.model)),
    ...opt('requestFile', str(o.request_file)),
    ...opt('responseFile', str(o.response_file)),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !isRawJson(v);

/**
 * A copy of block `v` without its `cache_control` marker, and the same for the blocks of its
 * `content` list (messages, tool results); each marker found is reported with where it was.
 * Only those places: a key of that name anywhere else (a tool's input or schema) is content.
 */
function withoutCacheControl(
  v: unknown,
  path: (string | number)[],
  found: (path: (string | number)[], value: unknown, index: number) => void,
): unknown {
  if (!plain(v)) return v;
  const out: [string, unknown][] = [];
  for (const [i, [k, x]] of Object.entries(v).entries()) {
    if (k === 'cache_control') found(path, x, i);
    else if (k === 'content' && Array.isArray(x))
      out.push([k, x.map((b, n) => withoutCacheControl(b, [...path, 'content', n], found))]);
    else out.push([k, x]);
  }
  return Object.fromEntries(out);
}

/** A piece of a request body: stored once per distinct content. */
export interface RawRequestPart {
  kind: 'system' | 'tool' | 'message';
  role?: string;
  name?: string;
  /** The piece's JSON. */
  json: string;
}

export interface SplitRawRequest {
  /**
   * The request without the keys stored as pieces and without `metadata.user_id` (device,
   * account and session ids: learned as private values, never stored). A `metadata` that held
   * nothing else stays as `{}`: the request did send the key.
   */
  params: Record<string, unknown>;
  /** The request's top-level keys in order and which of them are pieces (to put it back). */
  layout: RawRequestLayout;
  /**
   * system blocks, then tools, then messages, each in request order, without their
   * `cache_control` markers (see `cacheMarks`).
   */
  parts: RawRequestPart[];
  /**
   * Where the `cache_control` markers were. Claude Code moves the marker to the newest block on
   * every request, so a piece that is otherwise identical would differ from one request to the
   * next and never be shared; the markers are taken out of the pieces and kept here, by piece
   * index, path inside it and position among its keys, so the request can be put back exactly.
   */
  cacheMarks: RawCacheMark[];
  /** `thread`: `create` carries the whole context, `continue` only what is new since
   * `previousMessageId`. Absent on calls outside a thread (e.g. the compaction call). */
  thread?: { type: string; previousMessageId?: string };
  /** Account values found in the body (masked wherever anything is shown). */
  privateValues: string[];
  /**
   * The text of the last `user` message: for a `compact` call, the compaction instruction
   * (whatever follows it in other roles is not part of it).
   */
  lastUserText: string | null;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Account values of `metadata.user_id` (a JSON object in newer versions, one string before). */
function accountValues(userId: unknown, sessionId: string | undefined): string[] {
  const out = new Set<string>();
  const session = sessionId?.toLowerCase();
  const take = (v: unknown) => {
    if (typeof v === 'string' && v.length >= 8 && v.toLowerCase() !== session) out.add(v);
  };
  const fields = (o: unknown): boolean => {
    if (!plain(o)) return false;
    for (const [k, v] of Object.entries(o)) if (k !== 'session_id') take(v);
    return true;
  };
  // The object itself (not seen so far, but nothing says it must be a string).
  if (fields(userId)) return [...out];
  if (typeof userId !== 'string' || userId.length === 0) return [];
  try {
    if (fields(JSON.parse(userId))) return [...out];
  } catch {
    // the older form: user_<hash>_account_<uuid>_session_<uuid>
  }
  for (const m of userId.matchAll(UUID)) take(m[0]);
  for (const m of userId.matchAll(/[0-9a-f]{32,}/gi)) take(m[0]);
  return [...out];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) =>
      b !== null && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : '',
    )
    .filter(Boolean)
    .join('\n\n');
}

/** Takes a request body apart; null when it is not a JSON object. */
export function splitRawRequest(body: unknown, sessionId?: string): SplitRawRequest | null {
  if (!plain(body)) return null;
  const parts: RawRequestPart[] = [];
  const cacheMarks: RawCacheMark[] = [];
  /** The piece's JSON without its cache markers (recorded under the piece's index). */
  const piece = (v: unknown): string => {
    const part = parts.length;
    return JSON.stringify(
      withoutCacheControl(v, [], (path, value, index) =>
        cacheMarks.push({ part, path, value, index }),
      ),
    );
  };
  const pieces: RawPieceKey[] = [];
  let systemString = false;
  const params: [string, unknown][] = [];
  let lastUserText: string | null = null;
  let userId: unknown;
  // Pieces are stored system, tools, messages whatever the order of the keys (the layout has
  // that); a key of one of these names with any other shape stays a parameter as it is.
  const system = body.system;
  if (typeof system === 'string') {
    parts.push({ kind: 'system', json: JSON.stringify(system) });
    pieces.push('system');
    systemString = true;
  } else if (Array.isArray(system)) {
    for (const b of system) parts.push({ kind: 'system', json: piece(b) });
    pieces.push('system');
  }
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      const name = plain(t) ? str(t.name) : undefined;
      parts.push({ kind: 'tool', json: piece(t), ...(name ? { name } : {}) });
    }
    pieces.push('tools');
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      const role = plain(m) ? str(m.role) : undefined;
      parts.push({ kind: 'message', json: piece(m), ...(role ? { role } : {}) });
      if (role === 'user') lastUserText = textOf((m as { content?: unknown }).content) || null;
    }
    pieces.push('messages');
  }
  for (const [k, v] of Object.entries(body)) {
    if ((pieces as string[]).includes(k)) continue;
    if (k === 'metadata' && plain(v)) {
      userId = v.user_id;
      params.push([k, Object.fromEntries(Object.entries(v).filter(([x]) => x !== 'user_id'))]);
    } else params.push([k, v]);
  }
  const th = plain(body.thread) ? body.thread : null;
  const type = th ? str(th.type) : undefined;
  const prev = th ? str(th.previous_message_id) : undefined;
  return {
    params: Object.fromEntries(params),
    layout: { keys: Object.keys(body), pieces, ...(systemString ? { systemString } : {}) },
    parts,
    cacheMarks,
    ...(type ? { thread: { type, ...(prev ? { previousMessageId: prev } : {}) } } : {}),
    privateValues: accountValues(userId, sessionId),
    lastUserText,
  };
}
