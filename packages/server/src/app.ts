/**
 * Hono application (design.md §6). Read-only: every route goes through QueryRepository /
 * BlobStore on the read connection. JSON responses pass through the privacy filter.
 */
import {
  type AgentKind,
  type ApiError,
  type CleanupReminder,
  compactionId,
  fileRootSessionId,
  InvalidIdError,
  parseEntityIdOf,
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
  StorageError,
} from '@agent-observer/storage';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { redactValues, scrubPrivate, searchRevealsPrivate } from './privacy';
import type { EventHub, StreamFrame } from './sse';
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
  /** Live updates for `/api/stream` (design.md §5.5); omitted → 501. */
  events?: EventHub;
  /** Claude cleanup reminder for `/api/cleanup` (design.md §5.6); omitted → 501. */
  cleanup?: () => Promise<CleanupReminder>;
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

type Status = 200 | 400 | 403 | 404 | 500 | 501 | 503;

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

  // Full-text search with filters and keyset pagination (design.md §6).
  app.get('/api/search', async (c) => {
    const q = c.req.query('q')?.trim() ?? '';
    if (!q) throw new BadRequest('q is required');
    const filter: SearchFilter = filterOf(c);
    const session = c.req.query('session');
    if (session) filter.sessionId = toSessionId(session);
    const kind = c.req.query('kind');
    if (kind) {
      if (kind !== 'block' && kind !== 'tool_call') throw new BadRequest(`unknown kind ${kind}`);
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
            // Payloads carry ids and counts only; masked like every response all the same
            // (values re-read at most once a second; none known → the stream ends).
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
