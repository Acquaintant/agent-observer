/**
 * Ingest modes, requested scans, explicit imports and the guards of the mutating routes
 * (design.md §5.4 step 8, §6). Temp homes with fixture copies only.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import type {
  ImportReport,
  IngestJobResponse,
  IngestJobState,
  SessionId,
} from '@agent-observer/model';
import { turnId } from '@agent-observer/model';
import { SourceChangedError } from '@agent-observer/storage';
import { dump } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, MUTATION_HEADER } from '../src/app';
import { type ConfigFile, type ResolvedConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import { IngestBusyError } from '../src/ingest-control';
import { runImport, runIngestOnce, runRebuild } from '../src/once';
import { type RunningServer, startServer } from '../src/serve';
import { readServerToken, serverTokenPath } from '../src/server-token';
import { acquireWriterLock, WriterLockError } from '../src/writer-lock';

const FIX = join(import.meta.dirname, '../../../fixtures');
const CODEX_DAY = 'codex/subagent-compaction/sessions/2026/10/20';
const CODEX_PARENT = 'rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl';
const CODEX_CHILD = 'rollout-2026-10-20T14-10-36-01a157ee-e427-78f2-bcd2-496f9f45080c.jsonl';
const CODEX_PARENT_ID = 'codex:01a15767-13f8-7172-b2bb-faba581deb17' as SessionId;
const CLAUDE_MAIN =
  'claude-code/compaction-full/project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl';
const CLAUDE_ID = 'claude:84210e8c-5014-42d7-b8ea-af2a43bafdcd' as SessionId;
const CLAUDE_SUB_PROJECT = 'claude-code/subagent/project-2';
const CLAUDE_SUB_PARENT = 'claude:3edfb073-612d-47e8-bb06-e4dd942889a3' as SessionId;

const dirs: string[] = [];
const servers: RunningServer[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-manual-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Home {
  home: string;
  projects: string;
  codex: string;
  cfg: ResolvedConfig;
}

/** A home with (optionally) the fixtures under its roots. */
function makeHome(opts: { fixtures?: boolean; extra?: ConfigFile } = {}): Home {
  const home = tmp();
  const projects = join(home, 'claude', 'projects');
  const codex = join(home, 'codex', 'sessions');
  mkdirSync(projects, { recursive: true });
  mkdirSync(codex, { recursive: true });
  if (opts.fixtures !== false) {
    cpSync(join(FIX, 'claude-code/compaction-full/project-1'), join(projects, 'project-1'), {
      recursive: true,
    });
    cpSync(join(FIX, CLAUDE_SUB_PROJECT), join(projects, 'project-2'), { recursive: true });
    cpSync(join(FIX, 'codex/subagent-compaction/sessions'), codex, { recursive: true });
  }
  const cfg = resolveConfig(
    {
      storage: { path: join(home, 'db', 'observer.db') },
      sources: { 'claude-code': { roots: [projects] }, codex: { roots: [codex] } },
      ingest: { pollIntervalMs: 250 },
      privacy: { claudeJsonPath: join(home, 'none.json') },
      ...opts.extra,
    },
    { port: 0 },
    home,
  );
  return { home, projects, codex, cfg };
}

/** The import token each running server wrote next to its database. */
const tokens = new Map<RunningServer, string>();

async function serve(cfg: ResolvedConfig, manual: boolean): Promise<RunningServer> {
  const s = await startServer({ config: cfg, manual, ingestMode: 'thread', log: () => {} });
  servers.push(s);
  tokens.set(s, readServerToken(cfg.dbPath) ?? '');
  return s;
}

const HEADERS = { 'content-type': 'application/json', [MUTATION_HEADER]: '1' };
/** The token of the stub apps below (a real server writes its own; see `tokenOf`). */
const TOKEN = 'a'.repeat(64);

