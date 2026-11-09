/**
 * M4 (design.md §5.5, §5.6, §6): SSE live updates end to end (append → event), resume with
 * Last-Event-ID and resync, masking of event payloads and search snippets, the search API,
 * retention (`prune`, the schedule in the writer), the Claude cleanup reminder and its settings
 * read. Temp directories only.
 */
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Coordinator } from '@agent-observer/ingest';
import type {
  CleanupReminder,
  SearchResponse,
  SessionId,
  StreamChange,
  Turn,
} from '@agent-observer/model';
import type { Change, PruneReport, Storage } from '@agent-observer/storage';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, SSE_QUEUE_MAX } from '../src/app';
import {
  claudeSettingsPath,
  cleanupReminder,
  cleanupSettingsPaths,
  managedSettingsPath,
  readCleanupPeriod,
} from '../src/cleanup';
import { ConfigError, parseConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import { runIngestOnce, runPrune } from '../src/once';
import { startServer } from '../src/serve';
import { EventHub, foldChanges, type StreamFrame } from '../src/sse';
import { acquireWriterLock } from '../src/writer-lock';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/claude-code');
const DAY = 86_400_000;

const dirs: string[] = [];
function tmp(prefix = 'ao-m4-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function copyTree(from: string, to: string): void {
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl') || e.name.endsWith('.meta.json')) {
        const t = join(to, relative(from, p));
        mkdirSync(dirname(t), { recursive: true });
        copyFileSync(p, t);
      }
    }
  };
  walk(from);
}

const SID = '00000000-0000-4000-8000-00000000f001';
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${(0xf100 + n++).toString(16).padStart(12, '0')}`;

function userLine(text: string, at: number): string {
  return `${JSON.stringify({
    type: 'user',
    uuid: uuid(),
    parentUuid: null,
    sessionId: SID,
    timestamp: new Date(at).toISOString(),
    cwd: '/tmp/live-project',
    promptSource: 'typed',
    message: { role: 'user', content: text },
  })}\n`;
}

function assistantLine(text: string, at: number, msg: string): string {
  return `${JSON.stringify({
    type: 'assistant',
    uuid: uuid(),
    parentUuid: null,
    sessionId: SID,
    timestamp: new Date(at).toISOString(),
    cwd: '/tmp/live-project',
    message: {
      model: 'claude-opus-5-5',
      id: msg,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
    },
  })}\n`;
}

/** Minimal SSE client over fetch: frames as they arrive. */
function sse(url: string, lastEventId?: string) {
  const frames: { event: string; id?: string; data?: unknown; at: number }[] = [];
  const ctl = new AbortController();
  const waiters: (() => void)[] = [];
  const done = (async () => {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: lastEventId ? { 'last-event-id': lastEventId } : {},
    });
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const reader = (r.body as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const f: { event: string; id?: string; data?: unknown; at: number } = {
          event: 'message',
          at: Date.now(),
        };
        let has = false;
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) {
            f.event = line.slice(7);
            has = true;
          } else if (line.startsWith('id: ')) f.id = line.slice(4);
          else if (line.startsWith('data: ')) f.data = JSON.parse(line.slice(6));
        }
        if (has) {
          frames.push(f);
          for (const w of waiters.splice(0)) w();
        }
      }
    }
  })().catch(() => {});
  return {
    frames,
    close() {
      ctl.abort();
      return done;
    },
    async until(pred: (f: (typeof frames)[number]) => boolean, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        const hit = frames.find(pred);
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no matching SSE frame in ${ms} ms`);
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 50);
        });
      }
    },
  };
}

