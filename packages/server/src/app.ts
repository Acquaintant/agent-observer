/**
 * Hono application (design.md §6). Every GET route is read-only: it goes through
 * QueryRepository / BlobStore on the read connection. The only routes that make the server do
 * something are `POST /api/ingest/*` (scan now, switch the ingest mode, import files): they sit
 * behind a guard that a page from another origin cannot pass, and import also needs the server
 * token (`server-token.ts`). JSON responses pass through the privacy filter.
 */
import { isAbsolute } from 'node:path';
import {
  type AgentKind,
  type ApiError,
  type CleanupReminder,
  compactionId,
  fileRootSessionId,
  type ImportReport,
  type IngestJobResponse,
  type IngestMode,
  InvalidIdError,
  parseEntityIdOf,
  type RawBodiesStatus,
  type SearchFilter,
  type SearchHit,
  type SearchResponse,
  type SessionFilter,
  type SessionId,
  type SessionListResponse,
  type SessionStatus,
  type SessionSummary,
  sessionCursor,
  type TurnId,
  toSessionId,
} from '@agent-observer/model';
import {
  type BlobStore,
  InvalidArgumentError,
  NotFoundError,
  type QueryRepository,
  type RawBodyTarget,
  SourceChangedError,
  StorageError,
} from '@agent-observer/storage';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { IngestBusyError } from './ingest-control';
import { redactValues, scrubPrivate, searchRevealsPrivate } from './privacy';
import { tokenMatches } from './server-token';
import type { EventHub, StreamFrame } from './sse';
import { staticHandler } from './static';
import { WriterLockError } from './writer-lock';

export interface AppDeps {
  query: QueryRepository;
  blobs: BlobStore;
  /** Ingest / server status for `/api/status`. */
  status?: () => unknown;
  /** Built web UI to serve at `/`; omitted in tests and `vite dev`. */
  webDir?: string;
  /**
   * Accepted `Host` header values (DNS-rebinding guard, design.md §6), e.g.
   * `['127.0.0.1:3090', 'localhost:3090']`; read per request because the port is known only
   * after listening. Omitted → no check (tests calling `app.request`).
   */
  allowedHosts?: () => readonly string[];
  /**
   * Account values masked in addition to the store's (`privacy.extraValues`, account sources;
   * design.md §6). Read per request; never served.
   */
  extraPrivateValues?: () => readonly string[];
  /** Live updates for `/api/stream` (design.md §5.5); omitted → 501. */
  events?: EventHub;
  /** `/api/raw-bodies/status` (design.md §7 setup page); omitted → 501. */
  rawBodies?: () => Promise<RawBodiesStatus>;
  /** Claude cleanup reminder for `/api/cleanup` (design.md §5.6); omitted → 501. */
  cleanup?: () => Promise<CleanupReminder>;
  /**
   * The mutating routes (design.md §5.4 step 8, §6); omitted → 501. `scan` / `import` start a
   * job and return at once; they throw `WriterLockError` / `IngestBusyError` (answered 409).
   */
  ingest?: {
    scan(): IngestJobResponse;
    import(paths: string[], agent?: AgentKind): IngestJobResponse;
    /** The full report of a finished import job, or null when it is not kept (any more). */
    importReport(id: number): ImportReport | null;
    setMode(mode: IngestMode): Promise<IngestMode>;
    /** Bearer token the import routes require (`server-token.ts`). */
    token: string;
  };
}

/**
 * What `/api/raw` says when it has no record to show (design.md §5.3, §6); the page shows these
 * as they are. 404: not a record this store read, or its source is gone with no archive.
 */
export const RAW_UNAVAILABLE: string =
  '原始记录不可用：源文件已删除（或已被清理），或者这不是一条已导入的记录';
/** 409: the source file is there but changed since the last import. */
export const RAW_CHANGED: string = '源文件在上次导入之后有变化，下一次扫描后可以查看原始记录';