function post(
  srv: RunningServer,
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(new URL(path, srv.url), {
    method: 'POST',
    // The import routes also need the server's token (design.md §6).
    headers: {
      ...HEADERS,
      ...(path.startsWith('/api/ingest/import')
        ? { authorization: `Bearer ${tokens.get(srv)}` }
        : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

interface Status {
  pid: number;
  ingestMode: 'live' | 'manual';
  job: IngestJobState | null;
  ingest: { running: boolean; progress: { phase: string } | null };
}

async function status(srv: RunningServer): Promise<Status> {
  return (await (await fetch(new URL('/api/status', srv.url))).json()) as Status;
}

async function jobDone(srv: RunningServer, id: number): Promise<IngestJobState> {
  for (let i = 0; i < 400; i++) {
    const j = (await status(srv)).job;
    if (j && j.id === id && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`job ${id} did not finish`);
}

async function until(cond: () => Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function sessionIds(srv: RunningServer): Promise<string[]> {
  const r = (await (
    await fetch(new URL('/api/sessions?roots=false&limit=200', srv.url))
  ).json()) as {
    sessions: { id: string }[];
  };
  return r.sessions.map((s) => s.id).sort();
}

function lockFree(cfg: ResolvedConfig): boolean {
  try {
    acquireWriterLock(cfg.dbPath).release();
    return true;
  } catch (e) {
    if (e instanceof WriterLockError) return false;
    throw e;
  }
}

async function withStore<T>(
  cfg: ResolvedConfig,
  fn: (s: Awaited<ReturnType<typeof createSqliteStorage>>) => Promise<T>,
): Promise<T> {
  const s = await createSqliteStorage({ path: cfg.dbPath, readOnly: true });
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}

/** A dump as text, without what a missing source changes (session status, revision). */
const sans = (d: unknown): string =>
  JSON.stringify(d, (k, v) => (k === 'status' || k === 'revision' ? undefined : v));

/** Everything derived, without the fields that differ between two runs. */
async function snapshot(cfg: ResolvedConfig) {
  return withStore(cfg, async (s) => {
    const ids = (await s.query.listSessions({ rootsOnly: false }, { limit: 500 }))
      .map((x) => x.id)
      .sort();
    return { ids, dump: await dump(s, ids, ['revision', 'raw', 'resultRaw']) };
  });
}

describe('manual mode', () => {
  it('holds no lock while idle, scans on request, and the result equals ingest --once', async () => {
    const a = makeHome();
    const srv = await serve(a.cfg, true);
    const st = await status(srv);
    expect(st.ingestMode).toBe('manual');
    expect(st.job).toBeNull();
    expect(st.ingest.running).toBe(false);
    expect(lockFree(a.cfg)).toBe(true);
    // Nothing is watched: the fixtures under the roots are not imported.
    await new Promise((r) => setTimeout(r, 600));
    expect(await sessionIds(srv)).toEqual([]);

    const r = await post(srv, '/api/ingest/scan');
    expect(r.status).toBe(202);
    const started = (await r.json()) as IngestJobResponse;
    expect(started).toMatchObject({ started: true, job: { kind: 'scan', state: 'running' } });
    const done = await jobDone(srv, started.job.id);
    expect(done.state).toBe('done');
    expect(done.scan?.files).toBe(5);
    expect(done.scan?.outcomes.ingested).toBe(5);
    expect(done.scan?.errors).toEqual([]);
    expect(done.finishedAt).toBeGreaterThanOrEqual(done.startedAt);
    // The lock was held for the scan only.
    expect(lockFree(a.cfg)).toBe(true);
    expect((await status(srv)).ingest.running).toBe(false);
    expect((await sessionIds(srv)).length).toBeGreaterThan(0);

    // Same rows as `ingest --once` over the same files in another home.
    const b = makeHome();
    await runIngestOnce(b.cfg);
    const [x, y] = [await snapshot(a.cfg), await snapshot(b.cfg)];
    expect(x.ids).toEqual(y.ids);
    expect(x.dump).toEqual(y.dump);
    // …including a finished search backfill (nothing left to index).
    const s = await createSqliteStorage({ path: a.cfg.dbPath });
    try {
      expect(await s.ingest.backfillSearchIndex(500)).toEqual({ indexed: 0, done: true });
    } finally {
      await s.close();
    }

    // A second scan finds nothing new; `ingest --once` from "another terminal" still works.
    const again = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    expect((await jobDone(srv, again.job.id)).scan?.outcomes).toEqual({ unchanged: 5 });
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 5 });
  });

  it('answers 409 when another process holds the writer lock, and starts nothing', async () => {
    const a = makeHome();
    const srv = await serve(a.cfg, true);
    const other = acquireWriterLock(a.cfg.dbPath);
    try {
      const r = await post(srv, '/api/ingest/scan');
      expect(r.status).toBe(409);
      const e = (await r.json()) as { error: { code: string; message: string } };
      expect(e.error.code).toBe('writer_locked');
      expect(e.error.message).toMatch(/another agent-observer process \(pid \d+\) is writing/);
      expect((await status(srv)).job).toBeNull();
      const m = await post(srv, '/api/ingest/mode', { mode: 'live' });
      expect(m.status).toBe(409);
      expect((await status(srv)).ingestMode).toBe('manual');
    } finally {
      other.release();
    }
    // Free again: the same request now runs.
    const ok = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    expect((await jobDone(srv, ok.job.id)).state).toBe('done');
  });

  it('runs one job at a time: a second scan joins, an import is refused', async () => {
    const a = makeHome();
    const srv = await serve(a.cfg, true);
    const first = srv.control.request({ kind: 'scan' });
    const second = srv.control.request({ kind: 'scan' });
    expect(first.started).toBe(true);
    expect(second).toEqual({ started: false, job: first.job });
    expect(() => srv.control.request({ kind: 'import', paths: [a.home] })).toThrow(IngestBusyError);
    await expect(srv.control.setMode('live')).rejects.toThrow(IngestBusyError);
    expect((await jobDone(srv, first.job.id)).state).toBe('done');
    // The HTTP route maps it to 409 `busy`.
    const reader = await createSqliteStorage({ path: a.cfg.dbPath, readOnly: true });
    try {
      const app = createApp({
        query: reader.query,
        blobs: reader.blobs,
        ingest: {
          scan: () => {
            throw new IngestBusyError('a import is running');
          },
          import: () => {
            throw new IngestBusyError('a scan is running');
          },
          setMode: async () => 'live',
          importReport: () => null,
          token: TOKEN,
        },
      });
      const r = await app.request('/api/ingest/scan', { method: 'POST', headers: HEADERS });
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('busy');
    } finally {
      await reader.close();
    }
  });
});

describe('switching the mode at runtime', () => {
  it('live → manual releases the lock and stops watching; → live takes it and follows again', async () => {
    const a = makeHome();
    const srv = await serve(a.cfg, false);
    expect((await status(srv)).ingestMode).toBe('live');
    expect(lockFree(a.cfg)).toBe(false);
    await until(async () => (await sessionIds(srv)).includes(CLAUDE_ID));
    await until(async () => (await status(srv)).ingest.progress?.phase === 'idle');

    const r = await post(srv, '/api/ingest/mode', { mode: 'manual' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ mode: 'manual' });
    expect((await status(srv)).ingestMode).toBe('manual');
    expect(lockFree(a.cfg)).toBe(true);
    // Asking for the mode it already has changes nothing.
    expect((await post(srv, '/api/ingest/mode', { mode: 'manual' })).status).toBe(200);

    // A new session file is not picked up while manual…
    const added = '11111111-2222-4333-8444-555555555555';
    const before = await sessionIds(srv);
    cpSync(join(FIX, CLAUDE_MAIN), join(a.projects, 'project-9', `${added}.jsonl`));
    await new Promise((x) => setTimeout(x, 800));
    expect(await sessionIds(srv)).toEqual(before);
    // …until a scan is asked for.
    const j = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    expect((await jobDone(srv, j.job.id)).scan?.outcomes.ingested).toBe(1);
    expect(await sessionIds(srv)).toContain(`claude:${added}`);

    // Back to live: refused while another process holds the lock, then taken.
    const other = acquireWriterLock(a.cfg.dbPath);
    const refused = await post(srv, '/api/ingest/mode', { mode: 'live' });
    expect(refused.status).toBe(409);
    expect((await status(srv)).ingestMode).toBe('manual');
    other.release();
    expect(await (await post(srv, '/api/ingest/mode', { mode: 'live' })).json()).toEqual({
      mode: 'live',
    });
    expect(lockFree(a.cfg)).toBe(false);
    const again = '11111111-2222-4333-8444-666666666666';
    cpSync(join(FIX, CLAUDE_MAIN), join(a.projects, 'project-9', `${again}.jsonl`));
    await until(async () => (await sessionIds(srv)).includes(`claude:${again}`));

    // Scan now in live mode goes to the running writer.
    const live = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    const done = await jobDone(srv, live.job.id);
    expect(done.state).toBe('done');
    expect(done.scan?.files).toBe(7);
    expect(lockFree(a.cfg)).toBe(false);

    await srv.close();
    servers.splice(servers.indexOf(srv), 1);
    expect(lockFree(a.cfg)).toBe(true);
  });

  it('rejects an unknown mode', async () => {
    const srv = await serve(makeHome({ fixtures: false }).cfg, true);
    expect((await post(srv, '/api/ingest/mode', { mode: 'auto' })).status).toBe(400);
    expect((await post(srv, '/api/ingest/mode', {})).status).toBe(400);
  });

  it('config ingest.mode = manual starts in manual mode; the flag overrides live', async () => {
    const a = makeHome({ fixtures: false, extra: { ingest: { mode: 'manual' } } });
    expect(a.cfg.ingestMode).toBe('manual');
    const srv = await startServer({ config: a.cfg, ingestMode: 'thread', log: () => {} });
    servers.push(srv);
    expect((await status(srv)).ingestMode).toBe('manual');
    const b = makeHome({ fixtures: false });
    expect(b.cfg.ingestMode).toBe('live');
    const old = await startServer({ config: b.cfg, noIngest: true, log: () => {} });
    servers.push(old);
    expect((await status(old)).ingestMode).toBe('manual');
  });
});

describe('guards of the mutating routes', () => {
  async function app() {
    const a = makeHome({ fixtures: false });
    const store = await createSqliteStorage({ path: a.cfg.dbPath });
    await store.migrate();
    const calls: string[] = [];
    const job: IngestJobState = { id: 1, kind: 'scan', state: 'running', startedAt: 1 };
    const hono = createApp({
      query: store.query,
      blobs: store.blobs,
      allowedHosts: () => ['127.0.0.1:3999', 'localhost:3999'],
      ingest: {
        scan: () => {
          calls.push('scan');
          return { started: true, job };
        },
        import: (paths) => {
          calls.push(`import ${paths.join(',')}`);
          return { started: true, job: { ...job, kind: 'import' } };
        },
        setMode: async (m) => {
          calls.push(`mode ${m}`);
          return m;
        },
        importReport: (id) => {
          calls.push(`report ${id}`);
          return null;
        },
        token: TOKEN,
      },
    });
    const send = (
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: string } = {},
    ) =>
      hono.request(`http://127.0.0.1:3999${path}`, {
        method: init.method ?? 'POST',
        headers: {
          host: '127.0.0.1:3999',
          ...HEADERS,
          authorization: `Bearer ${TOKEN}`,
          ...init.headers,
        },
        ...(init.method === 'GET' ? {} : { body: init.body ?? '{}' }),
      });
    return { send, calls, close: () => store.close() };
  }
  const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
  const ROUTES = ['/api/ingest/scan', '/api/ingest/mode', '/api/ingest/import'];

  it('accepts a same-origin JSON POST with the custom header', async () => {
    const { send, calls, close } = await app();
    try {
      expect((await send('/api/ingest/scan')).status).toBe(202);
      expect(
        (
          await send('/api/ingest/scan', {
            headers: { origin: 'http://127.0.0.1:3999', 'sec-fetch-site': 'same-origin' },
          })
        ).status,
      ).toBe(202);
      expect(
        (await send('/api/ingest/scan', { headers: { origin: 'http://localhost:3999' } })).status,
      ).toBe(202);
      expect(
        (await send('/api/ingest/mode', { body: JSON.stringify({ mode: 'manual' }) })).status,
      ).toBe(200);
      const charset = await send('/api/ingest/scan', {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
      expect(charset.status).toBe(202);
      expect(calls).toEqual(['scan', 'scan', 'scan', 'mode manual', 'scan']);
    } finally {
      await close();
    }
  });

  it('refuses every other shape of request, and none reaches the handler', async () => {
    const { send, calls, close } = await app();
    try {
      for (const path of ROUTES) {
        // GET (and any other method): what a link, an image tag or a redirect can send.
        for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
          const r = await send(path, { method });
          expect(r.status, `${method} ${path}`).toBe(405);
          expect(r.headers.get('allow')).toBe('POST');
        }
        // A page of another origin.
        const cross = await send(path, { headers: { origin: 'http://evil.example' } });
        expect(cross.status).toBe(403);
        expect(await code(cross)).toBe('cross_origin');
        // Same host, another port is another origin; so is `null` (a sandboxed frame).
        for (const origin of ['http://127.0.0.1:4000', 'https://127.0.0.1:3999', 'null']) {
          expect((await send(path, { headers: { origin } })).status, origin).toBe(403);
        }
        for (const site of ['cross-site', 'same-site']) {
          const r = await send(path, { headers: { 'sec-fetch-site': site } });
          expect(r.status).toBe(403);
          expect(await code(r)).toBe('cross_site');
        }
        // Without the custom header (a plain form post cannot add one).
        const bare = await send(path, { headers: { [MUTATION_HEADER]: '' } });
        expect(bare.status).toBe(403);
        expect(await code(bare)).toBe('missing_header');
        expect((await send(path, { headers: { [MUTATION_HEADER]: 'true' } })).status).toBe(403);
        // The content types a form can send without a preflight.
        for (const type of [
          'text/plain',
          'application/x-www-form-urlencoded',
          'multipart/form-data; boundary=x',
        ]) {
          const r = await send(path, { headers: { 'content-type': type } });
          expect(r.status, type).toBe(415);
        }
        // A foreign Host (DNS rebinding).
        const host = await send(path, { headers: { host: 'evil.example:3999' } });
        expect(host.status).toBe(403);
        expect(await code(host)).toBe('forbidden_host');
      }
      expect(calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it('never sends a CORS header, so a preflight fails in the browser', async () => {
    const { send, close } = await app();
    try {
      const preflight = await send('/api/ingest/scan', {
        method: 'OPTIONS',
        headers: {
          origin: 'http://evil.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': `content-type, ${MUTATION_HEADER}`,
        },
      });
      const ok = await send('/api/ingest/scan');
      const get = await send('/api/status', { method: 'GET' });
      for (const r of [preflight, ok, get]) {
        for (const [name] of r.headers) expect(name.toLowerCase()).not.toMatch(/^access-control-/);
      }
    } finally {
      await close();
    }
  });

  it('validates the body: JSON object, absolute paths only, a known agent', async () => {
    const { send, calls, close } = await app();
    try {
      const bad = async (path: string, body: string) => (await send(path, { body })).status;
      expect(await bad('/api/ingest/scan', '{not json')).toBe(400);
      expect(await bad('/api/ingest/scan', '[1]')).toBe(400);
      expect(await bad('/api/ingest/import', '{}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":[]}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":"/a.jsonl"}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":["relative/a.jsonl"]}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":["/ok.jsonl","../x.jsonl"]}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":["~/x.jsonl"]}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":[7]}')).toBe(400);
      expect(await bad('/api/ingest/import', '{"paths":["/a.jsonl"],"agent":"gpt"}')).toBe(400);
      expect(await bad('/api/ingest/scan', `{"x":"${'y'.repeat(300_000)}"}`)).toBe(413);
      expect(calls).toEqual([]);
      expect(await bad('/api/ingest/import', '{"paths":["/a.jsonl"],"agent":"codex"}')).toBe(202);
      expect(calls).toEqual(['import /a.jsonl']);
    } finally {
      await close();
    }
  });
});

/** A scratch directory outside every root, with copies under other names and decoys. */
function scratch(home: string) {
  const dir = join(home, 'elsewhere', 'backup');
  mkdirSync(dir, { recursive: true });
  const codex = join(dir, 'exported-codex-thread.jsonl');
  const claude = join(dir, 'my-claude-session.jsonl');
  cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), codex);
  cpSync(join(FIX, CLAUDE_MAIN), claude);
  // A whole Claude project copy: main transcript and its subagent (with .meta.json).
  cpSync(join(FIX, CLAUDE_SUB_PROJECT), join(dir, 'project-copy'), { recursive: true });
  const SECRET = 'AUTH-TOKEN-do-not-read-4f1c';
  const auth = join(dir, 'auth.json');
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: SECRET } }));
  writeFileSync(join(dir, 'notes.txt'), `${SECRET}\n`);
  writeFileSync(join(dir, 'random.jsonl'), `{"hello":"world","note":"${SECRET}"}\n{"n":2}\n`);
  writeFileSync(join(dir, 'empty.jsonl'), '');
  // A link named like a session file that points at something else.
  const link = join(dir, 'looks-like.jsonl');
  symlinkSync(auth, link);
  return { dir, codex, claude, auth, link, SECRET };
}

const statusOf = (r: ImportReport, suffix: string) =>
  r.files.filter((f) => f.path.endsWith(suffix)).map((f) => f.status);

async function fileRows(cfg: ResolvedConfig) {
  return withStore(cfg, async (s) =>
    (await s.ingest.listFiles()).map((f) => ({
      name: f.path.split('/').pop() as string,
      status: f.status,
      imported: f.imported,
      root: f.rootPath,
      agent: f.agent,
    })),
  );
}

async function sessionStatus(cfg: ResolvedConfig): Promise<Record<string, string>> {
  return withStore(cfg, async (s) =>
    Object.fromEntries(
      (await s.query.listSessions({ rootsOnly: false }, { limit: 500 })).map((x) => [
        x.id,
        x.status,
      ]),
    ),
  );
}

describe('import', () => {
  it('imports files from anywhere by their content, skips what is not a session file', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const { report, via } = await runImport(a.cfg, [x.dir]);
    expect(via).toBe('direct');
    // Found: the regular .jsonl files (the link is not followed, notes.txt / auth.json ignored).
    expect(report.found).toBe(6);
    expect(report).toMatchObject({
      imported: 4,
      unchanged: 0,
      duplicates: 0,
      skipped: 2,
      errors: 0,
    });
    expect(report.sessions).toBe(4);
    expect(statusOf(report, 'random.jsonl')).toEqual(['skipped']);
    expect(statusOf(report, 'empty.jsonl')).toEqual(['skipped']);
    expect(report.files.find((f) => f.path.endsWith('random.jsonl'))?.detail).toBe(
      'not recognized as a Claude Code transcript or a Codex rollout',
    );
    expect(report.files.some((f) => /auth\.json|looks-like|notes\.txt/.test(f.path))).toBe(false);
    // Recognised by content: the renamed copies get the ids their records carry.
    const byName = Object.fromEntries(report.files.map((f) => [f.path.split('/').pop(), f]));
    expect(byName['exported-codex-thread.jsonl']).toMatchObject({
      status: 'imported',
      agent: 'codex',
      sessionId: CODEX_PARENT_ID,
    });
    expect(byName['my-claude-session.jsonl']).toMatchObject({
      status: 'imported',
      agent: 'claude-code',
      sessionId: CLAUDE_ID,
    });
    const statuses = await sessionStatus(a.cfg);
    expect(statuses[CODEX_PARENT_ID]).toBe('ended');
    expect(statuses[CLAUDE_ID]).toBe('ended');
    // The subagent transcript was recognised as one and linked to its parent, with its meta.
    await withStore(a.cfg, async (s) => {
      const tree = await s.query.getSessionTree(CLAUDE_SUB_PARENT);
      expect(tree.map((n) => n.session.depth).sort()).toEqual([0, 1]);
      const sub = tree.find((n) => n.session.depth === 1)?.session;
      expect(sub?.agentType).toBeTruthy();
    });
    // How they came in is recorded on the source row.
    const rows = await fileRows(a.cfg);
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r).toMatchObject({ imported: true, status: 'active', root: `import:${r.agent}` });
    }
    // Nothing of the decoys reached the store or the report.
    expect(JSON.stringify(report)).not.toContain(x.SECRET);
    const snap = await snapshot(a.cfg);
    expect(JSON.stringify(snap.dump)).not.toContain(x.SECRET);
  });

  it('refuses a path that is not (or does not lead to) a .jsonl / .jsonl.zst file', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const { report } = await runImport(a.cfg, [
      x.auth,
      x.link,
      join(x.dir, 'notes.txt'),
      join(x.dir, 'missing.jsonl'),
      'relative.jsonl',
    ]);
    expect(report).toMatchObject({ found: 0, imported: 0, skipped: 5, errors: 0 });
    const why = Object.fromEntries(report.files.map((f) => [f.path.split('/').pop(), f.detail]));
    expect(why).toEqual({
      'auth.json': 'not a .jsonl / .jsonl.zst file',
      // the link's name ends in .jsonl; what it points at does not
      'looks-like.jsonl': 'not a .jsonl / .jsonl.zst file',
      'notes.txt': 'not a .jsonl / .jsonl.zst file',
      'missing.jsonl': 'not found',
      'relative.jsonl': 'not an absolute path',
    });
    expect(await fileRows(a.cfg)).toEqual([]);
  });

  it('is idempotent, survives scans, and a deleted path reads source_missing with its data kept', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.codex, x.claude]);
    const first = await snapshot(a.cfg);
    expect(first.ids).toEqual([CLAUDE_ID, CODEX_PARENT_ID].sort());

    // Twice: nothing new, nothing changed.
    const again = (await runImport(a.cfg, [x.codex, x.claude])).report;
    expect(again).toMatchObject({ found: 2, imported: 0, unchanged: 2, duplicates: 0, errors: 0 });
    expect(await snapshot(a.cfg)).toEqual(first);

    // A scan (the files are outside every root) leaves them alone.
    const scan = await runIngestOnce(a.cfg);
    expect(scan.outcomes).toEqual({ unchanged: 2 });
    expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['active', 'active']);
    expect(await snapshot(a.cfg)).toEqual(first);

    // A full rebuild re-reads them from the recorded path.
    const rebuilt = await runRebuild(a.cfg);
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.outcomes.rebuilt).toBe(2);
    expect(await snapshot(a.cfg)).toEqual(first);

    // The paths are deleted: only now are they missing; the rows stay.
    rmSync(x.codex);
    rmSync(x.claude);
    await runIngestOnce(a.cfg);
    expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['missing', 'missing']);
    const statuses = await sessionStatus(a.cfg);
    expect(statuses).toEqual({
      [CLAUDE_ID]: 'source_missing',
      [CODEX_PARENT_ID]: 'source_missing',
    });
    const after = await withStore(a.cfg, (s) =>
      dump(s, first.ids, ['revision', 'raw', 'resultRaw', 'status']),
    );
    const before = await withStore(a.cfg, async () => first.dump);
    expect(JSON.stringify(after).length).toBeGreaterThan(1000);
    expect(Object.keys(after as object)).toEqual(Object.keys(before as object));
    // Claude falls back to the raw archive on a rebuild (the same rows again); the Codex
    // session has no archive and is kept as it is.
    const claudeBefore = await withStore(a.cfg, (s) => dump(s, [CLAUDE_ID], ['revision']));
    const r2 = await runRebuild(a.cfg, CLAUDE_ID);
    expect(r2.errors).toEqual([]);
    expect(r2.outcomes).toEqual({ rebuilt: 1 });
    expect(await withStore(a.cfg, (s) => dump(s, [CLAUDE_ID], ['revision']))).toEqual(claudeBefore);
    const r3 = await runRebuild(a.cfg, CODEX_PARENT_ID);
    expect(r3.outcomes).toEqual({ skipped: 1 });
    const turns = await withStore(a.cfg, async (s) => ({
      claude: (await s.query.getTurns(CLAUDE_ID)).length,
      codex: (await s.query.getTurns(CODEX_PARENT_ID)).length,
    }));
    expect(turns.claude).toBeGreaterThan(0);
    expect(turns.codex).toBeGreaterThan(0);
  });

  it('keeps copy identity: a Codex session imported twice, or also under a root, is one session', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.codex]);
    const first = await snapshot(a.cfg);
    expect(first.ids).toEqual([CODEX_PARENT_ID]);

    // The same thread from a second copy, under another name, and compressed.
    const copy = join(a.home, 'elsewhere', 'second-copy.jsonl');
    cpSync(x.codex, copy);
    const zst = join(a.home, 'elsewhere', 'third-copy.jsonl.zst');
    writeFileSync(zst, zstdCompressSync(readFileSync(x.codex)));
    const dup = (await runImport(a.cfg, [copy, zst])).report;
    expect(dup.imported + dup.unchanged + dup.duplicates).toBe(2);
    expect(dup.errors).toBe(0);
    expect((await snapshot(a.cfg)).ids).toEqual([CODEX_PARENT_ID]);
    expect((await snapshot(a.cfg)).dump).toEqual(first.dump);

    // …and the original shows up under a configured root: still one session, same rows.
    mkdirSync(join(a.codex, '2026/10/20'), { recursive: true });
    cpSync(x.codex, join(a.codex, '2026/10/20', CODEX_PARENT));
    await runIngestOnce(a.cfg);
    const end = await snapshot(a.cfg);
    expect(end.ids).toEqual([CODEX_PARENT_ID]);
    // (A fresh `.jsonl` under a root counts as live for five minutes: Codex's own rule.)
    const noStatus = (d: unknown) =>
      JSON.parse(JSON.stringify(d, (k, v) => (k === 'status' ? undefined : v)));
    expect(noStatus(end.dump)).toEqual(noStatus(first.dump));
    // Exactly one copy carries the session; importing the root copy again changes nothing.
    const rows = await fileRows(a.cfg);
    expect(rows.filter((r) => r.status === 'active').length).toBeGreaterThanOrEqual(1);
    const once = (await runImport(a.cfg, [join(a.codex, '2026/10/20', CODEX_PARENT)])).report;
    expect(once.errors).toBe(0);
    expect(noStatus((await snapshot(a.cfg)).dump)).toEqual(noStatus(first.dump));
  });

  it('a Claude session that is under a root is not imported a second time from a copy', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const first = await snapshot(a.cfg);
    const x = scratch(a.home);
    const { report } = await runImport(a.cfg, [x.claude]);
    expect(report).toMatchObject({ found: 1, imported: 0, duplicates: 1, errors: 0 });
    expect(report.files[0]?.detail).toMatch(/project-1\/84210e8c-.*\.jsonl$/);
    expect(await snapshot(a.cfg)).toEqual(first);
    await runIngestOnce(a.cfg);
    expect(await snapshot(a.cfg)).toEqual(first);
  });

  it('a Claude session moves between its imported copy and a copy under a root without re-counting', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.claude]);
    const first = JSON.stringify((await snapshot(a.cfg)).dump);
    const state = async () => ({
      files: (await fileRows(a.cfg)).map((r) => [r.imported ? 'import' : 'root', r.status]),
      status: (await sessionStatus(a.cfg))[CLAUDE_ID],
      same: JSON.stringify((await snapshot(a.cfg)).dump) === first,
    });
    // The same transcript appears under a root: that copy takes the session over, with the
    // checkpoint (nothing is read twice, so no stats are counted twice).
    const rootCopy = join(a.projects, 'project-1', '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl');
    mkdirSync(join(a.projects, 'project-1'), { recursive: true });
    cpSync(x.claude, rootCopy);
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await state()).toEqual({
      files: [
        ['import', 'superseded'],
        ['root', 'active'],
      ],
      status: 'ended',
      same: true,
    });
    // Importing the copy again: it is a duplicate of the root file now.
    expect((await runImport(a.cfg, [x.claude])).report).toMatchObject({
      duplicates: 1,
      imported: 0,
    });
    // The root copy goes away while the imported one still exists: it takes the session back.
    rmSync(rootCopy);
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await state()).toEqual({
      files: [
        ['import', 'active'],
        ['root', 'superseded'],
      ],
      status: 'ended',
      same: true,
    });
    // Both gone: source_missing, rows kept, and the raw archive (which followed the checkpoint
    // both times) still rebuilds the session.
    rmSync(x.claude);
    await runIngestOnce(a.cfg);
    expect((await state()).status).toBe('source_missing');
    const r = await runRebuild(a.cfg, CLAUDE_ID);
    expect(r.errors).toEqual([]);
    expect(r.outcomes).toEqual({ rebuilt: 1 });
    const turns = await withStore(a.cfg, (s) => s.query.getTurns(CLAUDE_ID));
    expect(turns).toHaveLength(5);
    const stats = await withStore(a.cfg, async (s) =>
      (await s.query.listSessions({}, { limit: 5 })).map((z) => z.stats.stepCount),
    );
    expect(stats).toEqual([55]);
  });

  it('reads a compressed Claude transcript like the plain one', async () => {
    const plain = makeHome({ fixtures: false });
    await runImport(plain.cfg, [scratch(plain.home).claude]);
    const z = makeHome({ fixtures: false });
    const file = join(z.home, 'old-session.jsonl.zst');
    writeFileSync(file, zstdCompressSync(readFileSync(join(FIX, CLAUDE_MAIN))));
    const { report } = await runImport(z.cfg, [file]);
    expect(report).toMatchObject({ imported: 1, errors: 0 });
    expect(report.files[0]).toMatchObject({ agent: 'claude-code', sessionId: CLAUDE_ID });
    expect(JSON.stringify((await snapshot(z.cfg)).dump)).toBe(
      JSON.stringify((await snapshot(plain.cfg)).dump),
    );
    // Raw lines are served from the compressed file, and from the archive once it is gone.
    const raw = async () =>
      withStore(z.cfg, async (s) => {
        const detail = await s.query.getTurnDetail(turnId(CLAUDE_ID, 0));
        const ref = detail.steps[0]?.raw;
        return ref ? await s.query.getRaw(ref) : null;
      });
    const line = await raw();
    expect(line).toMatch(/^\{.*\}$/s);
    rmSync(file);
    await runIngestOnce(z.cfg);
    expect(await raw()).toBe(line);
  });

  it('--agent forces the agent of a file', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    // Forced to the wrong agent: no id of that kind is found, so it is skipped, not mis-parsed.
    const wrong = (await runImport(a.cfg, [x.codex], { agent: 'claude-code' })).report;
    expect(wrong).toMatchObject({ imported: 0, skipped: 1 });
    const right = (await runImport(a.cfg, [x.codex], { agent: 'codex' })).report;
    expect(right).toMatchObject({ imported: 1, skipped: 0 });
  });
});