describe('SSE live updates (serve, in-thread ingest)', () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  let file: string;
  let home: string;
  const SECRET = 'zzq.private@secret.example';
  const ORG = '0f0e0d0c-0b0a-4009-8807-060504030201';

  beforeAll(async () => {
    home = tmp();
    // The root path holds an account value: it reaches clients only masked (progress events).
    const root = join(home, 'projects-zzq.private');
    file = join(root, 'proj', `${SID}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const t0 = Date.now() - 60_000;
    writeFileSync(file, userLine(`first prompt mentions ${SECRET} and needle-alpha`, t0));
    const claudeJson = join(home, 'claude.json');
    writeFileSync(
      claudeJson,
      JSON.stringify({ oauthAccount: { emailAddress: SECRET, organizationUuid: ORG } }),
    );
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'db', 'observer.db') },
        sources: { 'claude-code': { roots: [root] }, codex: { enabled: false } },
        ingest: { pollIntervalMs: 250 },
        privacy: { claudeJsonPath: claudeJson },
        retention: { auto: false },
      },
      { port: 0 },
      home,
    );
    srv = await startServer({ config: cfg, ingestMode: 'thread', log: () => {} });
    for (let i = 0; i < 100; i++) {
      const st = (await (await fetch(new URL('/api/status', srv.url))).json()) as {
        ingest: { progress: { phase: string } | null };
      };
      if (st.ingest.progress?.phase === 'idle') break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }, 30_000);
  afterAll(async () => {
    await srv?.close();
  });

  it('pushes a change event within a second of an append, resumes and resyncs', async () => {
    const stream = sse(new URL('/api/stream', srv.url).href);
    // Let events of the initial import drain first.
    await new Promise((r) => setTimeout(r, 500));
    const t = Date.now();
    appendFileSync(
      file,
      assistantLine('the answer has needle-beta', t, 'msg_live0000000000000000001'),
    );
    appendFileSync(file, userLine('second prompt', t + 1));
    const ev = await stream.until(
      (f) =>
        f.at >= t &&
        f.event === 'change' &&
        (f.data as StreamChange).sessions.some(
          (s) => s.id === `claude:${SID}` && s.kinds.includes('turn'),
        ),
    );
    const latency = ev.at - t;
    // The design target is < 1 s (opt-in benchmark below: PERF=1); CI machines get slack.
    console.info(`sse: append → change event in ${latency} ms`);
    expect(latency).toBeLessThan(3000);
    // What the UI re-fetches on that event already shows the new step.
    const turns = (await (
      await fetch(new URL(`/api/sessions/${encodeURIComponent(`claude:${SID}`)}/turns`, srv.url))
    ).json()) as Turn[];
    expect(turns.reduce((k, x) => k + x.stepCount, 0)).toBeGreaterThanOrEqual(1);
    const change = ev.data as StreamChange;
    expect(Number(ev.id)).toBe(change.seq);
    // Payloads are small: ids, kinds and seqs only.
    expect(JSON.stringify(change).length).toBeLessThan(2000);
    const kinds = change.sessions.flatMap((s) => s.kinds);
    expect(kinds).toContain('session_upsert');
    // Progress events carry the root path, masked.
    const all = JSON.stringify(stream.frames);
    expect(all).not.toContain('zzq.private');
    expect(all).not.toContain('secret.example');
    await stream.close();

    // Resume: the entries after an earlier id are replayed.
    const resumed = sse(new URL('/api/stream', srv.url).href, String(change.seq - 1));
    const replay = await resumed.until((f) => f.event === 'change');
    expect(Number(replay.id)).toBeGreaterThanOrEqual(change.seq);
    await resumed.close();
    // A position past the log (another database) → resync.
    const future = sse(new URL('/api/events', srv.url).href, '999999999');
    const rs = await future.until((f) => f.event === 'resync');
    expect(Number(rs.id)).toBeLessThan(999999999);
    await future.close();
    // eslint-free log line for the report
    process.stdout.write(`[m4] SSE append→event latency ${latency} ms\n`);
  }, 20_000);

  it.skipIf(!process.env.PERF)(
    'PERF=1: median append → event latency under 1 s',
    async () => {
      const stream = sse(new URL('/api/stream', srv.url).href);
      await new Promise((r) => setTimeout(r, 500));
      const lat: number[] = [];
      for (let i = 0; i < 10; i++) {
        const t = Date.now();
        appendFileSync(file, userLine(`perf prompt ${i}`, t));
        const ev = await stream.until(
          (f) =>
            f.at >= t &&
            f.event === 'change' &&
            (f.data as StreamChange).sessions.some((x) => x.id === `claude:${SID}`),
        );
        lat.push(ev.at - t);
        await new Promise((r) => setTimeout(r, 300));
      }
      lat.sort((x, y) => x - y);
      const median = ((lat[4] ?? 0) + (lat[5] ?? 0)) / 2;
      console.info(`sse perf: median ${median} ms, max ${lat.at(-1)} ms`);
      expect(median).toBeLessThan(1000);
      await stream.close();
    },
    30_000,
  );

  it('search masks snippets, refuses account-value queries and filters', async () => {
    const get = async (q: string) =>
      (await (await fetch(new URL(`/api/search?${q}`, srv.url))).json()) as SearchResponse;
    const r = await get('q=needle-alpha');
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.sessions.map((s) => s.id)).toContain(`claude:${SID}`);
    const text = JSON.stringify(r);
    expect(text).not.toContain('secret.example');
    expect(text).toContain('[redacted:email]');
    for (const q of ['q=secret.example', `q=${encodeURIComponent(SECRET)}`, 'q=zzq.private']) {
      expect((await get(q)).hits, q).toEqual([]);
    }
    // Split values: halves, a split uuid, local-part pieces, 2-char pieces, any order,
    // phrases — nothing, on both search routes (matched against the masked text).
    const split = [
      'zzq.priv ate@secret.example',
      'ate@secret.example zzq.priv',
      '0f0e0d0c-0b0a 4009-8807-060504030201',
      '0f0e0d0c 0b0a4009',
      'zzq pri vate',
      'zz q. pr iv',
      'iv pr q. zz',
      'secret example',
      '"zzq private"',
      'needle-alpha zzq.priv',
    ];
    for (const raw of split) {
      const q = `q=${encodeURIComponent(raw)}`;
      expect((await get(q)).hits, raw).toEqual([]);
      const list = (await (await fetch(new URL(`/api/sessions?${q}`, srv.url))).json()) as {
        hits?: unknown[];
        sessions: unknown[];
      };
      expect(list.hits ?? [], raw).toEqual([]);
      expect(list.sessions, raw).toEqual([]);
    }
    // Ordinary queries still work; the visible text around a value too.
    expect((await get('q=needle-alpha%20pr')).hits.length).toBeGreaterThan(0);
    expect((await get('q=first%20prompt')).hits.length).toBeGreaterThan(0);
    expect((await get('q=needle&kind=tool_call')).hits).toEqual([]);
    expect((await get('q=needle&agent=codex')).hits).toEqual([]);
    const both = await get('q=needle&limit=1');
    expect(both.hits).toHaveLength(1);
    expect(both.nextCursor).toBeTruthy();
    const next = await get(`q=needle&limit=1&cursor=${encodeURIComponent(both.nextCursor ?? '')}`);
    expect(next.hits[0]?.cursor).not.toBe(both.hits[0]?.cursor);
    // The retention notice: automatic pruning is off by default; nothing is old enough here.
    const cleanup = (await (
      await fetch(new URL('/api/cleanup', srv.url))
    ).json()) as CleanupReminder;
    expect(cleanup.retention).toEqual({ autoPrune: false, sessions: 0, bytes: 0 });
    const bad = await fetch(new URL('/api/search?q=needle&kind=x', srv.url));
    expect(bad.status).toBe(400);
    expect((await fetch(new URL('/api/search', srv.url))).status).toBe(400);
  });

  it("the writer masks search docs with the account sources' values (index time)", async () => {
    const path = join(home, 'db', 'observer.db');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const n = (q: string) =>
        (
          db
            .prepare(
              `SELECT count(*) AS n FROM search_bodies g
               LEFT JOIN content_blocks b ON b.id = g.rowid
               WHERE lower(coalesce(g.body, b.text, '')) LIKE ?`,
            )
            .get(`%${q}%`) as { n: number }
        ).n;
      expect(n('secret.example')).toBe(0);
      expect(n('zzq.private')).toBe(0);
      expect(n('[redacted:email]')).toBeGreaterThan(0);
      const fts = (q: string) =>
        (
          db.prepare('SELECT count(*) AS n FROM search_docs WHERE search_docs MATCH ?').get(q) as {
            n: number;
          }
        ).n;
      expect(fts('"zzq" AND "q.p" AND "riv"')).toBe(0);
      expect(fts('"red" AND "act"')).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    const get = async (q: string) =>
      (await (await fetch(new URL(`/api/search?q=${q}`, srv.url))).json()) as SearchResponse;
    expect((await get('redacted')).hits.length).toBeGreaterThan(0);
  });
});

describe('EventHub', () => {
  const change = (seq: number, sessionId: string, kind: Change['kind'], payload: unknown = {}) =>
    ({ seq, sessionId: sessionId as SessionId, revision: seq, kind, payload, at: 0 }) as Change;

  it('folds entries per session and coalesces notifications into one read', async () => {
    const log: Change[] = [];
    let reads = 0;
    const hub = new EventHub({
      coalesceMs: 20,
      heartbeatMs: 60_000,
      query: {
        lastChangeSeq: async () => log.at(-1)?.seq ?? 0,
        changesSince: async (s) => {
          reads++;
          return log.filter((c) => c.seq > s);
        },
      },
    });
    const got: StreamFrame[] = [];
    await hub.subscribe(null, (f) => got.push(f));
    log.push(change(1, 'claude:a', 'session_upsert'), change(2, 'claude:a', 'turn', { seq: 3 }));
    log.push(change(3, 'claude:b', 'session_upsert'));
    for (let i = 0; i < 10; i++) hub.notify();
    await new Promise((r) => setTimeout(r, 80));
    expect(reads).toBe(1);
    expect(got).toEqual([
      {
        event: 'change',
        id: 3,
        data: {
          seq: 3,
          sessions: [
            { id: 'claude:a', revision: 2, kinds: ['session_upsert', 'turn'], turns: [3] },
            { id: 'claude:b', revision: 3, kinds: ['session_upsert'] },
          ],
        },
      },
    ]);
    // Resume from 1 replays 2..3 only.
    const late: StreamFrame[] = [];
    await hub.subscribe(1, (f) => late.push(f));
    expect(late).toHaveLength(1);
    expect((late[0] as { data: StreamChange }).data.sessions[0]).toMatchObject({ kinds: ['turn'] });
    hub.close();
    expect(foldChanges([])).toEqual([]);
  });

  it('sends resync for a trimmed position and for folds touching too many sessions', async () => {
    const log: Change[] = [change(10, 'claude:a', 'session_upsert')];
    const hub = new EventHub({
      coalesceMs: 5,
      heartbeatMs: 60_000,
      maxSessionsPerEvent: 2,
      query: {
        lastChangeSeq: async () => log.at(-1)?.seq ?? 0,
        changesSince: async (s) => (s < 5 ? 'resync' : log.filter((c) => c.seq > s)),
      },
    });
    const a: StreamFrame[] = [];
    await hub.subscribe(2, (f) => a.push(f));
    expect(a).toEqual([{ event: 'resync', id: 10, data: { seq: 10 } }]);
    for (const id of ['x', 'y', 'z']) log.push(change(log.length + 10, `claude:${id}`, 'turn'));
    hub.notify();
    await new Promise((r) => setTimeout(r, 40));
    expect(a.at(-1)).toMatchObject({ event: 'resync', id: 13 });
    hub.close();
  });

  it('keeps the Host allowlist and fails closed on the stream', async () => {
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const hub = new EventHub({ query: storage.query, heartbeatMs: 60_000 });
    const app = createApp({
      query: storage.query,
      blobs: storage.blobs,
      events: hub,
      allowedHosts: () => ['127.0.0.1:1'],
    });
    const r = await app.request('http://evil.example/api/stream', {
      headers: { host: 'evil.example' },
    });
    expect(r.status).toBe(403);
    hub.close();
    const broken = createApp({
      query: {
        ...storage.query,
        privateValues: () => Promise.reject(new Error('locked')),
      } as typeof storage.query,
      blobs: storage.blobs,
      events: new EventHub({ query: storage.query, heartbeatMs: 60_000 }),
    });
    expect((await broken.request('/api/stream')).status).toBe(500);
    await storage.close();
  });
});

describe('retention', () => {
  async function ingested(): Promise<{ cfg: ReturnType<typeof resolveConfig>; root: string }> {
    const home = tmp();
    const root = join(home, 'projects');
    copyTree(join(FIXTURES, 'subagent'), root);
    copyTree(join(FIXTURES, 'compaction'), root);
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'observer.db') },
        sources: { 'claude-code': { roots: [root] }, codex: { enabled: false } },
        retention: { pruneAfterDays: 30 },
      },
      {},
      home,
    );
    const s = await createSqliteStorage({ path: cfg.dbPath });
    await s.migrate();
    const c = new Coordinator({ repo: s.ingest, roots: { claudeCode: [root], codex: [] } });
    await c.scanOnce();
    await c.stop();
    await s.close();
    return { cfg, root };
  }

  function digest(root: string): string {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else
          out.push(
            `${relative(root, p)}:${statSync(p).size}:${statSync(p).mtimeMs}:${readFileSync(p).toString('base64').length}`,
          );
      }
    };
    walk(root);
    return out.sort().join('\n');
  }

  it('prune --dry-run reports, prune applies under the writer lock, sources stay untouched', async () => {
    const { cfg, root } = await ingested();
    const before = digest(root);
    const later = Date.now() + 365 * DAY;
    const dry = await runPrune(cfg, { dryRun: true, now: later });
    expect(dry.dryRun).toBe(true);
    expect(dry.prunedSessions.length).toBe(3);
    // The dry run works while another process holds the writer lock; the real run does not.
    const lock = acquireWriterLock(cfg.dbPath);
    expect((await runPrune(cfg, { dryRun: true, now: later })).prunedSessions).toEqual(
      dry.prunedSessions,
    );
    await expect(runPrune(cfg, { now: later })).rejects.toThrow(/another agent-observer process/);
    lock.release();
    const real: PruneReport = await runPrune(cfg, { now: later });
    expect([...real.prunedSessions].sort()).toEqual([...dry.prunedSessions].sort());
    expect(real.rawChunksRemoved).toBeGreaterThan(0);
    expect(real.bytesAfter).toBeLessThan(real.bytesBefore);
    expect(digest(root)).toBe(before);
    // A restart (a fresh writer's first scan sets every unchanged session ended) keeps them
    // pruned, writes no change entries, and the next prune finds nothing.
    const head = async () => {
      const st = await createSqliteStorage({ path: cfg.dbPath, readOnly: true });
      try {
        const sessions = await st.query.listSessions({ rootsOnly: false }, { limit: 500 });
        return { seq: await st.query.lastChangeSeq(), statuses: sessions.map((x) => x.status) };
      } finally {
        await st.close();
      }
    };
    const h0 = await head();
    expect(new Set(h0.statuses)).toEqual(new Set(['pruned']));
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
    expect(await head()).toEqual(h0);
    expect((await runPrune(cfg, { now: later })).prunedSessions).toEqual([]);
    expect(digest(root)).toBe(before);
    // Doctor's dry run now finds nothing more.
    const checks = await runDoctor(cfg);
    const ret = checks.find((c) => c.name === 'retention');
    expect(ret?.detail).toMatch(/^would prune 0 session/);
  }, 30_000);

  it('the writer prunes on a schedule (coordinator queue)', async () => {
    const { cfg, root } = await ingested();
    const s: Storage = await createSqliteStorage({ path: cfg.dbPath });
    await s.migrate();
    const reports: PruneReport[] = [];
    const c = new Coordinator({
      repo: s.ingest,
      roots: { claudeCode: [root], codex: [] },
      pollIntervalMs: 60_000,
      retention: {
        policy: { pruneAfterDays: 30, maxDbBytes: 2 ** 40, now: Date.now() + 365 * DAY },
        intervalMs: 60_000,
        firstDelayMs: 10,
      },
      onPrune: (r) => reports.push(r),
    });
    await c.start();
    for (let i = 0; i < 100 && reports.length === 0; i++)
      await new Promise((r) => setTimeout(r, 20));
    await c.stop();
    expect(reports[0]?.prunedSessions.length).toBe(3);
    const pruned = await s.query.listSessions(
      { status: ['pruned'], rootsOnly: false },
      { limit: 50 },
    );
    expect(pruned).toHaveLength(3);
    await s.close();
  }, 30_000);

  it('validates the retention config', () => {
    const ok = parseConfig(
      JSON.stringify({
        retention: {
          pruneAfterDays: 90,
          agents: { codex: { pruneAfterDays: 30 } },
          maxDbBytes: 1024 ** 3,
          intervalHours: 12,
          auto: true,
        },
      }),
    );
    const r = resolveConfig(ok, {}, '/home/x');
    expect(r.retention).toEqual({
      pruneAfterDays: 90,
      maxDbBytes: 1024 ** 3,
      // Raw API bodies have their own, shorter limit (30 days unless configured).
      rawBodiesMaxAgeDays: 30,
      agents: { codex: { pruneAfterDays: 30 } },
    });
    expect(
      resolveConfig({ retention: { rawBodies: { maxAgeDays: 7 } } }, {}, '/h').retention
        .rawBodiesMaxAgeDays,
    ).toBe(7);
    // 0: kept forever (no age limit at all); a negative number is not a setting.
    expect(
      resolveConfig(parseConfig('{"retention":{"rawBodies":{"maxAgeDays":0}}}'), {}, '/h').retention
        .rawBodiesMaxAgeDays,
    ).toBeUndefined();
    expect(() => parseConfig('{"retention":{"rawBodies":{"maxAgeDays":-1}}}')).toThrow();
    const dirs = (c: Parameters<typeof resolveConfig>[0]) =>
      resolveConfig(c, {}, '/h').rawBodiesDir;
    expect(dirs({})).toBe('/h/.agent-observer/raw-bodies');
    expect(dirs({ sources: { 'claude-code': { rawBodiesDir: '~/b' } } })).toBe('/h/b');
    expect(dirs({ sources: { 'claude-code': { enabled: false } } })).toBeNull();
    expect(() => parseConfig('{"sources":{"codex":{"rawBodiesDir":"/x"}}}')).toThrow();
    expect(r.retentionSchedule).toEqual({ intervalMs: 12 * 3_600_000 });
    expect(resolveConfig({ retention: { auto: false } }, {}, '/h').retentionSchedule).toBeNull();
    // Off unless asked for.
    expect(resolveConfig({}, {}, '/h').retentionSchedule).toBeNull();
    expect(
      resolveConfig({ retention: { intervalHours: 1 } }, {}, '/h').retentionSchedule,
    ).toBeNull();
    for (const bad of [
      { retention: { agents: { gemini: {} } } },
      { retention: { maxDbBytes: 1000 } },
      { retention: { pruneAfterDays: -1 } },
      { retention: { intervalHours: 0 } },
      { retention: { unknown: 1 } },
    ]) {
      expect(() => parseConfig(JSON.stringify(bad)), JSON.stringify(bad)).toThrow(ConfigError);
    }
  });
});

describe('Claude cleanup reminder', () => {
  it('reads only cleanupPeriodDays and lists sessions that lose (or lost) their transcript', async () => {
    const home = tmp();
    const claude = join(home, '.claude');
    const root = join(claude, 'projects');
    copyTree(join(FIXTURES, 'subagent'), root);
    copyTree(join(FIXTURES, 'compaction'), root);
    const settings = claudeSettingsPath(root);
    expect(settings).toBe(join(claude, 'settings.json'));
    expect(readCleanupPeriod([settings])).toEqual({ days: 30, source: 'default' });
    const text = JSON.stringify({ cleanupPeriodDays: 20, model: 'x', permissions: { allow: [] } });
    writeFileSync(settings, text);
    const st = statSync(settings);
    expect(readCleanupPeriod([settings])).toEqual({ days: 20, source: 'settings' });
    // Never written.
    expect(readFileSync(settings, 'utf8')).toBe(text);
    expect(statSync(settings).mtimeMs).toBe(st.mtimeMs);
    writeFileSync(join(home, 'bad.json'), '{"cleanupPeriodDays": "soon"');
    expect(readCleanupPeriod([join(home, 'bad.json')]).source).toBe('default');
    // Precedence: managed settings, then settings.local.json, then settings.json.
    const managed = join(home, 'managed-settings.json');
    expect(cleanupSettingsPaths([root], managed)).toEqual([
      managed,
      join(claude, 'settings.local.json'),
      settings,
    ]);
    writeFileSync(join(claude, 'settings.local.json'), JSON.stringify({ cleanupPeriodDays: 45 }));
    expect(readCleanupPeriod(cleanupSettingsPaths([root], managed)).days).toBe(45);
    writeFileSync(managed, JSON.stringify({ cleanupPeriodDays: 10, other: true }));
    expect(readCleanupPeriod(cleanupSettingsPaths([root], managed)).days).toBe(10);
    // A file without the key does not hide a lower one.
    writeFileSync(managed, JSON.stringify({ permissions: {} }));
    expect(readCleanupPeriod(cleanupSettingsPaths([root], managed)).days).toBe(45);
    rmSync(join(claude, 'settings.local.json'));
    expect(managedSettingsPath('linux')).toBe('/etc/claude-code/managed-settings.json');
    expect(managedSettingsPath('darwin')).toMatch(/^\/Library\/Application Support\/ClaudeCode\//);

    // One transcript was last modified 15 days ago (deleted in 5 days), one long ago.
    const main = join(root, 'project-2', '3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl');
    const other = join(root, 'project-1', '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl');
    const now = Date.now();
    utimesSync(main, new Date(now - 15 * DAY), new Date(now - 15 * DAY));
    utimesSync(other, new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    const s = await createSqliteStorage({ path: join(home, 'observer.db') });
    await s.migrate();
    const c = new Coordinator({ repo: s.ingest, roots: { claudeCode: [root], codex: [] } });
    await c.scanOnce();
    let r: CleanupReminder = await cleanupReminder(s.ingest, [root], now, {
      managedSettingsPath: null,
    });
    expect(r.cleanupPeriodDays).toBe(20);
    expect(r.expiring.map((e) => e.sessionId)).toEqual([
      'claude:3edfb073-612d-47e8-bb06-e4dd942889a3',
    ]);
    expect(Math.abs((r.expiring[0]?.deletesAt ?? 0) - (now + 5 * DAY))).toBeLessThan(2000);
    expect(r.sourceMissing).toBe(0);
    // Claude Code deleted it: the session is now listed as kept from the archive.
    rmSync(main);
    await c.scanOnce();
    await c.stop();
    r = await cleanupReminder(s.ingest, [root], now, { managedSettingsPath: null });
    expect(r.expiring).toEqual([]);
    expect(r.sourceMissing).toBe(1);
    await s.close();
  });
});

describe('SSE limits', () => {
  const change = (seq: number) =>
    ({
      seq,
      sessionId: 'claude:a' as SessionId,
      revision: seq,
      kind: 'turn',
      payload: { seq: 0 },
      at: 0,
    }) as Change;

  it('refuses clients beyond maxClients (hub null, route 503)', async () => {
    const hub = new EventHub({
      maxClients: 2,
      heartbeatMs: 60_000,
      query: { lastChangeSeq: async () => 0, changesSince: async () => [] },
    });
    const a = await hub.subscribe(null, () => {});
    const b = await hub.subscribe(null, () => {});
    expect(a).toBeTypeOf('function');
    expect(b).toBeTypeOf('function');
    expect(await hub.subscribe(null, () => {})).toBeNull();
    a?.();
    expect(await hub.subscribe(null, () => {})).toBeTypeOf('function');
    hub.close();

    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const one = new EventHub({ query: storage.query, heartbeatMs: 60_000, maxClients: 1 });
    const app = createApp({ query: storage.query, blobs: storage.blobs, events: one });
    const first = await app.request('/api/stream');
    expect(first.status).toBe(200);
    const second = await app.request('/api/stream');
    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ error: { code: 'unavailable' } });
    await first.body?.cancel();
    one.close();
    await storage.close();
  });

  it('a client that does not read gets one resync instead of an unbounded queue', async () => {
    const log: Change[] = [];
    const hub = new EventHub({
      coalesceMs: 0,
      heartbeatMs: 60_000,
      query: {
        lastChangeSeq: async () => log.at(-1)?.seq ?? 0,
        changesSince: async (s) => log.filter((c) => c.seq > s),
      },
    });
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const app = createApp({ query: storage.query, blobs: storage.blobs, events: hub });
    const r = await app.request('/api/stream');
    expect(r.status).toBe(200);
    // Nobody reads the body: frames pile up in the route's queue.
    for (let i = 1; i <= 400; i++) {
      log.push(change(i));
      hub.notify();
      await new Promise((res) => setTimeout(res, 1));
    }
    const reader = (r.body as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let text = '';
    const end = Date.now() + 3000;
    while (Date.now() < end && !/event: change\nid: 400\n/.test(text)) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((res) =>
          setTimeout(() => res({ done: true, value: undefined }), 200),
        ),
      ]);
      if (chunk.value) text += dec.decode(chunk.value);
      else if (chunk.done && text.includes('event: resync')) break;
    }
    const changes = (text.match(/event: change/g) ?? []).length;
    // The queue overflowed once at SSE_QUEUE_MAX frames: one resync, the backlog dropped.
    expect((text.match(/event: resync/g) ?? []).length).toBe(1);
    expect(changes).toBeLessThan(400);
    expect(changes).toBeLessThanOrEqual(400 - SSE_QUEUE_MAX + 8);
    await reader.cancel();
    hub.close();
    await storage.close();
  });
});

describe('search matches the masked text (design.md §6)', () => {
  it('pieces of an account value find nothing; ordinary words still do; new values apply at once', async () => {
    const home = tmp();
    const root = join(home, 'projects');
    const f = join(root, 'proj', `${SID}.jsonl`);
    mkdirSync(dirname(f), { recursive: true });
    const t0 = Date.now() - 60_000;
    writeFileSync(
      f,
      userLine('please email <johndoe@example.com> today', t0) +
        userLine('send mail to the test example group at corp, see docs.com', t0 + 1000) +
        userLine('contact <janeroe@corp.example> later', t0 + 2000),
    );
    const s = await createSqliteStorage({ path: join(home, 'observer.db') });
    await s.migrate();
    const c = new Coordinator({ repo: s.ingest, roots: { claudeCode: [root], codex: [] } });
    await c.scanOnce();
    await c.stop();
    const extra = ['johndoe@example.com'];
    const app = createApp({ query: s.query, blobs: s.blobs, extraPrivateValues: () => extra });
    const search = async (q: string) =>
      (await (await app.request(`/api/search?q=${encodeURIComponent(q)}&limit=50`)).json()) as {
        hits: { snippet: string }[];
      };
    const list = async (q: string) =>
      (await (await app.request(`/api/sessions?q=${encodeURIComponent(q)}`)).json()) as {
        hits?: unknown[];
        sessions: unknown[];
      };
    // The reviewer's repros: a piece plus an adjacent character, split halves, 2-char pieces,
    // mixed case, phrases — nothing, on both routes.
    for (const q of [
      '<johndo',
      'e.com>',
      'mail <j',
      'jo hn do',
      'johndoe@exa mple.com',
      'JohnDoe@Example',
      '"<johndoe"',
      '<johnda',
      'ohndoe@',
    ]) {
      expect((await search(q)).hits, q).toEqual([]);
      const l = await list(q);
      expect(l.hits ?? [], q).toEqual([]);
      expect(l.sessions, q).toEqual([]);
    }
    // Ordinary words that also occur in the value find their other occurrences.
    for (const q of ['mail', 'example', 'test', '.com', 'corp']) {
      const h = (await search(q)).hits;
      expect(h.length, q).toBeGreaterThan(0);
      for (const x of h) expect(x.snippet).not.toMatch(/johndoe/i);
      expect((await list(q)).sessions.length, q).toBeGreaterThan(0);
    }
    expect((await search('test example group')).hits).toHaveLength(1);
    // A value learned after indexing applies to the next query.
    expect((await search('janeroe')).hits).toHaveLength(1);
    extra.push('janeroe@corp.example');
    for (const q of ['janeroe', 'roe@corp', '<janer', 'ja ne ro']) {
      expect((await search(q)).hits, q).toEqual([]);
    }
    expect((await search('contact')).hits[0]?.snippet).toContain('[redacted:email]');
    await s.close();
  });

  it('a page cut at the candidate budget still continues (jo vs jog)', async () => {
    const home = tmp();
    const root = join(home, 'projects');
    const f = join(root, 'proj', `${SID}.jsonl`);
    mkdirSync(dirname(f), { recursive: true });
    const t0 = Date.now() - 86_400_000;
    // Three older real hits of "jo", then 5100 newer prompts where "jo" is only in the value.
    let text = '';
    for (let i = 0; i < 3; i++) text += userLine(`went for a jog ${i}`, t0 + i);
    for (let i = 0; i < 5100; i++) text += userLine(`ping <johndoe@example.com> ${i}`, t0 + 10 + i);
    writeFileSync(f, text);
    const s = await createSqliteStorage({ path: join(home, 'observer.db') });
    await s.migrate();
    const c = new Coordinator({ repo: s.ingest, roots: { claudeCode: [root], codex: [] } });
    await c.scanOnce();
    await c.stop();
    const app = createApp({
      query: s.query,
      blobs: s.blobs,
      extraPrivateValues: () => ['johndoe@example.com'],
    });
    const page = async (q: string, cursor?: string) =>
      (await (
        await app.request(
          `/api/search?q=${q}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        )
      ).json()) as SearchResponse;
    const first = await page('jo');
    // The budget (25 × 200 candidates) ran out on masked text: short page, but it goes on.
    expect(first.hits).toEqual([]);
    expect(first.nextCursor).toBeTruthy();
    const found: string[] = [];
    let cur: string | null = first.nextCursor;
    for (let n = 0; cur && n < 10; n++) {
      const p = await page('jo', cur);
      found.push(...p.hits.map((h) => h.snippet));
      cur = p.nextCursor;
    }
    expect(cur).toBeNull();
    expect(found).toHaveLength(3);
    for (const x of found) expect(x).toMatch(/jog/);
    expect((await page('jog')).hits).toHaveLength(3);
    await s.close();
  }, 120_000);
});

describe('serve --no-ingest', () => {
  it('migrates under the writer lock only briefly, and starts next to a running writer', async () => {
    const home = tmp();
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'db', 'observer.db') },
        sources: { 'claude-code': { roots: [join(home, 'p')] }, codex: { enabled: false } },
        privacy: { claudeJsonPath: join(home, 'none.json') },
      },
      { port: 0 },
      home,
    );
    const a = await startServer({ config: cfg, noIngest: true, log: () => {} });
    // The lock is free again while it serves.
    acquireWriterLock(cfg.dbPath).release();
    await a.close();
    // A writer holds the lock: the read-only server skips the migration and still starts.
    const lock = acquireWriterLock(cfg.dbPath);
    try {
      const b = await startServer({ config: cfg, noIngest: true, log: () => {} });
      expect((await fetch(new URL('/api/status', b.url))).status).toBe(200);
      await b.close();
    } finally {
      lock.release();
    }
  });
});