/** Custom header every mutating request must carry (a cross-origin page cannot set it). */
export const MUTATION_HEADER: string = 'x-agent-observer';
/** Largest body of a mutating request. */
const MAX_BODY_BYTES = 256 * 1024;
/** Bytes past the limit that are still read (and dropped) before the connection is given up. */
const MAX_BODY_DRAIN = 1024 * 1024;
/** Most paths one import request names. */
const MAX_IMPORT_PATHS = 1000;

/** `Host` values a server listening on `port` accepts. */
export function loopbackHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

const AGENTS: readonly AgentKind[] = ['claude-code', 'codex'];
const STATUSES: readonly SessionStatus[] = ['live', 'idle', 'ended', 'source_missing', 'pruned'];

/** Sessions scanned to resolve search hits (`q=`). */
const SEARCH_SCAN = 10_000;

class BadRequest extends Error {}
class NotImplemented extends Error {}
class PayloadTooLarge extends Error {
  /** The body was not read to its end: the connection cannot be reused. */
  readonly close: boolean;
  constructor(message: string, close = false) {
    super(message);
    this.close = close;
  }
}
class Unauthorized extends Error {}

type Status = 200 | 202 | 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 500 | 501 | 503;

/**
 * Account values learned by ingest (design.md §6), refreshed per request. Every JSON response
 * drops private keys and masks these values in every string; text blobs and raw records too.
 */
const MASK = 'private-values';

function masked(c: Context): readonly string[] {
  return (c.get(MASK) as readonly string[] | undefined) ?? [];
}

function json(c: Context, value: unknown, status: Status = 200): Response {
  // Identifier fields are masked for whole account values only, so ids and links keep working.
  return c.json(scrubPrivate(value, masked(c), { keepIds: true }) as object, status);
}

function fail(c: Context, status: Exclude<Status, 200>, code: string, message: string): Response {
  return json(c, { error: { code, message } } satisfies ApiError, status);
}

function int(v: string | undefined, name: string, def?: number): number {
  if (v === undefined || v === '') {
    if (def === undefined) throw new BadRequest(`missing ${name}`);
    return def;
  }
  const n = /^\d{1,15}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0)
    throw new BadRequest(`${name} must be a non-negative integer`);
  return n;
}

function sessionParam(c: Context): SessionId {
  // Hono has already decoded the path parameter.
  return toSessionId(c.req.param('id') ?? '');
}

function filterOf(c: Context): SessionFilter {
  const agent = c.req.query('agent');
  const cwd = c.req.query('cwd');
  const status = c.req.query('status');
  const roots = c.req.query('roots');
  const f: SessionFilter = {};
  if (agent) {
    if (!AGENTS.includes(agent as AgentKind)) throw new BadRequest(`unknown agent ${agent}`);
    f.agent = agent as AgentKind;
  }
  if (cwd) f.cwd = cwd;
  if (status) {
    const list = status.split(',').filter(Boolean);
    for (const s of list)
      if (!STATUSES.includes(s as SessionStatus)) throw new BadRequest(`unknown status ${s}`);
    f.status = list as SessionStatus[];
  }
  if (roots === 'false' || roots === '0') f.rootsOnly = false;
  return f;
}

function epochParam(c: Context, name: string): number | undefined {
  const v = c.req.query(name);
  if (v === undefined || v === '') return undefined;
  return int(v, name);
}

/** Frames buffered per SSE client before it is sent one `resync` instead (design.md §5.5). */
export const SSE_QUEUE_MAX = 256;