describe('import through a running server', () => {
  it('the CLI path hands the import to the server that holds the lock', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const srv = await serve(a.cfg, false);
    await until(async () => (await status(srv)).ingest.progress?.phase === 'idle');
    expect(lockFree(a.cfg)).toBe(false);
    const cfg = { ...a.cfg, port: srv.port };
    const run = await runImport(cfg, [x.codex, x.claude, join(x.dir, 'random.jsonl')], {
      pollMs: 20,
    });
    expect(run.via).toEqual({ serverPid: process.pid, url: `http://127.0.0.1:${srv.port}` });
    expect(run.report).toMatchObject({ found: 3, imported: 2, skipped: 1, errors: 0 });
    expect(await sessionIds(srv)).toEqual([CLAUDE_ID, CODEX_PARENT_ID].sort());
    // The live server's next polls keep them (outside its roots).
    await new Promise((r) => setTimeout(r, 700));
    expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['active', 'active']);
    const st = await sessionStatus(a.cfg);
    expect(st[CLAUDE_ID]).toBe('ended');
    // Deleted: the next poll marks it, the data stays.
    rmSync(x.claude);
    await until(async () => (await sessionStatus(a.cfg))[CLAUDE_ID] === 'source_missing');
    expect((await sessionIds(srv)).length).toBe(2);
  });

  it('says who holds the lock when no server answers, or the server is another process', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const other = acquireWriterLock(a.cfg.dbPath);
    try {
      // Nothing listens on the configured port.
      await expect(runImport({ ...a.cfg, port: 1 }, [x.codex])).rejects.toThrow(
        /another agent-observer process \(pid \d+\) is writing.*no agent-observer server answers on http:\/\/127\.0\.0\.1:1$/,
      );
    } finally {
      other.release();
    }
    // A server answers on the port, but for another database: its pid check must not pass
    // for a lock held by someone else. (Simulated: a lock file naming a foreign live pid.)
    const b = makeHome({ fixtures: false });
    const srv = await serve(b.cfg, true);
    mkdirSync(join(a.home, 'db'), { recursive: true });
    writeFileSync(`${a.cfg.dbPath}.writer.lock`, `${process.ppid}\n`);
    await expect(runImport({ ...a.cfg, port: srv.port }, [x.codex])).rejects.toThrow(
      /is not that process$/,
    );
    rmSync(`${a.cfg.dbPath}.writer.lock`);
    expect(existsSync(b.cfg.dbPath)).toBe(true);
    expect(await sessionIds(srv)).toEqual([]);
  });

  it('POST /api/ingest/import: counts and statuses only, paths masked, never file content', async () => {
    const SECRET = 'zoe.private@example.test';
    const a = makeHome({ fixtures: false, extra: { privacy: { extraValues: [SECRET] } } });
    // The directory name holds an account value: it must not come back in clear.
    const dir = join(a.home, `export-${SECRET}`);
    mkdirSync(dir, { recursive: true });
    cpSync(join(FIX, CODEX_DAY, CODEX_CHILD), join(dir, 'thread.jsonl'));
    const MARK = 'CONTENT-MARKER-7731';
    writeFileSync(join(dir, 'junk.jsonl'), `{"private":"${MARK}"}\n`);
    writeFileSync(join(dir, 'auth.json'), `{"token":"${MARK}"}`);
    const srv = await serve(a.cfg, true);
    const r = await post(srv, '/api/ingest/import', { paths: [dir, join(dir, 'auth.json')] });
    expect(r.status).toBe(202);
    const text = await r.text();
    const started = JSON.parse(text) as IngestJobResponse;
    expect(started.job).toMatchObject({ kind: 'import', state: 'running' });
    const done = await jobDone(srv, started.job.id);
    expect(done.import).toMatchObject({ found: 2, imported: 1, skipped: 2, errors: 0 });
    expect(lockFree(a.cfg)).toBe(true);
    const all = text + JSON.stringify(await status(srv));
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(MARK);
    // The job state names the files that were not imported; the full report is asked for.
    expect(all).toContain('junk.jsonl');
    expect(done.import?.files.map((f) => f.status)).toEqual(['skipped', 'skipped']);
    expect(done.import?.omitted).toBe(1);
    const full = await post(srv, '/api/ingest/import/report', { id: started.job.id });
    expect(full.status).toBe(200);
    const fullText = await full.text();
    expect((JSON.parse(fullText) as ImportReport).files.map((f) => f.status).sort()).toEqual([
      'imported',
      'skipped',
      'skipped',
    ]);
    expect(fullText).toContain('thread.jsonl');
    expect(fullText).not.toContain(SECRET);
    expect(fullText).not.toContain(MARK);
    expect((await post(srv, '/api/ingest/import/report', { id: 99 })).status).toBe(404);
    expect(readdirSync(dir).sort()).toEqual(['auth.json', 'junk.jsonl', 'thread.jsonl']);
    expect((await sessionIds(srv)).length).toBe(1);
  });
});

