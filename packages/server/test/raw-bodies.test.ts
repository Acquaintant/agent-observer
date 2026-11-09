/**
 * Claude Code's raw API bodies end to end (design.md §4.4, §5.3, §5.6, §6): the directory is
 * followed, bodies are linked to steps and to the compaction in either order, stored as shared
 * pieces, aged out by retention, served masked. Temp copies of `fixtures/claude-code/raw-bodies`
 * only; nothing in a raw-bodies directory is ever written by the code under test.
 */
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ingestRawBodies, RAW_BODY_PENDING_MS } from '@agent-observer/ingest';
import type { RawBodiesStatus, RawBodyResponse, SessionId } from '@agent-observer/model';
import { dump } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { type ConfigFile, type ResolvedConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import {
  formatOnceReport,
  formatRestoreReport,
  runIngestOnce,
  runPrune,
  runRebuild,
  runRestoreRawBodies,
} from '../src/once';
import { rawBodiesStatus } from '../src/raw-bodies-status';

const FIX = join(import.meta.dirname, '../../../fixtures/claude-code/raw-bodies');
const UUID = '81ef124f-c95f-4fde-8182-b1b52230c0ce';
const SID = `claude:${UUID}` as SessionId;
const COMPACTION = `${SID}#k0`;
const DAY = 86_400_000;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Home {
  home: string;
  projects: string;
  bodies: string;
  cfg: ResolvedConfig;
}

/** A home with (optionally) the transcript under its root and the bodies directory. */
function makeHome(opts: { transcript?: boolean; bodies?: boolean; extra?: ConfigFile } = {}): Home {
  const home = mkdtempSync(join(tmpdir(), 'ao-raw-'));
  dirs.push(home);
  const projects = join(home, 'projects');
  const bodies = join(home, 'raw-bodies');
  mkdirSync(projects, { recursive: true });
  if (opts.transcript !== false)
    cpSync(join(FIX, 'project-1'), join(projects, 'project-1'), { recursive: true });
  if (opts.bodies !== false) cpSync(join(FIX, 'raw-bodies'), bodies, { recursive: true });
  const cfg = resolveConfig(
    {
      storage: { path: join(home, 'db', 'observer.db') },
      sources: {
        'claude-code': { roots: [projects], rawBodiesDir: bodies },
        codex: { enabled: false },
      },
      privacy: { claudeJsonPath: join(home, 'none.json') },
      // The fixture is older than a month: these tests are about bodies, not about their age.
      retention: { rawBodies: { maxAgeDays: 36_500 } },
      ...opts.extra,
    },
    {},
    home,
  );
  return { home, projects, bodies, cfg };
}

/** The same home with other settings (what a changed config file would give). */
function makeHomeConfig(a: Home, extra: ConfigFile): ResolvedConfig {
  return resolveConfig(
    {
      storage: { path: a.cfg.dbPath },
      sources: {
        'claude-code': { roots: [a.projects], rawBodiesDir: a.bodies },
        codex: { enabled: false },
      },
      privacy: { claudeJsonPath: join(a.home, 'none.json') },
      ...extra,
    },
    {},
    a.home,
  );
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

const stats = (cfg: ResolvedConfig) =>
  withStore(cfg, async (s) => {
    const { fileNames, storedBytes, firstAt, lastAt, lastExpiry, ...rest } =
      await s.query.getRawBodyStats();
    return rest;
  });

/** Every body the session's steps and compaction have, as the API would give them. */
async function bodies(cfg: ResolvedConfig) {
  return withStore(cfg, async (s) => {
    const out: Record<string, RawBodyResponse> = {};
    for (let seq = 0; seq < 5; seq++)
      out[`step${seq}`] = await s.query.getRawBody({ sessionId: SID, stepSeq: seq });
    out.compaction = await s.query.getRawBody({ sessionId: SID, compactionSeq: 0 });
    return out;
  });
}

const sql = <T>(cfg: ResolvedConfig, q: string): T[] => {
  const d = new DatabaseSync(cfg.dbPath, { readOnly: true });
  try {
    return d.prepare(q).all() as T[];
  } finally {
    d.close();
  }
};

/** Bytes of every file in a directory: what must never change. */
const fingerprint = (dir: string) =>
  readdirSync(dir)
    .sort()
    .map((n) => `${n}:${statSync(join(dir, n)).size}:${statSync(join(dir, n)).mtimeMs}`);

describe('raw bodies: ingest and linking', () => {
  it('links every captured call: steps by message id, the compact call to the compaction', async () => {
    const a = makeHome();
    const before = fingerprint(a.bodies);
    const r = await runIngestOnce(a.cfg);
    expect(r.errors).toEqual([]);
    expect(await stats(a.cfg)).toEqual({
      indexLines: 6,
      badLines: 0,
      linked: 6,
      unlinked: 0,
      expired: 0,
      pruned: 0,
      missing: 0,
      pending: 0,
    });
    const b = await bodies(a.cfg);
    // A new process starts a thread with the whole context; inside a turn only what is new goes.
    expect(Object.values(b).map((x) => x.body?.thread?.type)).toEqual([
      'create',
      'continue',
      'create',
      'continue',
      'create',
      undefined,
    ]);
    expect(Object.values(b).map((x) => x.body?.querySource)).toEqual([
      'sdk',
      'sdk',
      'sdk',
      'sdk',
      'sdk',
      'compact',
    ]);
    const s0 = b.step0?.body;
    expect(s0?.request?.parts.filter((p) => p.kind === 'tool')).toHaveLength(12);
    expect(s0?.request?.parts.filter((p) => p.kind === 'system')).toHaveLength(4);
    expect(s0?.request?.parts.filter((p) => p.kind === 'message').map((p) => p.role)).toEqual([
      'user',
      'system',
    ]);
    expect(s0?.request?.bytes).toBe(
      statSync(
        join(
          a.bodies,
          readFileSync(join(a.bodies, 'index.jsonl'), 'utf8')
            .split('\n')
            .map((l) => JSON.parse(l || '{}') as { request_file?: string })[0]?.request_file ?? '',
        ),
      ).size,
    );
    expect(s0?.request?.params).toMatchObject({ max_tokens: 128000 });
    // The account ids of metadata.user_id are not kept anywhere.
    expect(JSON.stringify(s0?.request?.params)).not.toContain('user_id');
    // What the model was sent, from the bodies: a `continue` request adds the thread before it.
    expect(s0?.exact).toMatchObject({ messages: 2, tools: 12, complete: true });
    expect(b.step1?.body?.exact).toMatchObject({ messages: 5, tools: 12, complete: true });
    expect(b.step2?.body?.exact).toMatchObject({ messages: 8, complete: true });
    // Of the response before a `continue` request only its content counts (what goes back as
    // the assistant message), not the whole response file with its envelope and usage.
    const e1 = b.step1?.body?.exact;
    const own = (r: RawBodyResponse | undefined) =>
      (r?.body?.request?.parts ?? [])
        .filter((p) => p.kind === 'message')
        .reduce((n, p) => n + p.bytes, 0);
    expect(e1?.priorResponseBytes).toBeGreaterThan(0);
    expect(e1?.priorResponseBytes).toBeLessThan(s0?.response?.bytes ?? 0);
    expect(e1?.messageBytes).toBe(own(b.step0) + own(b.step1) + (e1?.priorResponseBytes ?? 0));
    expect(s0?.exact?.priorResponseBytes).toBe(0);
    // The compaction: its real prompt and the summary as generated; the missing list shrinks.
    const k = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    expect(k.rawBody?.prompt?.bytes).toBeGreaterThan(1000);
    expect(k.rawBody?.response?.bytes).toBeGreaterThan(1000);
    expect(k.compaction.missing).not.toContain('prompt');
    expect(k.compaction.missing).not.toContain('rawOutput');
    // The request put back together is the file's JSON (minus metadata.user_id).
    const whole = await withStore(a.cfg, (s) =>
      s.query.getRawBodyJson({ sessionId: SID, stepSeq: 2 }, 'request'),
    );
    const line = readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n')[2] as string;
    const file = JSON.parse(
      readFileSync(
        join(a.bodies, (JSON.parse(line) as { request_file: string }).request_file),
        'utf8',
      ),
    ) as Record<string, unknown>;
    // Key for key and in the same order; `metadata` held nothing but the account ids.
    expect(JSON.stringify(whole)).toBe(JSON.stringify({ ...file, metadata: {} }));
    // A second pass changes nothing, and the directory was only read.
    const again = await runIngestOnce(a.cfg);
    expect(again.outcomes).toEqual({ unchanged: 1 });
    expect(await bodies(a.cfg)).toEqual(b);
    expect(fingerprint(a.bodies)).toEqual(before);
  });

  it('shares what requests repeat: far fewer stored bytes than the files', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const onDisk = readdirSync(a.bodies)
      .filter((n) => n.endsWith('.json'))
      .reduce((n, f) => n + statSync(join(a.bodies, f)).size, 0);
    const parts = sql<{ n: number; d: number }>(
      a.cfg,
      'SELECT count(*) AS n, count(DISTINCT blob_id) AS d FROM raw_body_parts',
    )[0];
    // Four requests carry the same 12 tools and nearly the same system prompt.
    expect(parts?.n).toBeGreaterThan(90);
    expect(parts?.d).toBeLessThan((parts?.n ?? 0) / 2);
    const stored = (await withStore(a.cfg, (s) => s.query.getRawBodyStats())).storedBytes;
    expect(stored).toBeLessThan(onDisk / 2);
  });

  it('either order, in pieces, twice: the same links', async () => {
    const whole = makeHome();
    await runIngestOnce(whole.cfg);
    const want = await bodies(whole.cfg);
    const wantDump = await withStore(whole.cfg, (s) =>
      dump(s, [SID], ['revision', 'raw', 'resultRaw']),
    );

    // Bodies first (the session is not ingested yet), then the transcript.
    const a = makeHome({ transcript: false });
    await runIngestOnce(a.cfg);
    expect(await stats(a.cfg)).toMatchObject({ linked: 0, unlinked: 6 });
    cpSync(join(FIX, 'project-1'), join(a.projects, 'project-1'), { recursive: true });
    await runIngestOnce(a.cfg);
    expect(await stats(a.cfg)).toMatchObject({ linked: 6, unlinked: 0 });
    expect(await bodies(a.cfg)).toEqual(want);

    // The index appended line by line (with a half-written last line in between).
    const b = makeHome({ bodies: false });
    mkdirSync(b.bodies);
    for (const n of readdirSync(join(FIX, 'raw-bodies'))) {
      if (n !== 'index.jsonl') cpSync(join(FIX, 'raw-bodies', n), join(b.bodies, n));
    }
    const lines = readFileSync(join(FIX, 'raw-bodies', 'index.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean);
    for (const [i, l] of lines.entries()) {
      appendFileSync(join(b.bodies, 'index.jsonl'), l.slice(0, 40));
      await runIngestOnce(b.cfg);
      // A line without its newline is not read yet.
      expect((await stats(b.cfg)).indexLines).toBe(i);
      appendFileSync(join(b.bodies, 'index.jsonl'), `${l.slice(40)}\n`);
      await runIngestOnce(b.cfg);
      expect((await stats(b.cfg)).indexLines).toBe(i + 1);
    }
    expect(await bodies(b.cfg)).toEqual(want);
    expect(await withStore(b.cfg, (s) => dump(s, [SID], ['revision', 'raw', 'resultRaw']))).toEqual(
      wantDump,
    );
    await runIngestOnce(b.cfg);
    expect(await bodies(b.cfg)).toEqual(want);
    expect(sql<{ n: number }>(b.cfg, 'SELECT count(*) AS n FROM raw_bodies')[0]?.n).toBe(6);
  });

  it('survives a rebuild and a derived reset, also after the directory was cleaned', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const want = await bodies(a.cfg);
    expect((await runRebuild(a.cfg, SID)).outcomes).toEqual({ rebuilt: 1 });
    expect(await bodies(a.cfg)).toEqual(want);
    // The user cleans the directory: what was imported stays, and is linked again after a reset.
    rmSync(a.bodies, { recursive: true });
    const said: string[] = [];
    const r = await runRebuild(a.cfg, undefined, {
      resetDerived: true,
      notice: (l) => said.push(l),
    });
    expect(r.errors).toEqual([]);
    expect(said[0]).toMatch(/0 session\(s\) will be lost/);
    expect(await bodies(a.cfg)).toEqual(want);
    expect(await stats(a.cfg)).toMatchObject({ linked: 6, unlinked: 0, missing: 0 });
  });
});

describe('raw bodies: what the directory may look like', () => {
  const INDEX = (a: Home) => join(a.bodies, 'index.jsonl');
  const entry = (over: Record<string, unknown>) =>
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      session_id: UUID,
      query_source: 'sdk',
      model: 'm',
      request_id: 'req_x',
      message_id: 'msg_x',
      message_uuid: '00000000-0000-4000-8000-000000000000',
      request_file: 'x.request.json',
      response_file: 'req_x.response.json',
      ...over,
    })}\n`;

  it('skips and counts lines it cannot read; keeps unknown fields and query sources', async () => {
    const a = makeHome();
    writeFileSync(
      join(a.bodies, 'n.request.json'),
      JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        brand_new: { a: 1 },
      }),
    );
    writeFileSync(
      join(a.bodies, 'req_n.response.json'),
      JSON.stringify({ id: 'msg_n', content: [] }),
    );
    appendFileSync(
      INDEX(a),
      [
        'not json at all\n',
        '{"timestamp":"2026-01-01T00:00:00Z"}\n',
        '[1,2,3]\n',
        '{"session_id":"not-a-uuid","request_id":"req_q"}\n',
        entry({
          request_id: 'req_n',
          message_id: 'msg_n',
          query_source: 'something_new',
          request_file: 'n.request.json',
          response_file: 'req_n.response.json',
          future_field: { x: 1 },
        }),
      ].join(''),
    );
    const r = await runIngestOnce(a.cfg);
    expect(r.errors).toEqual([]);
    expect(await stats(a.cfg)).toMatchObject({
      indexLines: 11,
      badLines: 4,
      linked: 6,
      unlinked: 1,
    });
    const row = sql<{ query_source: string; extra: string; params: string; status: string }>(
      a.cfg,
      "SELECT query_source, extra, params, status FROM raw_bodies WHERE request_id = 'req_n'",
    )[0];
    expect(row).toMatchObject({ query_source: 'something_new', status: 'ok' });
    expect(JSON.parse(row?.extra ?? '{}')).toEqual({ future_field: { x: 1 } });
    expect(JSON.parse(row?.params ?? '{}')).toEqual({ model: 'm', brand_new: { a: 1 } });
    const doctor = (await runDoctor(a.cfg)).filter((c) => c.name === 'raw bodies');
    expect(doctor.map((c) => c.status)).toEqual(['ok', 'warn']);
    expect(doctor[0]?.detail).toMatch(/6 linked, 1 not linked to a step/);
    expect(doctor[0]?.detail).toMatch(/never deletes anything there; it is yours to clean/);
    expect(doctor[1]?.detail).toMatch(/^4 index line\(s\) could not be read/);
  });

  it('a file the index names that is not there: waited for, then given up; one that comes is taken', async () => {
    const a = makeHome({ transcript: false, bodies: false });
    mkdirSync(a.bodies);
    const req = JSON.stringify({ model: 'm', messages: [] });
    // late: its files appear after the index line. never: they do not. old: named long ago.
    writeFileSync(
      INDEX(a),
      entry({
        request_id: 'req_late',
        request_file: 'late.request.json',
        response_file: 'req_late.response.json',
      }) +
        entry({
          request_id: 'req_never',
          request_file: 'never.request.json',
          response_file: 'req_never.response.json',
        }) +
        entry({
          request_id: 'req_half',
          request_file: 'half.request.json',
          response_file: 'req_half.response.json',
        }) +
        entry({
          request_id: 'req_old',
          timestamp: new Date(Date.now() - 3_600_000).toISOString(),
          request_file: 'old.request.json',
          response_file: 'req_old.response.json',
        }),
    );
    writeFileSync(join(a.bodies, 'half.request.json'), req);
    await runIngestOnce(a.cfg);
    const status = () =>
      Object.fromEntries(
        sql<{ request_id: string; status: string }>(
          a.cfg,
          'SELECT request_id, status FROM raw_bodies',
        ).map((r) => [r.request_id, r.status]),
      );
    const waiting = {
      req_late: 'pending',
      req_never: 'pending',
      req_half: 'pending',
      // Named an hour ago and still not there: the directory was cleaned. Not waited for.
      req_old: 'request_missing',
    };
    expect(status()).toEqual(waiting);
    // Every file event is a pass: twenty of them within the second give nothing up, and look
    // at nothing again while the files look the same.
    const attempts = () =>
      sql<{ n: number }>(a.cfg, 'SELECT sum(attempts) AS n FROM raw_bodies')[0]?.n;
    const looked = attempts();
    for (let i = 0; i < 20; i++) await runIngestOnce(a.cfg);
    expect(status()).toEqual(waiting);
    expect(attempts()).toBe(looked);
    writeFileSync(join(a.bodies, 'late.request.json'), req);
    writeFileSync(join(a.bodies, 'req_late.response.json'), '{"id":"msg_x"}');
    await runIngestOnce(a.cfg);
    expect(status()).toMatchObject({ req_late: 'ok', req_never: 'pending', req_half: 'pending' });
    // Ten minutes after the calls the wait is over (the same pass, with the clock moved on).
    const at = async (ms: number) => {
      const s = await createSqliteStorage({ path: a.cfg.dbPath });
      try {
        return await ingestRawBodies(
          { repo: s.ingest, now: () => Date.now() + ms },
          { dir: a.bodies },
        );
      } finally {
        await s.close();
      }
    };
    expect(await at(RAW_BODY_PENDING_MS - 30_000)).toMatchObject({ pending: 2, missing: 0 });
    expect(await at(RAW_BODY_PENDING_MS + 1000)).toMatchObject({ pending: 0, missing: 2 });
    expect(status()).toEqual({
      req_late: 'ok',
      req_never: 'request_missing',
      req_half: 'response_missing',
      req_old: 'request_missing',
    });
    expect(await stats(a.cfg)).toMatchObject({ unlinked: 1, missing: 3, pending: 0 });
    // Later passes do not look again…
    const n = attempts();
    for (let i = 0; i < 3; i++) await runIngestOnce(a.cfg);
    expect(attempts()).toBe(n);
    // …until a file with the name of one of them is there after all: any later scan takes it.
    writeFileSync(join(a.bodies, 'old.request.json'), req);
    await runIngestOnce(a.cfg);
    expect(status()).toMatchObject({ req_old: 'response_missing' });
    writeFileSync(join(a.bodies, 'req_old.response.json'), '{"id":"msg_y"}');
    writeFileSync(join(a.bodies, 'req_half.response.json'), '{"id":"msg_z"}');
    await runIngestOnce(a.cfg);
    expect(status()).toEqual({
      req_late: 'ok',
      req_never: 'request_missing',
      req_half: 'ok',
      req_old: 'ok',
    });
    expect(await stats(a.cfg)).toMatchObject({ unlinked: 3, missing: 1, pending: 0 });
  });

  it('only plain body files in the directory are opened: no links, no paths, nothing oversized', async () => {
    const a = makeHome({ transcript: false, bodies: false });
    mkdirSync(a.bodies);
    const secret = join(a.home, 'secret.json');
    writeFileSync(
      secret,
      JSON.stringify({
        model: 'SECRET-MODEL',
        messages: [{ role: 'user', content: 'SECRET-CONTENT' }],
      }),
    );
    symlinkSync(secret, join(a.bodies, 'link.request.json'));
    writeFileSync(join(a.bodies, 'ok.response.json'), '{}');
    writeFileSync(
      INDEX(a),
      entry({
        request_id: 'req_link',
        timestamp: '2020-01-01T00:00:00Z',
        request_file: 'link.request.json',
        response_file: 'ok.response.json',
      }) +
        entry({
          request_id: 'req_path',
          timestamp: '2020-01-01T00:00:00Z',
          request_file: '../secret.json',
          response_file: 'ok.response.json',
        }) +
        entry({
          request_id: 'req_abs',
          timestamp: '2020-01-01T00:00:00Z',
          request_file: secret,
          response_file: 'ok.response.json',
        }),
    );
    await runIngestOnce(a.cfg);
    expect(
      sql<{ status: string }>(a.cfg, 'SELECT status FROM raw_bodies').map((r) => r.status),
    ).toEqual(['request_missing', 'request_missing', 'request_missing']);
    const db = readFileSync(a.cfg.dbPath).toString('latin1');
    expect(db).not.toContain('SECRET-CONTENT');
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_body_parts')[0]?.n).toBe(0);
  });

  it('an index that starts again (the directory was cleaned) is read from its start; body files without a line are counted', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const want = await bodies(a.cfg);
    // Cleaned: only two lines and their files are written again, plus a stray body file.
    const lines = readFileSync(INDEX(a), 'utf8').split('\n').filter(Boolean);
    writeFileSync(INDEX(a), `${lines.slice(0, 2).join('\n')}\n`);
    writeFileSync(join(a.bodies, 'stray.request.json'), '{}');
    await runIngestOnce(a.cfg);
    expect(await bodies(a.cfg)).toEqual(want);
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_bodies')[0]?.n).toBe(6);
    const st: RawBodiesStatus = await withStore(a.cfg, (s) => rawBodiesStatus(a.cfg, s.query));
    expect(st).toMatchObject({ exists: true, unindexed: 1, indexLines: 2, badLines: 0 });
    expect(st.bodies).toEqual({
      linked: 6,
      unlinked: 0,
      expired: 0,
      pruned: 0,
      missing: 0,
      pending: 0,
    });
    expect(st).toMatchObject({ everCaptured: true, lastExpiry: null });
    expect(st.files).toBe(readdirSync(a.bodies).length);
    expect(st.envLine).toBe(`export OTEL_LOG_RAW_API_BODIES=file:${a.bodies}`);
    expect(st.settingsLine).toBe(`"env": { "OTEL_LOG_RAW_API_BODIES": "file:${a.bodies}" }`);
  });

  it('the directory is gone but bodies are stored: doctor says what is still there', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    rmSync(a.bodies, { recursive: true });
    await runIngestOnce(a.cfg);
    const detail = (await runDoctor(a.cfg)).find((c) => c.name === 'raw bodies')?.detail ?? '';
    expect(detail).toMatch(/^not capturing \(.* does not exist\)\./);
    expect(detail).toMatch(
      /6 call\(s\) captured earlier are still stored \(\d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d\): 6 linked, 0 not linked to a step, 0 past their retention/,
    );
    expect(detail).toMatch(/MiB in the database; stored content is /);
    const st = await withStore(a.cfg, (s) => rawBodiesStatus(a.cfg, s.query));
    expect(st).toMatchObject({ exists: false, everCaptured: true });
    expect(st.firstAt).toBeLessThanOrEqual(st.lastAt ?? 0);
  });

  it('is inactive without the directory; doctor says how to turn it on and never does it itself', async () => {
    const a = makeHome({ bodies: false });
    const r = await runIngestOnce(a.cfg);
    expect(r.errors).toEqual([]);
    expect(await stats(a.cfg)).toMatchObject({ indexLines: 0, linked: 0 });
    expect((await bodies(a.cfg)).step0).toEqual({ body: null, absent: 'not_captured' });
    const check = (await runDoctor(a.cfg)).find((c) => c.name === 'raw bodies');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toMatch(/^not capturing \(.*raw-bodies does not exist\)\. Optional:/);
    expect(check?.detail).toContain(`export OTEL_LOG_RAW_API_BODIES=file:${a.bodies}`);
    expect(check?.detail).toMatch(
      /agent-observer never sets it\. Undocumented: may change between Claude Code versions/,
    );
    expect(() => statSync(a.bodies)).toThrow();
  });
});

describe('raw bodies: retention', () => {
  it('prune drops the content of bodies past their age; what was derived stays', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const before = await bodies(a.cfg);
    const at = before.step4?.body?.at as number;
    const policy = (days: number, extra: object = {}) => ({
      ...a.cfg,
      retention: { ...a.cfg.retention, rawBodiesMaxAgeDays: days, ...extra },
    });
    // Not old enough yet.
    const young = Math.ceil((Date.now() - at) / DAY) + 5;
    expect((await runPrune(policy(young), { dryRun: true })).rawBodiesExpired).toBe(0);
    // Past the limit: the dry run counts, the run drops.
    const old = Math.max(0.001, (Date.now() - at) / DAY - 0.001);
    const dry = await runPrune(policy(old), { dryRun: true });
    expect(dry.rawBodiesExpired).toBe(6);
    expect(await bodies(a.cfg)).toEqual(before);
    const blobs = () => sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM blobs')[0]?.n ?? 0;
    const had = blobs();
    const run = await runPrune(policy(old));
    expect(run.rawBodiesExpired).toBe(6);
    expect(run.blobsRemoved).toBeGreaterThan(40);
    expect(blobs()).toBe(had - run.blobsRemoved);
    expect(await stats(a.cfg)).toMatchObject({ linked: 0, expired: 6 });
    const after = await bodies(a.cfg);
    expect(after.step0).toMatchObject({
      absent: 'expired',
      body: { querySource: 'sdk', requestId: before.step0?.body?.requestId },
    });
    expect(after.step0?.body?.request).toBeUndefined();
    expect(after.step0?.body?.response).toBeUndefined();
    // The compaction keeps its prompt (derived text); the raw summary response is gone.
    const k = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    expect(k.rawBody?.prompt?.bytes).toBe(before.compaction?.body?.prompt?.bytes);
    expect(k.rawBody?.response).toBeUndefined();
    expect(k.compaction.missing).toContain('rawOutput');
    expect(k.compaction.missing).not.toContain('prompt');
    expect(
      await withStore(a.cfg, (s) =>
        s.query.getRawBodyJson({ sessionId: SID, stepSeq: 0 }, 'request'),
      ),
    ).toBeNull();
    // The files are still there (never deleted), and are not imported again: not by a scan,
    // not by a rebuild, not after a derived reset.
    expect(readdirSync(a.bodies)).toHaveLength(13);
    const strict = policy(old);
    await runIngestOnce(strict);
    await runRebuild(strict);
    await runRebuild(strict, undefined, { resetDerived: true });
    expect(await stats(strict)).toMatchObject({ linked: 0, expired: 6 });
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_body_parts')[0]?.n).toBe(0);
    expect(run.prunedSessions).toEqual([]);
  });

  it('bodies older than the limit are not imported in the first place', async () => {
    const a = makeHome({ extra: { retention: { rawBodies: { maxAgeDays: 0.001 } } } });
    await runIngestOnce(a.cfg);
    expect(await stats(a.cfg)).toMatchObject({ indexLines: 6, linked: 0, expired: 6 });
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_body_parts')[0]?.n).toBe(0);
    expect((await bodies(a.cfg)).step0?.absent).toBe('expired');
    expect((await runDoctor(a.cfg)).find((c) => c.name === 'raw bodies')?.detail).toMatch(
      /6 past their retention.*dropped automatically after 0\.001 day\(s\)/,
    );
  });
  it('stored bodies lose their content at that age by themselves: any scan, no prune, no retention.auto', async () => {
    const a = makeHome();
    expect(a.cfg.retentionSchedule).toBeNull();
    const first = await runIngestOnce(a.cfg);
    expect(first.rawBodiesExpired).toBeUndefined();
    expect(await stats(a.cfg)).toMatchObject({ linked: 6, expired: 0 });
    // The session as stored, without the view of the bodies themselves.
    const session = () =>
      withStore(a.cfg, (s) => dump(s, [SID], ['revision', 'rawBody', 'rawCalls', 'missing']));
    const before = await session();
    const dir = fingerprint(a.bodies);
    const blobs = () => sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM blobs')[0]?.n ?? 0;
    const had = blobs();
    // Time passes (here: the limit is lowered below the age of the fixture). The next scan
    // drops the content; nothing else was asked for.
    const aged = makeHomeConfig(a, { retention: { rawBodies: { maxAgeDays: 0.001 } } });
    const t0 = Date.now();
    const run = await runIngestOnce(aged);
    expect(run.rawBodiesExpired).toBe(6);
    expect(run.errors).toEqual([]);
    expect(await stats(aged)).toMatchObject({ linked: 0, expired: 6, pruned: 0 });
    expect(blobs()).toBeLessThan(had - 40);
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_body_parts')[0]?.n).toBe(0);
    expect((await bodies(aged)).step0).toMatchObject({ absent: 'expired' });
    // Session data is as it was (the compaction keeps its prompt), and so is the directory.
    expect(await session()).toEqual(before);
    expect(fingerprint(a.bodies)).toEqual(dir);
    const k = await withStore(aged, (s) => s.query.getCompaction(COMPACTION as never));
    expect(k.rawBody?.prompt?.bytes).toBeGreaterThan(100);
    // The status and doctor say when it last happened.
    const st = await withStore(aged, (s) => rawBodiesStatus(aged, s.query));
    expect(st.lastExpiry?.bodies).toBe(6);
    expect(st.lastExpiry?.at).toBeGreaterThanOrEqual(t0);
    expect(st).toMatchObject({ maxAgeDays: 0.001, everCaptured: true });
    expect((await runDoctor(aged)).find((c) => c.name === 'raw bodies')?.detail).toMatch(
      /dropped automatically after 0\.001 day\(s\).*last: \d{4}-\d\d-\d\dT[^ ]+ \(6 call\(s\)\)/,
    );
    // Nothing more to drop: the next scans say nothing.
    expect((await runIngestOnce(aged)).rawBodiesExpired).toBeUndefined();
  });

  it('maxAgeDays 0 keeps everything forever', async () => {
    const a = makeHome({ extra: { retention: { rawBodies: { maxAgeDays: 0 } } } });
    expect(a.cfg.retention.rawBodiesMaxAgeDays).toBeUndefined();
    // However old the calls are (here: seen from ten years on).
    const s = await createSqliteStorage({ path: a.cfg.dbPath });
    try {
      await s.migrate();
      const far = () => Date.now() + 3650 * DAY;
      expect(await ingestRawBodies({ repo: s.ingest, now: far }, { dir: a.bodies })).toMatchObject({
        stored: 6,
        expired: 0,
      });
      expect(await s.ingest.expireRawBodies({ maxAgeDays: 0, now: far() })).toEqual({
        expired: 0,
        blobsRemoved: 0,
      });
    } finally {
      await s.close();
    }
    const r = await runIngestOnce(a.cfg);
    expect(r.rawBodiesExpired).toBeUndefined();
    expect(await stats(a.cfg)).toMatchObject({ linked: 6, expired: 0 });
    const st = await withStore(a.cfg, (q) => rawBodiesStatus(a.cfg, q.query));
    expect(st).toMatchObject({ maxAgeDays: 0, lastExpiry: null });
    expect((await runDoctor(a.cfg)).find((c) => c.name === 'raw bodies')?.detail).toMatch(
      /kept forever/,
    );
    expect((await runPrune(a.cfg, { dryRun: true })).rawBodiesExpired).toBe(0);
  });

  it('prune --dry-run says how many blobs the expiry would free', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const aged = makeHomeConfig(a, { retention: { rawBodies: { maxAgeDays: 0.001 } } });
    const blobs = () => sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM blobs')[0]?.n ?? 0;
    const had = blobs();
    const dry = await runPrune(aged, { dryRun: true });
    expect(dry.rawBodiesExpired).toBe(6);
    expect(dry.blobsRemoved).toBeGreaterThan(40);
    expect(blobs()).toBe(had);
    const run = await runPrune(aged);
    expect(run.blobsRemoved).toBe(dry.blobsRemoved);
    expect(blobs()).toBe(had - dry.blobsRemoved);
  });
});

describe('raw bodies: content that was dropped stays dropped, and can be asked back', () => {
  const blobCount = (cfg: ResolvedConfig) =>
    sql<{ n: number }>(cfg, 'SELECT count(*) AS n FROM blobs')[0]?.n ?? 0;
  /** The same lines in another order: the index is read again from its start. */
  const rewriteIndex = (a: Home) => {
    const lines = readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
    writeFileSync(join(a.bodies, 'index.jsonl'), `${[...lines].reverse().join('\n')}\n`);
  };
  const unreferenced = async (cfg: ResolvedConfig) => {
    const s = await createSqliteStorage({ path: cfg.dbPath });
    try {
      return await s.blobs.sweepUnreferenced();
    } finally {
      await s.close();
    }
  };

  it('reading the index again after a prune stores nothing of the pruned session', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    // The session is pruned (seen from far enough ahead; raw bodies kept forever otherwise).
    const far = {
      ...a.cfg,
      retention: { pruneAfterDays: 1, maxDbBytes: 2 ** 40, now: Date.now() + 400 * DAY },
    };
    const run = await runPrune(far);
    expect(run.prunedSessions).toContain(SID);
    expect(await stats(a.cfg)).toMatchObject({ linked: 0, unlinked: 0, pruned: 6 });
    const had = blobCount(a.cfg);
    // The directory still has every file. The index starts over and is read from its start.
    rewriteIndex(a);
    const forever = makeHomeConfig(a, { retention: { rawBodies: { maxAgeDays: 0 } } });
    const again = await runIngestOnce(forever);
    expect(again.errors).toEqual([]);
    expect(await stats(a.cfg)).toMatchObject({ pruned: 6, linked: 0, unlinked: 0, pending: 0 });
    // Not one blob more, and none that no row references.
    expect(blobCount(a.cfg)).toBe(had);
    expect(await unreferenced(a.cfg)).toBe(0);
    expect(sql<{ n: number }>(a.cfg, 'SELECT count(*) AS n FROM raw_body_parts')[0]?.n).toBe(0);
    // Bodies of a pruned session are not asked back either.
    const back = await runRestoreRawBodies(forever);
    expect(back).toMatchObject({ active: true, checked: 0, restored: 0, pruned: 6 });
    expect(blobCount(a.cfg)).toBe(had);
    expect(formatRestoreReport(back)).toMatch(
      /^raw bodies: restored 0 of 0 looked at .*6 of pruned sessions are not restored; in \d+ ms$/,
    );
  });

  it('expired bodies stay expired when the limit is raised and the index is read again; rebuild --raw-bodies restores them', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const before = await bodies(a.cfg);
    const k0 = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    // A limit set far too low (or a clock that was wrong): everything expires at the next scan.
    const low = makeHomeConfig(a, { retention: { rawBodies: { maxAgeDays: 0.0001 } } });
    const dropped = await runIngestOnce(low);
    expect(dropped.rawBodiesExpired).toBe(6);
    expect(formatOnceReport(dropped)).toMatch(
      /; dropped the stored content of 6 raw API bodies past their retention \(their files are not touched\)$/,
    );
    expect(formatOnceReport({ ...dropped, rawBodiesExpired: 0 })).not.toContain('raw API bodies');
    // The line counts bodies: an index that names one request three times stored one.
    const twice = makeHome();
    const one = readFileSync(join(twice.bodies, 'index.jsonl'), 'utf8').split('\n')[0] as string;
    writeFileSync(join(twice.bodies, 'index.jsonl'), `${one}\n${one}\n${one}\n`);
    expect(formatOnceReport(await runIngestOnce(twice.cfg))).toMatch(
      /; raw bodies: 3 index line\(s\) read, 1 stored$/,
    );
    expect(sql<{ n: number }>(twice.cfg, 'SELECT count(*) AS n FROM raw_bodies')[0]?.n).toBe(1);
    const had = blobCount(a.cfg);
    // The limit is put back and the index read again: raising it brings nothing back by
    // itself, and nothing is stored.
    rewriteIndex(a);
    const again = await runIngestOnce(a.cfg);
    expect(again.rawBodiesExpired).toBeUndefined();
    expect(await stats(a.cfg)).toMatchObject({ expired: 6, linked: 0 });
    expect(blobCount(a.cfg)).toBe(had);
    expect(await unreferenced(a.cfg)).toBe(0);
    expect((await runDoctor(a.cfg)).find((c) => c.name === 'raw bodies')?.detail).toContain(
      'run `agent-observer rebuild --raw-bodies`',
    );
    // Still too old for a limit that is still too low: nothing comes back.
    expect(await runRestoreRawBodies(low)).toMatchObject({ checked: 6, restored: 0, tooOld: 6 });
    expect(blobCount(a.cfg)).toBe(had);
    // Asked back under the real limit: read from the files that are still there.
    const dir = fingerprint(a.bodies);
    const back = await runRestoreRawBodies(a.cfg);
    expect(back).toMatchObject({
      active: true,
      checked: 6,
      restored: 6,
      tooOld: 0,
      noFiles: 0,
      pruned: 0,
      errors: [],
    });
    expect(fingerprint(a.bodies)).toEqual(dir);
    expect(await stats(a.cfg)).toMatchObject({ linked: 6, expired: 0 });
    expect(await bodies(a.cfg)).toEqual(before);
    const k1 = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    expect(k1.rawBody).toEqual(k0.rawBody);
    expect(await unreferenced(a.cfg)).toBe(0);
    // Nothing left to restore; a body whose files are gone is not restored.
    expect(await runRestoreRawBodies(a.cfg)).toMatchObject({ checked: 0, restored: 0 });
    await runIngestOnce(low);
    const first = JSON.parse(
      readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n')[0] as string,
    ) as { response_file: string };
    rmSync(join(a.bodies, first.response_file));
    const part = await runRestoreRawBodies(a.cfg);
    expect(part).toMatchObject({ checked: 6, restored: 5, noFiles: 1 });
    expect(formatRestoreReport(part)).toMatch(
      /^raw bodies: restored 5 of 6 looked at \(expired, or with a file gone\); 0 still older than the 36500-day limit, 1 without their files in the directory; 0 of pruned sessions are not restored; in \d+ ms$/,
    );
    expect(await stats(a.cfg)).toMatchObject({ linked: 5, expired: 1 });
  });

  it('rebuild --raw-bodies without a directory says so', async () => {
    const a = makeHome({ bodies: false });
    await runIngestOnce(a.cfg);
    const r = await runRestoreRawBodies(a.cfg);
    expect(r).toMatchObject({ active: false, checked: 0, restored: 0 });
    expect(formatRestoreReport(r)).toBe(
      `raw bodies: nothing to read (${a.bodies} has no index.jsonl)`,
    );
  });
});

describe('raw bodies: compactions with more than one call', () => {
  it('links every compact call before the boundary; the summary call gives the prompt', async () => {
    const a = makeHome();
    const lines = readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
    const real = JSON.parse(lines[4] as string) as Record<string, string>;
    expect(real.query_source).toBe('compact');
    // A second compact call 30 ms after the real one, still before the boundary (as haiku was
    // seen to make): its response is a single character, its instruction another.
    const req = JSON.parse(readFileSync(join(a.bodies, real.request_file as string), 'utf8')) as {
      messages: { role: string; content: unknown }[];
    };
    req.messages.push({ role: 'user', content: 'Zzsecond qqinstruction zzplease.' });
    writeFileSync(join(a.bodies, 'second.request.json'), JSON.stringify(req));
    writeFileSync(
      join(a.bodies, 'req_second.response.json'),
      JSON.stringify({ id: 'msg_second', content: [{ type: 'text', text: 'T' }] }),
    );
    appendFileSync(
      join(a.bodies, 'index.jsonl'),
      `${JSON.stringify({
        ...real,
        timestamp: new Date(Date.parse(real.timestamp as string) + 30).toISOString(),
        request_id: 'req_second',
        message_id: 'msg_second',
        request_file: 'second.request.json',
        response_file: 'req_second.response.json',
      })}\n`,
    );
    await runIngestOnce(a.cfg);
    expect(await stats(a.cfg)).toMatchObject({ linked: 7, unlinked: 0 });
    const k = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    // In time order; the last one before the boundary is not the summary call.
    expect(k.rawCalls?.map((c) => [c.requestId, c.summaryCall])).toEqual([
      [real.request_id, true],
      ['req_second', false],
    ]);
    expect(k.rawBody?.requestId).toBe(real.request_id);
    expect(k.rawBody?.prompt?.preview).not.toContain('qqinstruction');
    expect(k.rawBody?.response?.bytes).toBeGreaterThan(1000);
    // One prompt doc for the compaction: the summary call's.
    const find = (text: string) =>
      withStore(a.cfg, (s) => s.query.searchSessions(text, {}, { limit: 5 }));
    expect(await find('qqinstruction')).toEqual([]);
    expect(
      sql<{ n: number }>(
        a.cfg,
        `SELECT count(*) AS n FROM search_bodies WHERE rowid >= ${2 ** 41}`,
      )[0]?.n,
    ).toBe(1);
    // Each call can be opened: `?call=<request id>`; without it, the summary call.
    const store = await createSqliteStorage({ path: a.cfg.dbPath, readOnly: true });
    try {
      const app = createApp({ query: store.query, blobs: store.blobs });
      const base = `/api/compactions/${encodeURIComponent(COMPACTION)}/raw-body`;
      const get = async (path: string) => {
        const r = await app.request(path);
        return { status: r.status, json: (await r.json()) as Record<string, never> };
      };
      expect((await get(base)).json).toMatchObject({ body: { requestId: real.request_id } });
      expect((await get(`${base}?call=req_second`)).json).toMatchObject({
        body: { requestId: 'req_second', summaryCall: false },
      });
      expect((await get(`${base}/response?call=req_second`)).json).toEqual({
        json: { id: 'msg_second', content: [{ type: 'text', text: 'T' }] },
      });
      expect((await get(`${base}/response`)).json.json).toMatchObject({ id: real.message_id });
      expect((await get(`${base}?call=req_none`)).json).toEqual({
        body: null,
        absent: 'not_captured',
      });
      expect((await get(`${base}?call=..%2Fx`)).status).toBe(400);
    } finally {
      await store.close();
    }
    // The same after a rebuild and a derived reset.
    await runRebuild(a.cfg, SID);
    expect((await runRebuild(a.cfg, undefined, { resetDerived: true })).errors).toEqual([]);
    const again = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    expect(again.rawCalls?.map((c) => [c.requestId, c.summaryCall])).toEqual([
      [real.request_id, true],
      ['req_second', false],
    ]);
  });
  it('the same summary call whatever arrives first: index in chunks, files late, either call first', async () => {
    /** A home with a second compact call (a one-character answer) just before the boundary. */
    const build = (opts: { transcript?: boolean } = {}) => {
      const a = makeHome(opts);
      const all = readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
      const real = JSON.parse(all[4] as string) as Record<string, string>;
      const req = JSON.parse(readFileSync(join(a.bodies, real.request_file as string), 'utf8')) as {
        messages: { role: string; content: unknown }[];
      };
      req.messages.push({ role: 'user', content: 'Zzsecond qqinstruction zzplease.' });
      const second = {
        line: JSON.stringify({
          ...real,
          timestamp: new Date(Date.parse(real.timestamp as string) + 30).toISOString(),
          request_id: 'req_second',
          message_id: 'msg_second',
          request_file: 'second.request.json',
          response_file: 'req_second.response.json',
        }),
        request: JSON.stringify(req),
        response: JSON.stringify({ id: 'msg_second', content: [{ type: 'text', text: 'T' }] }),
      };
      const index = (lines: string[]) =>
        writeFileSync(join(a.bodies, 'index.jsonl'), `${lines.join('\n')}\n`);
      const put = (name: string, text: string) => writeFileSync(join(a.bodies, name), text);
      /** Takes a file out of the directory; the returned function puts it back. */
      const hold = (name: string) => {
        const text = readFileSync(join(a.bodies, name), 'utf8');
        rmSync(join(a.bodies, name));
        return () => put(name, text);
      };
      return { a, all, real, second, index, put, hold };
    };
    const state = async (a: Home) => {
      const k = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
      return {
        calls: k.rawCalls?.map((c) => [c.requestId, c.summaryCall, !!c.request, !!c.response]),
        summary: k.rawBody?.requestId,
        prompt: k.rawBody?.prompt?.bytes,
        missing: k.compaction.missing,
        docs: sql<{ n: number }>(
          a.cfg,
          `SELECT count(*) AS n FROM search_bodies WHERE rowid >= ${2 ** 41}`,
        )[0]?.n,
        stats: await stats(a.cfg),
        bodies: await bodies(a.cfg),
      };
    };
    // The reference: everything there, one pass.
    const ref = build();
    ref.put('second.request.json', ref.second.request);
    ref.put('req_second.response.json', ref.second.response);
    ref.index([...ref.all, ref.second.line]);
    await runIngestOnce(ref.a.cfg);
    const want = await state(ref.a);
    expect(want.calls).toEqual([
      [ref.real.request_id, true, true, true],
      ['req_second', false, true, true],
    ]);
    expect(want.docs).toBe(1);
    const orders: Record<string, (x: ReturnType<typeof build>) => (() => void)[]> = {
      'the files of the second call come after its index line': (x) => {
        x.index([...x.all, x.second.line]);
        return [
          () => {},
          () => {
            x.put('second.request.json', x.second.request);
            x.put('req_second.response.json', x.second.response);
          },
        ];
      },
      'its response first, its request a scan later': (x) => {
        x.index([...x.all, x.second.line]);
        return [
          () => {},
          () => x.put('req_second.response.json', x.second.response),
          () => x.put('second.request.json', x.second.request),
        ];
      },
      'the files of the real call come last': (x) => {
        x.put('second.request.json', x.second.request);
        x.put('req_second.response.json', x.second.response);
        x.index([...x.all, x.second.line]);
        const back = [
          x.hold(x.real.request_file as string),
          x.hold(x.real.response_file as string),
        ];
        return [
          () => {},
          () => {
            for (const put of back) put();
          },
        ];
      },
      'the index in pieces: the line of the second call later': (x) => {
        x.put('second.request.json', x.second.request);
        x.put('req_second.response.json', x.second.response);
        return [
          () => {},
          () => appendFileSync(join(x.a.bodies, 'index.jsonl'), `${x.second.line}\n`),
        ];
      },
      'the index in pieces: the second call first, the real one later': (x) => {
        x.put('second.request.json', x.second.request);
        x.put('req_second.response.json', x.second.response);
        x.index([...x.all.slice(0, 4), x.second.line]);
        return [
          () => {},
          () => appendFileSync(join(x.a.bodies, 'index.jsonl'), `${x.all[4]}\n${x.all[5]}\n`),
        ];
      },
      'every body before the transcript': (x) => {
        x.put('second.request.json', x.second.request);
        x.put('req_second.response.json', x.second.response);
        x.index([...x.all, x.second.line]);
        rmSync(join(x.a.projects, 'project-1'), { recursive: true });
        return [
          () => {},
          () =>
            cpSync(join(FIX, 'project-1'), join(x.a.projects, 'project-1'), { recursive: true }),
        ];
      },
    };
    for (const [name, order] of Object.entries(orders)) {
      const x = build();
      for (const step of order(x)) {
        step();
        expect((await runIngestOnce(x.a.cfg)).errors, name).toEqual([]);
      }
      // (One more pass: nothing moves.)
      await runIngestOnce(x.a.cfg);
      expect(await state(x.a), name).toEqual(want);
    }
  });
});

describe('raw bodies: the request as it was sent, over HTTP', () => {
  it('shapes Claude Code does not send today come back key for key, numbers as written', async () => {
    const a = makeHome();
    const first = JSON.parse(
      readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n')[0] as string,
    ) as Record<string, string>;
    await runIngestOnce(a.cfg);
    const cases: Record<string, string> = {
      'system as a string, a number above 2^53':
        '{"model":"m","system":"be brief","big":12345678901234567890,"f":1.0,"messages":[{"role":"user","content":"hi"}]}',
      'no pieces at all': '{"model":"m","messages":[]}',
      'no messages key, empty system and tools': '{"system":[],"prompt":"legacy","tools":[]}',
      'metadata with only user_id': '{"metadata":{"user_id":"user_x"},"messages":[],"stream":true}',
      'markers where they were':
        '{"tools":[{"cache_control":{"type":"ephemeral"},"name":"t"}],"messages":[{"role":"user","content":[{"type":"text","cache_control":null,"text":"x"}]}]}',
    };
    const store = async <T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>) => {
      const s = await createSqliteStorage({ path: a.cfg.dbPath, readOnly: true });
      try {
        return await fn(createApp({ query: s.query, blobs: s.blobs }));
      } finally {
        await s.close();
      }
    };
    let n = 0;
    for (const [name, text] of Object.entries(cases)) {
      n++;
      // A newer call of step 0 (the same message id): the step shows the newest.
      writeFileSync(join(a.bodies, `case${n}.request.json`), text);
      appendFileSync(
        join(a.bodies, 'index.jsonl'),
        `${JSON.stringify({
          ...first,
          timestamp: new Date(Date.now() + n).toISOString(),
          request_id: `req_case${n}`,
          request_file: `case${n}.request.json`,
        })}\n`,
      );
      await runIngestOnce(a.cfg);
      const res = await store(async (app) =>
        app.request(`/api/sessions/${encodeURIComponent(SID)}/steps/0/raw-body/request`),
      );
      expect(res.status, name).toBe(200);
      const want = text.replace('{"user_id":"user_x"}', '{}');
      expect(await res.text(), name).toBe(`{"json":${want}}`);
    }
  });
});

describe('raw bodies: routes and privacy', () => {
  it('GET only, masked: account values of the body never leave, on any route', async () => {
    const a = makeHome();
    // A body that carries account values the way a real one does.
    const ACCOUNT = 'f3a1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const DEVICE = 'd'.repeat(64);
    const EMAIL = 'zoe.private@example.test';
    const first = (
      JSON.parse(readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n')[0] as string) as {
        request_file: string;
      }
    ).request_file;
    const body = JSON.parse(readFileSync(join(a.bodies, first), 'utf8')) as {
      system: { text: string }[];
      metadata: { user_id: string };
    };
    body.metadata.user_id = JSON.stringify({
      device_id: DEVICE,
      account_uuid: ACCOUNT,
      session_id: UUID,
    });
    (body.system[0] as { text: string }).text +=
      ` account ${ACCOUNT} on device ${DEVICE}, mail ${EMAIL}`;
    writeFileSync(join(a.bodies, first), JSON.stringify(body));
    const cfg = { ...a.cfg, extraPrivateValues: [EMAIL] };
    await runIngestOnce(cfg);
    const store = await createSqliteStorage({ path: a.cfg.dbPath, readOnly: true });
    try {
      // The ids were learned from metadata.user_id; the session id in it was not.
      const learned = await store.query.privateValues();
      expect(learned).toEqual(expect.arrayContaining([ACCOUNT, DEVICE]));
      expect(learned).not.toContain(UUID);
      const app = createApp({
        query: store.query,
        blobs: store.blobs,
        extraPrivateValues: () => [EMAIL],
        rawBodies: () => rawBodiesStatus(cfg, store.query),
      });
      const get = async (path: string) => {
        const r = await app.request(path);
        return { status: r.status, text: await r.text() };
      };
      const step = `/api/sessions/${encodeURIComponent(SID)}/steps/0/raw-body`;
      const info = await get(step);
      expect(info.status).toBe(200);
      const parsed = JSON.parse(info.text) as RawBodyResponse;
      const texts = [info.text];
      for (const which of ['request', 'response']) texts.push((await get(`${step}/${which}`)).text);
      for (const p of parsed.body?.request?.parts ?? [])
        texts.push((await get(`/api/blobs/${p.blob.hash}`)).text);
      const k = `/api/compactions/${encodeURIComponent(COMPACTION)}/raw-body`;
      for (const path of [
        k,
        `${k}/request`,
        `${k}/response`,
        `/api/compactions/${encodeURIComponent(COMPACTION)}`,
        '/api/raw-bodies/status',
      ]) {
        const r = await get(path);
        expect(r.status, path).toBe(200);
        texts.push(r.text);
      }
      const all = texts.join('\n');
      expect(all.length).toBeGreaterThan(150_000);
      for (const v of [ACCOUNT, DEVICE, EMAIL, 'user_id']) expect(all, v).not.toContain(v);
      expect(all).toContain('[redacted:');
      // The whole request is there, masked, without metadata.user_id.
      const whole = JSON.parse((await get(`${step}/request`)).text) as {
        json: Record<string, unknown>;
      };
      expect(Object.keys(whole.json)).toEqual(
        expect.arrayContaining(['model', 'messages', 'system', 'tools', 'max_tokens']),
      );
      // The request did send `metadata`; all it held was the account ids.
      expect(whole.json.metadata).toEqual({});
      // Nothing to show: says why; unknown targets and bad ids are 4xx.
      expect(
        JSON.parse((await get(`/api/sessions/${encodeURIComponent(SID)}/steps/99/raw-body`)).text),
      ).toEqual({ body: null, absent: 'not_captured' });
      expect(
        (await get(`/api/sessions/${encodeURIComponent(SID)}/steps/99/raw-body/request`)).status,
      ).toBe(404);
      expect((await get(`${step}/everything`)).status).toBe(400);
      expect((await get('/api/compactions/nope/raw-body')).status).toBe(400);
      // Read-only: no other method reaches these routes.
      for (const path of [step, `${step}/request`, k, '/api/raw-bodies/status']) {
        for (const method of ['POST', 'PUT', 'DELETE']) {
          expect((await app.request(path, { method })).status, `${method} ${path}`).toBe(404);
        }
      }
    } finally {
      await store.close();
    }
    // The account ids are in no column of their own.
    const params = sql<{ params: string | null; extra: string | null }>(
      a.cfg,
      'SELECT params, extra FROM raw_bodies',
    );
    expect(JSON.stringify(params)).not.toContain(ACCOUNT);
    expect(JSON.stringify(params)).not.toContain(DEVICE);
  });

  it('search finds the compaction prompt and no other part of the bodies', async () => {
    const a = makeHome();
    await runIngestOnce(a.cfg);
    const k = await withStore(a.cfg, (s) => s.query.getCompaction(COMPACTION as never));
    // Three consecutive words of the prompt (the transcript does not have the prompt).
    const phrase = /[A-Za-z]{5,} [A-Za-z]{5,} [A-Za-z]{4,}/.exec(k.rawBody?.prompt?.preview ?? '');
    if (!phrase) throw new Error('no phrase in the prompt preview');
    const find = (text: string, filter: object = {}) =>
      withStore(a.cfg, (s) => s.query.searchSessions(text, filter, { limit: 50 }));
    const hits = await find(`"${phrase[0]}"`, { kind: 'compaction_prompt' });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: SID, kind: 'compaction_prompt', ref: 0 });
    expect(typeof hits[0]?.turnSeq).toBe('number');
    expect(await find(`"${phrase[0]}"`, { kind: 'block' })).toHaveLength(0);
    // One doc for the six bodies: tool definitions, system blocks, messages and responses of
    // the raw bodies are not in the index.
    const docs = () =>
      sql<{ n: number }>(
        a.cfg,
        `SELECT count(*) AS n FROM search_bodies WHERE rowid >= ${2 ** 41}`,
      )[0]?.n;
    expect(docs()).toBe(1);
    const line = readFileSync(join(a.bodies, 'index.jsonl'), 'utf8').split('\n')[0] as string;
    const file = JSON.parse(
      readFileSync(
        join(a.bodies, (JSON.parse(line) as { request_file: string }).request_file),
        'utf8',
      ),
    ) as { tools: unknown[] };
    const tool = /[A-Za-z][A-Za-z ]{14,}[A-Za-z]/.exec(JSON.stringify(file.tools));
    if (!tool) throw new Error('no phrase in the tool description');
    expect((await find(`"${tool[0]}"`)).filter((h) => h.kind === 'compaction_prompt')).toEqual([]);
    // Over HTTP: the kind is accepted and the snippet is served like any other hit.
    const store = await createSqliteStorage({ path: a.cfg.dbPath, readOnly: true });
    try {
      const app = createApp({ query: store.query, blobs: store.blobs });
      const res = await app.request(
        `/api/search?q=${encodeURIComponent(`"${phrase[0]}"`)}&kind=compaction_prompt`,
      );
      expect(res.status).toBe(200);
      const page = (await res.json()) as { hits: { kind: string; snippet: string }[] };
      expect(page.hits.map((h) => h.kind)).toEqual(['compaction_prompt']);
      expect(page.hits[0]?.snippet.toLowerCase()).toContain(phrase[0].toLowerCase());
      expect((await app.request('/api/search?q=x&kind=raw')).status).toBe(400);
    } finally {
      await store.close();
    }
    // A rebuild and a derived reset put the one doc back.
    await runRebuild(a.cfg, SID);
    expect(docs()).toBe(1);
    expect((await runRebuild(a.cfg, undefined, { resetDerived: true })).errors).toEqual([]);
    expect(docs()).toBe(1);
    expect(await find(`"${phrase[0]}"`, { kind: 'compaction_prompt' })).toHaveLength(1);
  });
});
