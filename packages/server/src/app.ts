/**
 * Hono application (design.md §6). Read-only: every route goes through QueryRepository /
 * BlobStore on the read connection. JSON responses pass through the privacy filter.
 */
import {
  type AgentKind,
  type ApiError,
  compactionId,
  fileRootSessionId,
  InvalidIdError,
  parseEntityIdOf,
  type SearchHit,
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
  StorageError,
} from '@agent-observer/storage';
import { type Context, Hono } from 'hono';
import { containsPrivateValue, redactValues, scrubPrivate } from './privacy';
import { staticHandler } from './static';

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
}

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

type Status = 200 | 400 | 403 | 404 | 500 | 501;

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
  app.use('/api/*', async (c, next) => {
    try {
      const learned = await query.privateValues();
      const extra = deps.extraPrivateValues?.() ?? [];
      cachedValues = extra.length > 0 ? [...new Set([...learned, ...extra])] : learned;
    } catch {
      // Keep the last known set; with none loaded yet, fail closed rather than serve unmasked.
      if (cachedValues === null) {
        c.header('cache-control', 'no-store');
        return c.json(
          { error: { code: 'internal', message: 'privacy filter unavailable' } } satisfies ApiError,
          500,
        );
      }
    }
    c.set(MASK as never, cachedValues as never);
    await next();
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
  });

  app.get('/api/status', (c) => json(c, { ok: true, ...((deps.status?.() as object) ?? {}) }));

  app.get('/api/sessions', async (c) => {
    const filter = filterOf(c);
    const limit = Math.min(int(c.req.query('limit'), 'limit', 100), 500);
    const q = c.req.query('q')?.trim();
    if (q) {
      // Searching for (part of) an account value would reveal where it occurs even with masked
      // snippets, so such queries return nothing.
      const lq = q.toLowerCase();
      const values = masked(c);
      if (
        containsPrivateValue(q, values) ||
        (lq.length >= 4 && values.some((v) => v.toLowerCase().includes(lq)))
      ) {
        return json(c, { sessions: [], nextCursor: null, hits: [] } satisfies SessionListResponse);
      }
      const found: SearchHit[] = await query.searchSessions(q, filter, { limit });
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
    const text = await query.getRaw(ref);
    if (text === null) throw new NotFoundError('raw record', `${ref.fileId}@${ref.offset}`);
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

  app.get('/api/stream', (c) =>
    fail(c, 501, 'not_implemented', 'live updates over SSE land in M4; poll the REST endpoints'),
  );

  app.all('/api/*', (c) => fail(c, 404, 'not_found', `no route ${c.req.method} ${c.req.path}`));

  if (deps.webDir) app.get('*', staticHandler(deps.webDir));
  return app;
}