describe('a forwarded import does not wait for a server that is gone', () => {
  /** A stand-in for the server that holds the lock: takes the import, then misbehaves. */
  async function fakeServer(a: Home, after: (hits: number) => { pid: number } | 'die') {
    mkdirSync(join(a.home, 'db'), { recursive: true });
    writeFileSync(serverTokenPath(a.cfg.dbPath) as string, `${'b'.repeat(64)}\n`, { mode: 0o600 });
    let polls = 0;
    let taken = false;
    const srv = createServer((req, res) => {
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/ingest/import') {
        taken = true;
        req.resume();
        return send(202, {
          started: true,
          job: { id: 1, kind: 'import', state: 'running', startedAt: 1 },
        });
      }
      const job = { id: 1, kind: 'import', state: 'running', startedAt: 1 };
      if (!taken) return send(200, { pid: process.pid, job: null });
      const now = after(++polls);
      if (now === 'die') {
        res.destroy();
        srv.close();
        srv.closeAllConnections();
        return;
      }
      // A restarted server: another pid, and a finished job that happens to have our number.
      return send(200, {
        pid: now.pid,
        job: now.pid === process.pid ? job : { ...job, state: 'done', import: { files: [] } },
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return { port: (srv.address() as { port: number }).port, close: () => srv.close() };
  }

  it('fails after a few unanswered polls instead of waiting', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const lock = acquireWriterLock(a.cfg.dbPath);
    const fake = await fakeServer(a, (n) => (n >= 2 ? 'die' : { pid: process.pid }));
    try {
      const t0 = Date.now();
      await expect(
        runImport({ ...a.cfg, port: fake.port }, [x.codex], { pollMs: 20 }),
      ).rejects.toThrow(/stopped answering while it was importing.*run the import again$/);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      lock.release();
      fake.close();
    }
  });

  it("does not take a restarted server's job for its own", async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const lock = acquireWriterLock(a.cfg.dbPath);
    const fake = await fakeServer(a, (n) => ({ pid: n >= 2 ? process.ppid : process.pid }));
    try {
      await expect(
        runImport({ ...a.cfg, port: fake.port }, [x.codex], { pollMs: 20 }),
      ).rejects.toThrow(/was restarted while it was importing \(pid \d+, was \d+\)/);
    } finally {
      lock.release();
      fake.close();
    }
  });
});

describe('the import token', () => {
  it('is written next to the database (0600), new at each start, removed at a clean exit', async () => {
    const a = makeHome({ fixtures: false });
    const path = serverTokenPath(a.cfg.dbPath) as string;
    expect(path).toBe(join(a.home, 'db', 'server.token'));
    const one = await serve(a.cfg, true);
    const first = readFileSync(path, 'utf8').trim();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(a.home, 'db')).filter((n) => n.startsWith('server.token'))).toEqual([
      'server.token',
    ]);
    await one.close();
    servers.splice(servers.indexOf(one), 1);
    expect(existsSync(path)).toBe(false);
    const two = await serve(a.cfg, true);
    expect(readFileSync(path, 'utf8').trim()).not.toBe(first);
    // The first run's token is worth nothing now.
    const stale = await post(
      two,
      '/api/ingest/import',
      { paths: [a.home] },
      {
        authorization: `Bearer ${first}`,
      },
    );
    expect(stale.status).toBe(401);
  });

  it('import without the token is 401 before anything is looked at; scan and mode need none', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const srv = await serve(a.cfg, true);
    const answers = new Set<string>();
    for (const authorization of [
      '',
      'Bearer',
      'Bearer zz',
      `Bearer ${'0'.repeat(64)}`,
      'Basic abc',
    ]) {
      // An existing file, a missing one, a relative one, a broken body: all the same answer.
      for (const body of [
        { paths: [x.codex] },
        { paths: [join(x.dir, 'no-such-file.jsonl')] },
        { paths: ['relative.jsonl'] },
        { nonsense: true },
      ]) {
        const r = await post(srv, '/api/ingest/import', body, { authorization });
        expect(r.status).toBe(401);
        answers.add(await r.text());
      }
      const rep = await post(srv, '/api/ingest/import/report', { id: 1 }, { authorization });
      expect(rep.status).toBe(401);
    }
    expect(answers.size).toBe(1);
    expect([...answers][0]).toContain('"code":"unauthorized"');
    expect((await status(srv)).job).toBeNull();
    expect(await fileRows(a.cfg)).toEqual([]);
    // The guards come first: a cross-origin page does not even learn that a token is needed.
    const cross = await post(
      srv,
      '/api/ingest/import',
      { paths: [x.codex] },
      {
        origin: 'http://evil.example',
      },
    );
    expect(cross.status).toBe(403);
    // Scan and mode take no input beyond the mode: the header guard is all they ask.
    const scan = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    expect((await jobDone(srv, scan.job.id)).state).toBe('done');
    expect((await post(srv, '/api/ingest/mode', { mode: 'manual' })).status).toBe(200);
    // With the token the same import runs.
    const ok = (await (
      await post(srv, '/api/ingest/import', { paths: [x.codex] })
    ).json()) as IngestJobResponse;
    expect((await jobDone(srv, ok.job.id)).import?.imported).toBe(1);
  });
});