function isText(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function createApp(deps: AppDeps): Hono {
  const { query, blobs } = deps;
  const app = new Hono();

  app.onError((err, c) => {
    if (
      err instanceof BadRequest ||
      err instanceof InvalidIdError ||
      err instanceof InvalidArgumentError
    )
      return fail(c, 400, 'bad_request', err.message);
    if (err instanceof NotFoundError) return fail(c, 404, 'not_found', err.message);
    if (err instanceof PayloadTooLarge) {
      if (err.close) c.header('connection', 'close');
      return fail(c, 413, 'too_large', err.message);
    }
    if (err instanceof Unauthorized) return fail(c, 401, 'unauthorized', err.message);
    if (err instanceof SourceChangedError) return fail(c, 409, 'source_changed', RAW_CHANGED);
    // The writer lock is held by another process, or a job is already running (§5.4 step 8).
    if (err instanceof WriterLockError) return fail(c, 409, 'writer_locked', err.message);
    if (err instanceof IngestBusyError) return fail(c, 409, 'busy', err.message);
    if (
      err instanceof NotImplemented ||
      (err instanceof StorageError && /not implemented/i.test(err.message))
    ) {
      return fail(c, 501, 'not_implemented', err.message);
    }
    return fail(c, 500, 'internal', err instanceof Error ? err.message : String(err));
  });

  if (deps.allowedHosts) {
    const allowed = deps.allowedHosts;
    app.use('*', async (c, next) => {
      const host = c.req.header('host')?.toLowerCase();
      if (!host || !allowed().includes(host)) {
        return fail(c, 403, 'forbidden_host', 'requests must address 127.0.0.1 or localhost');
      }
      await next();
    });
  }

  let cachedValues: readonly string[] | null = null;
  let loadedAt = 0;
  /** Learned + extra account values; keeps the last good set when the read fails. */
  const loadMask = async (maxAgeMs = 0): Promise<readonly string[] | null> => {
    if (cachedValues !== null && Date.now() - loadedAt < maxAgeMs) return cachedValues;
    try {
      const learned = await query.privateValues();
      const extra = deps.extraPrivateValues?.() ?? [];
      cachedValues = extra.length > 0 ? [...new Set([...learned, ...extra])] : learned;
      loadedAt = Date.now();
    } catch {
      // Keep the last known set; with none loaded yet, fail closed rather than serve unmasked.
    }
    return cachedValues;
  };
  app.use('/api/*', async (c, next) => {
    const values = await loadMask();
    if (values === null) {
      c.header('cache-control', 'no-store');
      return c.json(
        { error: { code: 'internal', message: 'privacy filter unavailable' } } satisfies ApiError,
        500,
      );
    }
    c.set(MASK as never, values as never);
    await next();
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
  });

  // The only routes that change anything (design.md §6). Every other route is a GET, which a
  // page from another site may fire but which does nothing; these must not be reachable from
  // one. A cross-origin page can send a "simple" POST without asking, so each condition below
  // is one such a request cannot meet: a JSON content type and a custom header both need a CORS
  // preflight, and this server never answers one (it sends no CORS header at all).
  app.use('/api/ingest/*', async (c, next) => {
    if (c.req.method !== 'POST') {
      c.header('allow', 'POST');
      return fail(c, 405, 'method_not_allowed', `${c.req.path} only accepts POST`);
    }
    // Browsers say where a request comes from; other clients (the CLI) send neither header.
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none')
      return fail(c, 403, 'cross_site', 'cross-site requests are not accepted');
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      const own = deps.allowedHosts
        ? deps.allowedHosts().map((h) => `http://${h}`)
        : [`http://${c.req.header('host') ?? ''}`];
      if (!own.includes(origin.toLowerCase()))
        return fail(c, 403, 'cross_origin', 'requests from another origin are not accepted');
    }
    if (c.req.header(MUTATION_HEADER) !== '1')
      return fail(c, 403, 'missing_header', `the ${MUTATION_HEADER}: 1 header is required`);
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json')
      return fail(c, 415, 'unsupported_media_type', 'content-type must be application/json');
    await next();
  });

  /**
   * The JSON body of a mutating request (an object; empty body = {}). At most `MAX_BODY_BYTES`
   * are taken off the wire: a larger `content-length` is refused before anything is read, and a
   * body without one (chunked) is read piece by piece and dropped at the limit.
   */
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const declared = c.req.header('content-length');
    if (declared !== undefined && !(Number(declared) <= MAX_BODY_BYTES))
      throw new PayloadTooLarge('request body too large', true);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = c.req.raw.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_BYTES + MAX_BODY_DRAIN) {
        // Still coming: the 413 goes out with `connection: close` and the rest is never read
        // (a client still sending may see the connection reset instead of the answer).
        reader.releaseLock();
        throw new PayloadTooLarge('request body too large', true);
      }
      // Past the limit nothing is kept; a little more is read and dropped, so that a body
      // which ends soon gets a clean 413.
      if (size <= MAX_BODY_BYTES) chunks.push(value);
    }
    if (size > MAX_BODY_BYTES) throw new PayloadTooLarge('request body too large');
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '') return {};
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new BadRequest('the body is not valid JSON');
    }
    if (v === null || typeof v !== 'object' || Array.isArray(v))
      throw new BadRequest('the body must be a JSON object');
    return v as Record<string, unknown>;
  };
  /**
   * Import only (design.md §6): the caller must present the server token, i.e. be able to read
   * the user's own files. Checked before the body is read and before any path is looked at, so
   * a caller without it learns nothing about the file system.
   */
  const authorize = (c: Context): void => {
    const m = /^Bearer ([0-9a-f]{1,128})$/.exec(c.req.header('authorization') ?? '');
    if (!tokenMatches(ingest().token, m?.[1]))
      throw new Unauthorized('the import token is required (authorization: Bearer <token>)');
  };
  const ingest = () => {
    if (!deps.ingest) throw new NotImplemented('ingest control is not available in this server');
    return deps.ingest;
  };

  // Scan now (design.md §5.4 step 8): 202 at once; progress and the result follow on the SSE
  // `progress` event and in `/api/status`.
  app.post('/api/ingest/scan', async (c) => {
    await body(c);
    return json(c, ingest().scan(), 202);
  });

  app.post('/api/ingest/mode', async (c) => {
    const { mode } = await body(c);
    if (mode !== 'live' && mode !== 'manual')
      throw new BadRequest('mode must be "live" or "manual"');
    return json(c, { mode: await ingest().setMode(mode) });
  });

  // Import session files from anywhere on this machine. Only names go in and only counts and
  // per-file statuses come out: the files are read by the ingest writer, which opens nothing
  // but regular `.jsonl` / `.jsonl.zst` files (`collectImportFiles`) and, next to a subagent
  // transcript named `agent-<id>.jsonl`, its `agent-<id>.meta.json`.
  app.post('/api/ingest/import', async (c) => {
    authorize(c);
    const { paths, agent } = await body(c);
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_IMPORT_PATHS)
      throw new BadRequest(`paths must be an array of 1 to ${MAX_IMPORT_PATHS} absolute paths`);
    for (const p of paths) {
      if (typeof p !== 'string' || p.includes('\0') || !isAbsolute(p))
        throw new BadRequest('every path must be an absolute path');
    }
    if (agent !== undefined && !AGENTS.includes(agent as AgentKind))
      throw new BadRequest(`unknown agent ${String(agent)}`);
    return json(c, ingest().import(paths as string[], agent as AgentKind | undefined), 202);
  });

  // The full per-file report of a finished import (the job state keeps a bounded part of it).
  app.post('/api/ingest/import/report', async (c) => {
    authorize(c);
    const { id } = await body(c);
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new BadRequest('id is required');
    const report = ingest().importReport(id);
    if (!report) throw new NotFoundError('import report', String(id));
    return json(c, report);
  });

  app.get('/api/status', (c) => json(c, { ok: true, ...((deps.status?.() as object) ?? {}) }));

  app.get('/api/sessions', async (c) => {
    const filter = filterOf(c);
    const limit = Math.min(int(c.req.query('limit'), 'limit', 100), 500);
    const q = c.req.query('q')?.trim();
    if (q) {
      // A query naming an account value returns nothing; pieces of one find nothing either,
      // since the store matches the masked text (design.md §6).
      if (searchRevealsPrivate(q, masked(c))) {
        return json(c, { sessions: [], nextCursor: null, hits: [] } satisfies SessionListResponse);
      }
      const found: SearchHit[] = await query.searchSessions(
        q,
        { ...filter, privateValues: masked(c) },
        { limit },
      );
      const want = new Set(found.map((h) => h.sessionId));
      // Page through the (filtered) sessions until every hit's session is found; capped at
      // SEARCH_SCAN sessions, hits beyond it are dropped so none points at a missing session.
      const sessions: SessionSummary[] = [];
      let cursor: string | undefined;
      for (let scanned = 0; want.size > 0 && scanned < SEARCH_SCAN; scanned += 500) {
        const page = await query.listSessions(
          { ...filter, rootsOnly: false },
          { limit: 500, ...(cursor ? { cursor } : {}) },
        );
        for (const s of page) {
          if (want.delete(s.id)) sessions.push(s);
        }
        const last = page.at(-1);
        if (page.length < 500 || !last) break;
        cursor = sessionCursor(last);
      }
      const kept = new Set(sessions.map((s) => s.id));
      const hits = found.filter((h) => kept.has(h.sessionId));
      return json(c, { sessions, nextCursor: null, hits } satisfies SessionListResponse);
    }
    const cursor = c.req.query('cursor');
    const sessions: SessionSummary[] = await query.listSessions(filter, {
      limit,
      ...(cursor ? { cursor } : {}),
    });
    const last = sessions.at(-1);
    const nextCursor = sessions.length === limit && last ? sessionCursor(last) : null;
    return json(c, { sessions, nextCursor } satisfies SessionListResponse);
  });

  app.get('/api/sessions/:id/tree', async (c) => {
    const id = sessionParam(c);
    const tree = await query.getSessionTree(fileRootSessionId(id));
    if (tree.length === 0) throw new NotFoundError('session', id);
    return json(c, tree);
  });

  app.get('/api/sessions/:id/turns', async (c) => json(c, await query.getTurns(sessionParam(c))));

  app.get('/api/sessions/:id/curve', async (c) =>
    json(c, await query.getContextCurve(sessionParam(c))),
  );

  app.get('/api/sessions/:id/context', async (c) => {
    const id = sessionParam(c);
    return json(c, await query.getContextAt(id, int(c.req.query('step'), 'step')));
  });

  app.get('/api/turns/:id', async (c) => {
    const raw = c.req.param('id');
    if (!parseEntityIdOf(raw, 'turn')) throw new BadRequest(`not a turn id: ${raw}`);
    return json(c, await query.getTurnDetail(raw as TurnId));
  });

  app.get('/api/compactions/:id', async (c) => {
    const raw = c.req.param('id');
    const id = parseEntityIdOf(raw, 'compaction');
    if (!id) throw new BadRequest(`not a compaction id: ${raw}`);
    return json(c, await query.getCompaction(compactionId(id.sessionId, id.seq)));
  });

  app.get('/api/headers/diff', async (c) => {
    const a = c.req.query('a');
    const b = c.req.query('b');
    if (!a || !b) throw new BadRequest('a and b are required');
    return json(c, await query.diffRequestHeaders(a, b));
  });

  app.get('/api/headers/:id', async (c) =>
    json(c, await query.getRequestHeader(c.req.param('id'))),
  );

  // Raw API bodies of Claude Code (design.md §4.4, §6): what was sent for a step or for a
  // compaction, and what came back. Read-only, masked like everything else (the pieces
  // themselves are blobs, served by the route below).
  const stepTarget = (c: Context) => ({
    sessionId: sessionParam(c),
    stepSeq: int(c.req.param('seq'), 'seq'),
  });
  const compactionTarget = (c: Context) => {
    const raw = c.req.param('id') ?? '';
    const id = parseEntityIdOf(raw, 'compaction');
    if (!id) throw new BadRequest(`not a compaction id: ${raw}`);
    // A compaction can have several calls: `?call=<request id>` names one (default: the one
    // that produced the summary).
    const call = c.req.query('call');
    if (call !== undefined && !/^[A-Za-z0-9_.-]{1,200}$/.test(call))
      throw new BadRequest('call must be a request id');
    return {
      sessionId: id.sessionId,
      compactionSeq: id.seq,
      ...(call !== undefined ? { requestId: call } : {}),
    };
  };
  const whole = async (c: Context, target: RawBodyTarget) => {
    const which = c.req.param('which');
    if (which !== 'request' && which !== 'response') throw new BadRequest('request or response');
    const value = await query.getRawBodyJson(target, which);
    if (value === null) return fail(c, 404, 'not_found', `no raw ${which} for this target`);
    return json(c, { json: value });
  };
  app.get('/api/sessions/:id/steps/:seq/raw-body', async (c) =>
    json(c, await query.getRawBody(stepTarget(c))),
  );
  app.get('/api/sessions/:id/steps/:seq/raw-body/:which', (c) => whole(c, stepTarget(c)));
  app.get('/api/compactions/:id/raw-body', async (c) =>
    json(c, await query.getRawBody(compactionTarget(c))),
  );
  app.get('/api/compactions/:id/raw-body/:which', (c) => whole(c, compactionTarget(c)));
  app.get('/api/raw-bodies/status', async (c) => {
    if (!deps.rawBodies) throw new NotImplemented('no raw-bodies status in this server');
    return json(c, await deps.rawBodies());
  });

  app.get('/api/blobs/:ref', async (c) => {
    const ref = c.req.param('ref');
    if (!/^[0-9a-f]{64}$/i.test(ref)) throw new BadRequest('blob ref must be a sha256 hex digest');
    let bytes = await blobs.get(ref.toLowerCase());
    const text = isText(bytes);
    if (masked(c).length > 0) {
      // UTF-8 text is masked as text; anything else (other encodings, binary) through a
      // byte-preserving latin1 view, which still catches the ASCII forms of the values.
      const enc: BufferEncoding = text ? 'utf8' : 'latin1';
      const s = Buffer.from(bytes).toString(enc);
      const m = redactValues(s, masked(c));
      if (m !== s) bytes = new Uint8Array(Buffer.from(m, enc));
    }
    return new Response(bytes, {
      headers: {
        'content-type': text ? 'text/plain; charset=utf-8' : 'application/octet-stream',
        'content-length': String(bytes.length),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
      },
    });
  });

  app.get('/api/raw', async (c) => {
    const ref = {
      fileId: int(c.req.query('file'), 'file'),
      offset: int(c.req.query('offset'), 'offset'),
      len: int(c.req.query('len'), 'len'),
      line: int(c.req.query('line'), 'line', 0),
    };
    if (ref.len > 64 * 1024 * 1024) throw new BadRequest('len too large');
    // 409 `source_changed` (below, from `SourceChangedError`): the record is known and the file
    // is there, but it changed since the last import; a scan makes the record readable again.
    const text = await query.getRaw(ref);
    if (text === null) return fail(c, 404, 'not_found', RAW_UNAVAILABLE);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    // Only the filtered JSON is returned, never the unfiltered line text; account values are
    // also masked inside strings (e.g. the email rendered into a session_context attachment).
    return json(
      c,
      value === undefined ? { ref, json: null, unparsable: true } : { ref, json: value },
    );
  });

  // Full-text search with filters and keyset pagination (design.md §6).
  app.get('/api/search', async (c) => {
    const q = c.req.query('q')?.trim() ?? '';
    if (!q) throw new BadRequest('q is required');
    const filter: SearchFilter = filterOf(c);
    const session = c.req.query('session');
    if (session) filter.sessionId = toSessionId(session);
    const kind = c.req.query('kind');
    if (kind) {
      if (kind !== 'block' && kind !== 'tool_call' && kind !== 'compaction_prompt')
        throw new BadRequest(`unknown kind ${kind}`);
      filter.kind = kind;
    }
    const from = epochParam(c, 'from');
    const to = epochParam(c, 'to');
    if (from !== undefined) filter.from = from;
    if (to !== undefined) filter.to = to;
    const limit = Math.max(1, Math.min(int(c.req.query('limit'), 'limit', 50), 200));
    const cursor = c.req.query('cursor');
    if (searchRevealsPrivate(q, masked(c))) {
      return json(c, { hits: [], sessions: [], nextCursor: null } satisfies SearchResponse);
    }
    // Matched against the masked text: only what this response may show (design.md §6).
    const hits = await query.searchSessions(
      q,
      { ...filter, privateValues: masked(c) },
      { limit, ...(cursor ? { cursor } : {}) },
    );
    // The sessions the hits belong to, through their trees (no list scan).
    const want = new Set(hits.map((h) => h.sessionId));
    const sessions: SessionSummary[] = [];
    const roots = new Set([...want].map((id) => fileRootSessionId(id)));
    for (const root of roots) {
      for (const n of await query.getSessionTree(root)) {
        if (want.delete(n.session.id)) sessions.push(n.session);
      }
    }
    for (const id of want) {
      // A Codex sub-thread's tree is rooted elsewhere; its own id still finds it.
      const n = (await query.getSessionTree(id)).find((x) => x.session.id === id);
      if (n) sessions.push(n.session);
    }
    const last = hits.at(-1);
    return json(c, {
      hits,
      sessions,
      // A short page the store cut at its candidate budget still continues (design.md §6).
      nextCursor: hits.length === limit && last ? last.cursor : (hits.continueCursor ?? null),
    } satisfies SearchResponse);
  });

  app.get('/api/cleanup', async (c) => {
    if (!deps.cleanup) throw new NotImplemented('no cleanup reminder in this server');
    return json(c, await deps.cleanup());
  });

  // Live updates (design.md §5.5). `/api/events` is an alias.
  const stream = async (c: Context) => {
    const hub = deps.events;
    if (!hub) return fail(c, 501, 'not_implemented', 'live updates are not available');
    const header = c.req.header('last-event-id') ?? c.req.query('lastEventId');
    const last = header !== undefined && /^\d{1,15}$/.test(header) ? Number(header) : null;
    // Subscribe before the response starts, so a full hub answers 503 (design.md §5.5).
    const queue: StreamFrame[] = [];
    let wake: (() => void) | null = null;
    const unsubscribe = await hub.subscribe(last, (f) => {
      if (queue.length >= SSE_QUEUE_MAX) {
        // A client this far behind reloads instead of receiving every frame.
        queue.length = 0;
        queue.push({ event: 'resync', id: hub.head, data: { seq: hub.head } });
      } else queue.push(f);
      wake?.();
    });
    if (!unsubscribe) return fail(c, 503, 'unavailable', 'too many live update streams');
    return streamSSE(c, async (s) => {
      let done = false;
      const stop = () => {
        done = true;
        wake?.();
      };
      s.onAbort(stop);
      hub.whenClosed().then(stop);
      try {
        await s.write('retry: 2000\n\n');
        while (!done) {
          while (queue.length > 0 && !done) {
            const f = queue.shift() as StreamFrame;
            if (f.event === 'ping') {
              await s.write(': ping\n\n');
              continue;
            }
            // `change` / `resync` carry ids and counts only. `progress` also carries the path
            // of the file being read, the ingest mode and the requested job (for an import: the
            // counts and at most `IMPORT_JOB_FILES` paths with the reason they were not
            // imported). All of it is masked like every response (values re-read at most once
            // a second; none known → the stream ends).
            const values = await loadMask(1000);
            if (values === null) return;
            const data = JSON.stringify(scrubPrivate(f.data, values, { keepIds: true }));
            await s.write(
              `event: ${f.event}\n${'id' in f ? `id: ${f.id}\n` : ''}data: ${data}\n\n`,
            );
          }
          if (done) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      } finally {
        unsubscribe();
      }
    });
  };
  app.get('/api/stream', stream);
  app.get('/api/events', stream);

  app.all('/api/*', (c) => fail(c, 404, 'not_found', `no route ${c.req.method} ${c.req.path}`));

  if (deps.webDir) app.get('*', staticHandler(deps.webDir));
  return app;
}