describe('job state stays small', () => {
  it('keeps the counts and at most 50 entries of an import report; the CLI gets all of it', async () => {
    const a = makeHome({ fixtures: false });
    const dir = join(a.home, 'many');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 300; i++) {
      writeFileSync(
        join(dir, `junk-${String(i).padStart(3, '0')}-${'x'.repeat(120)}.jsonl`),
        '{"n":1}\n',
      );
    }
    cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), join(dir, 'real.jsonl'));
    const srv = await serve(a.cfg, false);
    await until(async () => (await status(srv)).ingest.progress?.phase === 'idle');
    const run = await runImport({ ...a.cfg, port: srv.port }, [dir], { pollMs: 20 });
    expect(run.via).not.toBe('direct');
    // Everything, for the caller who asked.
    expect(run.report.files).toHaveLength(301);
    expect(run.report).toMatchObject({ found: 301, imported: 1, skipped: 300 });
    expect(run.report.omitted).toBeUndefined();
    // What every status answer and progress event carries is bounded.
    const text = await (await fetch(new URL('/api/status', srv.url))).text();
    const st = JSON.parse(text) as Status;
    expect(st.job?.import).toMatchObject({ found: 301, imported: 1, skipped: 300, omitted: 251 });
    expect(st.job?.import?.files).toHaveLength(50);
    expect(st.job?.import?.files.every((f) => f.status === 'skipped')).toBe(true);
    expect(text.length).toBeLessThan(40_000);
    expect(JSON.stringify(run.report).length).toBeGreaterThan(60_000);
  });
});

describe('request bodies are capped while they arrive', () => {
  /** Sends raw bytes and resolves with what came back and whether the server hung up. */
  function raw(port: number, head: string, pieces: Buffer[], pauseMs = 0) {
    return new Promise<{ answer: string; sent: number; closed: boolean }>((resolve) => {
      const sock = connect(port, '127.0.0.1');
      let answer = '';
      let sent = 0;
      let closed = false;
      const done = () => resolve({ answer, sent, closed });
      sock.on('data', (d) => {
        answer += d.toString();
      });
      sock.on('error', () => {});
      sock.on('close', () => {
        closed = true;
        done();
      });
      sock.on('connect', async () => {
        sock.write(head);
        for (const p of pieces) {
          if (closed || sock.destroyed) break;
          sock.write(p);
          sent++;
          if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
        }
        setTimeout(() => sock.destroy(), 3000).unref();
      });
    });
  }
  const head = (port: number, extra: string) =>
    `POST /api/ingest/scan HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n${MUTATION_HEADER}: 1\r\n${extra}\r\n`;

  it('a chunked body is dropped at 256 KiB: nothing is kept past it, nothing is started', async () => {
    const srv = await serve(makeHome({ fixtures: false }).cfg, true);
    const chunk = (n: number) => {
      const b = Buffer.alloc(n, 0x78);
      return Buffer.concat([Buffer.from(`${n.toString(16)}\r\n`), b, Buffer.from('\r\n')]);
    };
    // A little over the limit, sent to its end: a clean 413.
    const small = await raw(srv.port, head(srv.port, 'Transfer-Encoding: chunked\r\n'), [
      chunk(300 * 1024),
      Buffer.from('0\r\n\r\n'),
    ]);
    expect(small.answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(small.answer).toContain('"code":"too_large"');
    // 64 MiB that keep coming: the server stops reading (it answers 413 and hangs up; a client
    // that is still sending may see the reset before the answer).
    const big = await raw(
      srv.port,
      head(srv.port, 'Transfer-Encoding: chunked\r\n'),
      Array(64).fill(chunk(1 << 20)),
      20,
    );
    expect(big.closed).toBe(true);
    expect(big.sent).toBeLessThan(64);
    if (big.answer !== '') {
      expect(big.answer).toMatch(/^HTTP\/1\.1 413 /);
      expect(big.answer.toLowerCase()).toContain('connection: close');
    }
    expect((await status(srv)).job).toBeNull();
  });

  it('a content-length over the limit is refused before the body is read', async () => {
    const srv = await serve(makeHome({ fixtures: false }).cfg, true);
    // Only the headers are sent: an answer can come only if the body is not waited for.
    const r = await raw(srv.port, head(srv.port, 'Content-Length: 300000\r\n'), []);
    expect(r.answer).toMatch(/^HTTP\/1\.1 413 /);
    expect((await status(srv)).job).toBeNull();
    const ok = await post(srv, '/api/ingest/scan', { pad: 'x'.repeat(200_000) });
    expect(ok.status).toBe(202);
  });
});

/** A file that must never be read through the server. */
function secretFile(home: string) {
  const SECRET = 'FAKE-ACCESS-TOKEN-0123456789';
  const path = join(home, 'elsewhere', 'auth.json');
  mkdirSync(join(home, 'elsewhere'), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ tokens: { access_token: SECRET } })}\n`);
  return { path, SECRET, size: statSync(path).size };
}

/** `getRaw`: the line, null (no such record / source gone), or 'changed' (the API's 409). */
function rawOf(
  cfg: ResolvedConfig,
  ref: { fileId: number; line: number; offset: number; len: number },
) {
  return withStore(cfg, (s) =>
    s.query.getRaw(ref).catch((e: unknown) => {
      if (e instanceof SourceChangedError) return 'changed' as const;
      throw e;
    }),
  );
}

/** The raw ref of the first step of a session's first turn, and the line it points at. */
async function firstRaw(cfg: ResolvedConfig, id: SessionId) {
  return withStore(cfg, async (s) => {
    const ref = (await s.query.getTurnDetail(turnId(id, 0))).steps[0]?.raw;
    if (!ref) throw new Error('no raw ref');
    return { ref, line: await s.query.getRaw(ref) };
  });
}

async function everything(cfg: ResolvedConfig): Promise<string> {
  const snap = await snapshot(cfg);
  const db = readFileSync(cfg.dbPath).toString('latin1');
  const wal = existsSync(`${cfg.dbPath}-wal`)
    ? readFileSync(`${cfg.dbPath}-wal`).toString('latin1')
    : '';
  return JSON.stringify(snap.dump) + db + wal;
}

describe('a source path is checked again at every open', () => {
  it('raw records: only an ingested line is served, never a byte range', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.codex, x.claude]);
    for (const id of [CODEX_PARENT_ID, CLAUDE_ID]) {
      // Codex: read from the source file. Claude: from the raw archive.
      const { ref, line } = await firstRaw(a.cfg, id);
      expect(line, id).toMatch(/^\{.*\}$/s);
      const get = (over: Partial<typeof ref>) =>
        withStore(a.cfg, (s) => s.query.getRaw({ ...ref, ...over }));
      expect(await get({})).toBe(line);
      // Inside the line, across lines, from the file's first byte with a guessed length, past
      // the end: none of these is a record.
      expect(await get({ offset: ref.offset + 1, len: ref.len - 1 })).toBeNull();
      expect(await get({ len: ref.len - 1 })).toBeNull();
      expect(await get({ len: ref.len + 1 })).toBeNull();
      expect(await get({ len: ref.len + 500 })).toBeNull();
      expect(await get({ offset: Math.max(0, ref.offset - 1), len: ref.len + 1 })).toBeNull();
      expect(await get({ offset: 10_000_000_000, len: 10 })).toBeNull();
      expect(await get({ fileId: 9999 })).toBeNull();
      for (const len of [1, 2, 17, 64, 4096]) {
        if (ref.offset !== 0 || len !== ref.len) expect(await get({ offset: 0, len })).toBeNull();
      }
    }
    // The same through the API.
    const srv = await serve(a.cfg, true);
    const { ref } = await firstRaw(a.cfg, CODEX_PARENT_ID);
    const api = (o: number, l: number) =>
      fetch(new URL(`/api/raw?file=${ref.fileId}&offset=${o}&len=${l}`, srv.url));
    expect((await api(ref.offset, ref.len)).status).toBe(200);
    expect((await api(ref.offset, ref.len - 1)).status).toBe(404);
    expect((await api(0, 100)).status).toBe(404);
  });

  it('an imported path swapped for a symlink, a FIFO or a directory is never read; the session reads source_missing', async () => {
    for (const swap of ['symlink', 'fifo', 'directory', 'parent-symlink'] as const) {
      const a = makeHome({ fixtures: false });
      const x = scratch(a.home);
      const secret = secretFile(a.home);
      await runImport(a.cfg, [x.codex, x.claude]);
      const before = await snapshot(a.cfg);
      const codex = await firstRaw(a.cfg, CODEX_PARENT_ID);
      const claude = await firstRaw(a.cfg, CLAUDE_ID);
      for (const p of [x.codex, x.claude]) {
        rmSync(p);
        if (swap === 'symlink') symlinkSync(secret.path, p);
        else if (swap === 'fifo') execFileSync('mkfifo', [p]);
        else if (swap === 'directory') mkdirSync(p);
      }
      if (swap === 'parent-symlink') {
        // The whole directory is replaced by a link to one that holds other files of the
        // same names: every component of an imported path must still be itself.
        const other = join(a.home, 'elsewhere', 'other');
        mkdirSync(other);
        for (const p of [x.codex, x.claude])
          cpSync(secret.path, join(other, p.split('/').pop() as string));
        rmSync(x.dir, { recursive: true });
        symlinkSync(other, x.dir);
      }
      const srv = await serve(a.cfg, true);
      // The raw view: every guess of a length at offset 0 (the repro) finds nothing, and a FIFO
      // does not hang it.
      const t0 = Date.now();
      for (let len = 1; len <= secret.size + 2; len++) {
        const r = await fetch(
          new URL(`/api/raw?file=${codex.ref.fileId}&offset=0&len=${len}`, srv.url),
        );
        expect(r.status, `${swap} len ${len}`).toBe(404);
      }
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(await rawOf(a.cfg, codex.ref)).toBeNull();
      // Claude lines come from the archive: the path is not opened at all.
      expect(await withStore(a.cfg, (s) => s.query.getRaw(claude.ref))).toBe(claude.line);
      // A scan does not read it either.
      const job = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
      expect((await jobDone(srv, job.job.id)).state, swap).toBe('done');
      expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['missing', 'missing']);
      expect(await sessionStatus(a.cfg)).toEqual({
        [CLAUDE_ID]: 'source_missing',
        [CODEX_PARENT_ID]: 'source_missing',
      });
      const after = await snapshot(a.cfg);
      const noStatus = (d: unknown) =>
        JSON.stringify(d, (k, v) => (k === 'status' || k === 'revision' ? undefined : v));
      expect(noStatus(after.dump)).toBe(noStatus(before.dump));
      expect(await everything(a.cfg)).not.toContain(secret.SECRET);
      // An explicit import of the swapped path is refused as well.
      const again = (await runImport(a.cfg, [x.codex, x.claude])).report;
      expect(again.imported + again.unchanged).toBe(0);
      expect(await everything(a.cfg)).not.toContain(secret.SECRET);
    }
  }, 60_000);

  it('a path replaced by a different regular file is not taken as the imported file', async () => {
    for (const how of ['copy', 'hardlink'] as const) {
      const a = makeHome({ fixtures: false });
      const x = scratch(a.home);
      const secret = secretFile(a.home);
      await runImport(a.cfg, [x.codex, x.claude]);
      const before = await snapshot(a.cfg);
      const codex = await firstRaw(a.cfg, CODEX_PARENT_ID);
      for (const p of [x.codex, x.claude]) {
        rmSync(p);
        if (how === 'copy') cpSync(secret.path, p);
        else linkSync(secret.path, p);
      }
      // Before any scan: the raw view sees another inode and reads nothing from it.
      for (let len = 1; len <= secret.size + 2; len++) {
        expect(
          await rawOf(a.cfg, { ...codex.ref, offset: 0, len }),
          `${how} len ${len}`,
        ).not.toEqual(expect.stringContaining(secret.SECRET));
      }
      // A known record: the file there is another one → "changed" (409), not its bytes.
      expect(await rawOf(a.cfg, codex.ref)).toBe('changed');
      // A scan: not a session file any more → the registrations read as missing, rows kept.
      expect((await runIngestOnce(a.cfg)).errors).toEqual([]);
      expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['missing', 'missing']);
      expect(Object.values(await sessionStatus(a.cfg))).toEqual([
        'source_missing',
        'source_missing',
      ]);
      const rev = async () =>
        withStore(a.cfg, async (s) =>
          (await s.query.listSessions({ rootsOnly: false }, { limit: 10 })).map((z) => z.revision),
        );
      const settled = await rev();
      // …and the same bytes are not looked at again on the next scans (no churn).
      await runIngestOnce(a.cfg);
      await runIngestOnce(a.cfg);
      expect(await rev()).toEqual(settled);
      const noStatus = (d: unknown) =>
        JSON.stringify(d, (k, v) => (k === 'status' || k === 'revision' ? undefined : v));
      expect(noStatus((await snapshot(a.cfg)).dump)).toBe(noStatus(before.dump));
      expect(await everything(a.cfg)).not.toContain(secret.SECRET);
      // The Claude archive is intact: the session rebuilds from it.
      expect((await runRebuild(a.cfg, CLAUDE_ID)).outcomes).toEqual({ rebuilt: 1 });
      // The real file comes back: an import takes it up again.
      rmSync(x.codex);
      cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), x.codex);
      const back = (await runImport(a.cfg, [x.codex])).report;
      expect(back.imported + back.unchanged).toBe(1);
      expect((await sessionStatus(a.cfg))[CODEX_PARENT_ID]).toBe('ended');
      expect(noStatus((await snapshot(a.cfg)).dump)).toBe(noStatus(before.dump));
    }
  }, 60_000);

  it('a file rewritten in place, or hard-linked and then scanned, serves no raw record (same inode is not enough)', async () => {
    const guesses = async (cfg: ResolvedConfig, fileId: number, max: number) => {
      let served = 0;
      await withStore(cfg, async (s) => {
        for (let len = 1; len <= max; len++) {
          const r = await s.query
            .getRaw({ fileId, line: 0, offset: 0, len })
            .catch(() => 'changed' as const);
          if (r !== null && r !== 'changed') served++;
        }
      });
      return served;
    };
    // E: the same inode, its head overwritten with another file's line (length kept).
    for (const where of ['import', 'root'] as const) {
      const a = makeHome({ fixtures: false });
      const x = scratch(a.home);
      const secret = secretFile(a.home);
      let path = x.codex;
      if (where === 'root') {
        mkdirSync(join(a.codex, 'd'), { recursive: true });
        path = join(a.codex, 'd', CODEX_PARENT);
        cpSync(x.codex, path);
        await runIngestOnce(a.cfg);
      } else await runImport(a.cfg, [path]);
      const { ref, line } = await firstRaw(a.cfg, CODEX_PARENT_ID);
      expect(line).toBeTruthy();
      const before = statSync(path);
      writeFileSync(path, readFileSync(secret.path), { flag: 'r+' });
      expect(statSync(path).ino).toBe(before.ino);
      expect(statSync(path).size).toBe(before.size);
      // Before any scan. Imported: the checkpoint no longer describes the file → nothing is read
      // from it, neither the new head nor a record further down that did not change. Under a
      // root (the agent's own file, which it rewrites and appends to): a known record is still
      // read from the file's own bytes, and no guess at the new head is a record.
      const untouched = where === 'root' ? line : 'changed';
      expect(await guesses(a.cfg, ref.fileId, secret.size + 2), where).toBe(0);
      expect(await rawOf(a.cfg, ref)).toBe(untouched);
      // Putting the mtime back does not help (the ctime moved).
      utimesSync(path, before.atime, new Date(Math.trunc(before.mtimeMs)));
      expect(await guesses(a.cfg, ref.fileId, secret.size + 2)).toBe(0);
      expect(await rawOf(a.cfg, ref)).toBe(untouched);
      if (where === 'import') {
        // After a scan: not the imported file any more → missing, still nothing served.
        await runIngestOnce(a.cfg);
        expect((await fileRows(a.cfg)).map((r) => r.status)).toEqual(['missing']);
        expect(await guesses(a.cfg, ref.fileId, secret.size + 2)).toBe(0);
        expect(await rawOf(a.cfg, ref)).toBeNull();
        expect(await everything(a.cfg)).not.toContain(secret.SECRET);
      }
    }
    // D: a hard link to another file at the imported path, then a scan (which records the
    // stat of what it refused): the registration is missing, and a missing file is not read.
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    const secret = secretFile(a.home);
    await runImport(a.cfg, [x.codex]);
    const { ref } = await firstRaw(a.cfg, CODEX_PARENT_ID);
    rmSync(x.codex);
    linkSync(secret.path, x.codex);
    expect(await guesses(a.cfg, ref.fileId, secret.size + 2)).toBe(0);
    expect(await rawOf(a.cfg, ref)).toBe('changed');
    await runIngestOnce(a.cfg);
    const row = await withStore(a.cfg, async (s) => (await s.ingest.listFiles())[0]);
    expect(row).toMatchObject({ status: 'missing', ino: statSync(secret.path).ino });
    expect(await guesses(a.cfg, ref.fileId, secret.size + 2)).toBe(0);
    expect(await rawOf(a.cfg, ref)).toBeNull();
    expect(await everything(a.cfg)).not.toContain(secret.SECRET);
    // The same under a root: the hard-linked file is another inode → no known record is read
    // from it before the scan.
    const b = makeHome({ fixtures: false });
    mkdirSync(join(b.codex, 'd'), { recursive: true });
    const rooted = join(b.codex, 'd', CODEX_PARENT);
    cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), rooted);
    await runIngestOnce(b.cfg);
    const r = await firstRaw(b.cfg, CODEX_PARENT_ID);
    const other = secretFile(b.home);
    rmSync(rooted);
    linkSync(other.path, rooted);
    expect(await rawOf(b.cfg, r.ref)).toBe('changed');
    expect(await guesses(b.cfg, r.ref.fileId, other.size + 2)).toBe(0);
  });

  it('appending: a root file keeps serving its records without a scan; an imported one answers 409 until the next scan', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    mkdirSync(join(a.codex, 'd'), { recursive: true });
    const rooted = join(a.codex, 'd', CODEX_CHILD);
    cpSync(join(FIX, CODEX_DAY, CODEX_CHILD), rooted);
    await runIngestOnce(a.cfg);
    await runImport(a.cfg, [x.codex]);
    const CHILD = 'codex:01a157ee-e427-78f2-bcd2-496f9f45080c' as SessionId;
    const root = await firstRaw(a.cfg, CHILD);
    const imported = await firstRaw(a.cfg, CODEX_PARENT_ID);
    const srv = await serve(a.cfg, true);
    const get = (ref: { fileId: number; offset: number; len: number }) =>
      fetch(new URL(`/api/raw?file=${ref.fileId}&offset=${ref.offset}&len=${ref.len}`, srv.url));
    expect((await get(root.ref)).status).toBe(200);
    expect((await get(imported.ref)).status).toBe(200);
    // Both files get a new line (a running session writes one every moment).
    const more = `${JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'x' } })}\n`;
    for (let i = 0; i < 3; i++) {
      writeFileSync(rooted, more, { flag: 'a' });
      writeFileSync(x.codex, more, { flag: 'a' });
      // Under a root: still served, with no scan in between.
      const r = await get(root.ref);
      expect(r.status).toBe(200);
      expect(JSON.stringify(((await r.json()) as { json: unknown }).json)).toBe(
        JSON.stringify(JSON.parse(root.line as string)),
      );
      // Imported: known and present, but changed since the last import → 409 that says so.
      const c = await get(imported.ref);
      expect(c.status).toBe(409);
      expect(await c.json()).toEqual({
        error: {
          code: 'source_changed',
          message: '源文件在上次导入之后有变化，下一次扫描后可以查看原始记录',
        },
      });
    }
    // A range that is no record is still 404 (not 409), and so is a deleted source.
    const no = await get({ ...imported.ref, len: imported.ref.len - 1 });
    expect(no.status).toBe(404);
    expect(((await no.json()) as { error: { message: string } }).error.message).toMatch(
      /^原始记录不可用/,
    );
    // The next scan reads the appended lines; the record is readable again.
    const job = (await (await post(srv, '/api/ingest/scan')).json()) as IngestJobResponse;
    expect((await jobDone(srv, job.job.id)).scan?.outcomes).toEqual({ ingested: 2 });
    expect((await get(imported.ref)).status).toBe(200);
    expect((await get(root.ref)).status).toBe(200);
    rmSync(x.codex);
    expect((await get(imported.ref)).status).toBe(404);
  });

  it('a raw range that is one whole line but not a ref any row carries is not served from the source file', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.codex]);
    const text = readFileSync(x.codex);
    // Every line of the file, by offset; the ones some row points at are served, no other.
    const refs = await withStore(a.cfg, async (s) => {
      const fileId = (await s.ingest.listFiles())[0]?.fileId as number;
      let served = 0;
      let refused = 0;
      let offset = 0;
      for (const l of text.toString('latin1').split('\n').slice(0, 400)) {
        if (l.length > 0) {
          (await s.query.getRaw({ fileId, line: 0, offset, len: l.length }).catch(() => null)) ===
          null
            ? refused++
            : served++;
        }
        offset += l.length + 1;
      }
      return { served, refused };
    });
    expect(refs.served).toBeGreaterThan(50);
    expect(refs.refused).toBeGreaterThan(0);
  });

  it('a rewritten transcript of the same session: a scan keeps the imported rows, an import replaces them', async () => {
    const a = makeHome({ fixtures: false });
    const x = scratch(a.home);
    await runImport(a.cfg, [x.codex]);
    const before = JSON.stringify((await snapshot(a.cfg)).dump);
    const lines = readFileSync(x.codex, 'utf8').split('\n');
    // Same thread (its session_meta stays), other content after it: not a continuation.
    writeFileSync(x.codex, `${[lines[0], ...lines.slice(40, 200)].join('\n')}\n`);
    const scan = await runIngestOnce(a.cfg);
    expect(scan.outcomes).toEqual({ missing: 1 });
    expect((await sessionStatus(a.cfg))[CODEX_PARENT_ID]).toBe('source_missing');
    const kept = sans((await snapshot(a.cfg)).dump);
    expect(kept).toBe(sans(JSON.parse(before)));
    // The refused bytes are not looked at again while they stay the same.
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({});
    expect((await sessionStatus(a.cfg))[CODEX_PARENT_ID]).toBe('source_missing');
    // The user names the path: now it is taken, and the session is rebuilt from it.
    const again = (await runImport(a.cfg, [x.codex])).report;
    expect(again).toMatchObject({ imported: 1, errors: 0 });
    expect((await sessionStatus(a.cfg))[CODEX_PARENT_ID]).toBe('ended');
    expect(JSON.stringify((await snapshot(a.cfg)).dump)).not.toBe(before);
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 1 });
  });

  it('a transcript under a root that becomes a symlink is not followed', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const secret = secretFile(a.home);
    const main = join(a.projects, 'project-1', '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl');
    const before = JSON.stringify((await snapshot(a.cfg)).dump, (k, v) =>
      k === 'status' ? '' : v,
    );
    rmSync(main);
    symlinkSync(secret.path, main);
    const r = await runIngestOnce(a.cfg);
    expect(r.errors).toEqual([]);
    expect((await sessionStatus(a.cfg))[CLAUDE_ID]).toBe('source_missing');
    expect(JSON.stringify((await snapshot(a.cfg)).dump, (k, v) => (k === 'status' ? '' : v))).toBe(
      before,
    );
    expect(await everything(a.cfg)).not.toContain(secret.SECRET);
  });
});

describe('an imported path that comes to hold another session', () => {
  it('Claude, imported again: the first session is kept (source_missing), the second is its own', async () => {
    const a = makeHome({ fixtures: false });
    const path = join(realpathSync(a.home), 'export.jsonl');
    cpSync(join(FIX, CLAUDE_MAIN), path);
    await runImport(a.cfg, [path]);
    const first = JSON.stringify((await snapshot(a.cfg)).dump, (k, v) => (k === 'status' ? '' : v));
    cpSync(join(FIX, CLAUDE_SUB_PROJECT, '3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl'), path);
    const { report } = await runImport(a.cfg, [path]);
    expect(report).toMatchObject({ imported: 1, errors: 0 });
    expect(report.files[0]?.sessionId).toBe(CLAUDE_SUB_PARENT);
    const st = await sessionStatus(a.cfg);
    expect(st[CLAUDE_ID]).toBe('source_missing');
    expect(st[CLAUDE_SUB_PARENT]).toBe('ended');
    // The first session's rows and archive are as they were.
    const old = await withStore(a.cfg, (s) =>
      dump(s, [CLAUDE_ID], ['revision', 'raw', 'resultRaw']),
    );
    expect(JSON.stringify(old, (k, v) => (k === 'status' ? '' : v))).toBe(first);
    expect((await runRebuild(a.cfg, CLAUDE_ID)).outcomes).toEqual({ rebuilt: 1 });
    const rows = await withStore(a.cfg, async (s) =>
      (await s.ingest.listFiles()).map((f) => [f.path === path, f.status, f.nativeSessionId]),
    );
    expect(rows).toEqual([
      [false, 'missing', '84210e8c-5014-42d7-b8ea-af2a43bafdcd'],
      [true, 'active', '3edfb073-612d-47e8-bb06-e4dd942889a3'],
    ]);
    // Scans leave both alone.
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await sessionStatus(a.cfg)).toMatchObject(st);
  });

  it('the replaced registration is shown by its original path, and a reset does not report its loss twice', async () => {
    const a = makeHome({ fixtures: false });
    const path = join(realpathSync(a.home), 'export.jsonl');
    cpSync(join(FIX, CLAUDE_MAIN), path);
    await runImport(a.cfg, [path]);
    cpSync(join(FIX, CLAUDE_SUB_PROJECT, '3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl'), path);
    await runImport(a.cfg, [path]);
    const imported = async () =>
      (await runDoctor(a.cfg)).find((c) => c.name === 'imported files')?.detail;
    expect(await imported()).toBe(
      '1 file(s) imported from outside the roots, 0 of them no longer exist, 1 earlier import(s) replaced by other content at the same path (those sessions read as source deleted)',
    );
    // The first session's archive is lost (as a prune would): it cannot be rebuilt any more.
    const db = new DatabaseSync(a.cfg.dbPath);
    db.exec(
      "DELETE FROM raw_chunks WHERE file_id = (SELECT id FROM files WHERE path LIKE 'replaced:%')",
    );
    db.close();
    const single = await runRebuild(a.cfg, CLAUDE_ID);
    expect(single.outcomes).toEqual({ skipped: 1 });
    expect(single.errors).toEqual([
      `session ${CLAUDE_ID} was not rebuilt: 1 source file(s) are missing and their raw archive has a gap or is incomplete (${path})`,
    ]);
    const doctor = JSON.stringify(await runDoctor(a.cfg));
    expect(doctor).not.toContain('replaced:');
    // A forced reset says once what it loses, and not again as an error of the scan after it.
    const said: string[] = [];
    const reset = await runRebuild(a.cfg, undefined, {
      resetDerived: true,
      notice: (l) => said.push(l),
    });
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(new RegExp(`1 session\\(s\\) will be lost .*: ${CLAUDE_ID}$`));
    expect(reset.errors).toEqual([]);
    expect(JSON.stringify(reset)).not.toContain('replaced:');
    expect((await sessionStatus(a.cfg))[CLAUDE_SUB_PARENT]).toBe('ended');
  });

  it('Codex, found by a plain scan: the same', async () => {
    const a = makeHome({ fixtures: false });
    const path = join(a.home, 'export.jsonl');
    cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), path);
    await runImport(a.cfg, [path]);
    const first = await withStore(a.cfg, (s) => dump(s, [CODEX_PARENT_ID], ['revision', 'status']));
    cpSync(join(FIX, CODEX_DAY, CODEX_CHILD), path);
    const scan = await runIngestOnce(a.cfg);
    expect(scan.errors).toEqual([]);
    expect(scan.outcomes).toEqual({ ingested: 1 });
    const CHILD = 'codex:01a157ee-e427-78f2-bcd2-496f9f45080c';
    expect(await sessionStatus(a.cfg)).toMatchObject({
      [CODEX_PARENT_ID]: 'source_missing',
      [CHILD]: 'ended',
    });
    expect(
      await withStore(a.cfg, (s) => dump(s, [CODEX_PARENT_ID], ['revision', 'status'])),
    ).toEqual(first);
    expect((await runImport(a.cfg, [path])).report).toMatchObject({ imported: 0, unchanged: 1 });
    expect((await runIngestOnce(a.cfg)).outcomes).toEqual({ unchanged: 1 });
  });
});

describe('copies', () => {
  it('a duplicate import registers nothing: deleting the copy changes nothing, scans keep working', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const rows = await fileRows(a.cfg);
    const x = scratch(a.home);
    const { report } = await runImport(a.cfg, [x.claude, x.codex]);
    expect(report).toMatchObject({ imported: 0, duplicates: 2, errors: 0 });
    expect(await fileRows(a.cfg)).toEqual(rows);
    rmSync(x.claude);
    rmSync(x.codex);
    for (let i = 0; i < 2; i++) {
      const r = await runIngestOnce(a.cfg);
      expect(r.errors).toEqual([]);
      expect(r.outcomes).toEqual({ unchanged: 5 });
    }
    // The file under the root goes too: one missing source, still no error.
    rmSync(join(a.projects, 'project-1', '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl'));
    expect((await runIngestOnce(a.cfg)).errors).toEqual([]);
    expect((await runIngestOnce(a.cfg)).errors).toEqual([]);
    expect((await sessionStatus(a.cfg))[CLAUDE_ID]).toBe('source_missing');
  });

  it('Claude: the longest copy stands for the session; a shorter copy under a root does not replace a longer import', async () => {
    const full = readFileSync(join(FIX, CLAUDE_MAIN), 'utf8').split('\n');
    const short = `${full.slice(0, 60).join('\n')}\n`;
    const name = '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl';
    const baseline = makeHome({ fixtures: false });
    await runImport(baseline.cfg, [scratch(baseline.home).claude]);
    const want = JSON.stringify((await snapshot(baseline.cfg)).dump);
    const state = async (h: Home) =>
      (await fileRows(h.cfg)).map((r) => `${r.imported ? 'import' : 'root'}:${r.status}`);

    // The root has 60 lines; the full copy is imported: it takes over and appends.
    const b = makeHome({ fixtures: false });
    mkdirSync(join(b.projects, 'p'), { recursive: true });
    writeFileSync(join(b.projects, 'p', name), short);
    await runIngestOnce(b.cfg);
    const x = scratch(b.home);
    expect((await runImport(b.cfg, [x.claude])).report).toMatchObject({
      imported: 1,
      duplicates: 0,
    });
    expect(await state(b)).toEqual(['root:superseded', 'import:active']);
    expect(JSON.stringify((await snapshot(b.cfg)).dump)).toBe(want);
    expect((await runIngestOnce(b.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await state(b)).toEqual(['root:superseded', 'import:active']);

    // The full copy is imported; then a 60-line copy appears under the root: nothing moves.
    const c = makeHome({ fixtures: false });
    const y = scratch(c.home);
    await runImport(c.cfg, [y.claude]);
    mkdirSync(join(c.projects, 'p'), { recursive: true });
    writeFileSync(join(c.projects, 'p', name), short);
    expect((await runIngestOnce(c.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await state(c)).toEqual(['import:active']);
    expect(JSON.stringify((await snapshot(c.cfg)).dump)).toBe(want);
    // The root copy catches up and passes the import (the session was resumed): it takes over.
    writeFileSync(join(c.projects, 'p', name), `${full.join('\n')}`);
    expect((await runIngestOnce(c.cfg)).outcomes).toEqual({ unchanged: 1 });
    expect(await state(c)).toEqual(['import:superseded', 'root:active']);
    expect(JSON.stringify((await snapshot(c.cfg)).dump)).toBe(want);
    // The longer import goes away and only a shorter root copy is left: held, rows kept.
    const d = makeHome({ fixtures: false });
    const z = scratch(d.home);
    await runImport(d.cfg, [z.claude]);
    mkdirSync(join(d.projects, 'p'), { recursive: true });
    writeFileSync(join(d.projects, 'p', name), short);
    rmSync(z.claude);
    expect((await runIngestOnce(d.cfg)).errors).toEqual([]);
    expect(await state(d)).toEqual(['import:missing']);
    expect((await sessionStatus(d.cfg))[CLAUDE_ID]).toBe('source_missing');
    expect(sans((await snapshot(d.cfg)).dump)).toBe(sans(JSON.parse(want)));
  });

  it('Codex: of two equally long copies the one under a root stays the primary', async () => {
    const a = makeHome({ fixtures: false });
    // The root copy sorts after the imported one by path; it was only the path that decided.
    mkdirSync(join(a.codex, 'zz'), { recursive: true });
    const root = join(a.codex, 'zz', CODEX_PARENT);
    cpSync(join(FIX, CODEX_DAY, CODEX_PARENT), root);
    await runIngestOnce(a.cfg);
    const copy = join(a.home, 'aaa-first-by-path.jsonl');
    cpSync(root, copy);
    const { report } = await runImport(a.cfg, [copy]);
    expect(report).toMatchObject({ imported: 0, duplicates: 1 });
    expect(report.files[0]?.detail).toBe(root);
    expect((await fileRows(a.cfg)).map((r) => [r.imported, r.status])).toEqual([[false, 'active']]);
  });
});

describe('doctor', () => {
  it('shows the mode a running server is in now, not only the configured one', async () => {
    const a = makeHome({ fixtures: false });
    const srv = await serve(a.cfg, false);
    const cfg = { ...a.cfg, port: srv.port };
    const port = async (c: ResolvedConfig) =>
      (await runDoctor(c)).find((x) => x.name === 'port') as { status: string; detail: string };
    // Live: the server owns the writer lock.
    let p = await port(cfg);
    expect(p.status).toBe('ok');
    expect(p.detail).toMatch(
      new RegExp(
        `serve is running for this database \\(pid ${process.pid}\\), ingest mode now: live$`,
      ),
    );
    // Switched at runtime: the config still says live; idle in manual mode it holds no lock.
    await post(srv, '/api/ingest/mode', { mode: 'manual' });
    expect(lockFree(a.cfg)).toBe(true);
    p = await port(cfg);
    expect(p.detail).toMatch(
      /ingest mode now: manual \(the config says live; switched for this run/,
    );
    // A server on that port for another database is not ours.
    const other = makeHome({ fixtures: false });
    p = await port({ ...other.cfg, port: srv.port });
    expect(p.status).toBe('warn');
    expect(p.detail).not.toMatch(/ingest mode now/);
  });

  it('warns that automatic pruning does not run in manual mode', async () => {
    const manual = makeHome({
      fixtures: false,
      extra: { ingest: { mode: 'manual' }, retention: { auto: true } },
    });
    const warn = (await runDoctor(manual.cfg)).find((c) => c.name === 'retention');
    expect(warn).toMatchObject({ status: 'warn' });
    expect(warn?.detail).toMatch(/only runs in live mode/);
    // No server on the port: nothing about a running mode.
    expect((await runDoctor(manual.cfg)).find((c) => c.name === 'port')?.detail).not.toMatch(
      /ingest mode now/,
    );
    const live = makeHome({ fixtures: false, extra: { retention: { auto: true } } });
    expect(
      (await runDoctor(live.cfg)).some((c) => c.name === 'retention' && c.status === 'warn'),
    ).toBe(false);
  });
});
