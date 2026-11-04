/**
 * Codex ingest robustness (design.md §5.4): a `response_id` repeated in a later turn, files
 * that crash the ingest worker (quarantine), and the worker's heap bound.
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Coordinator, WORKER_CRASH_ERROR } from '@agent-observer/ingest';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config';
import { IngestHost } from '../src/ingest-host';
import { runIngestOnce } from '../src/once';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ao-codex-robust-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const until = async (cond: () => boolean, ms = 10_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const THREAD = '01a20000-0000-7000-8000-00000000beef';
const usage = (input: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
});
const turn = (prompt: string, rid: string, input: number, output: number) => [
  { type: 'event_msg', payload: { type: 'task_started', turn_id: `t-${prompt}` } },
  {
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: `re ${prompt}` }],
    },
  },
  {
    type: 'token_usage_record',
    payload: { thread_id: THREAD, response_id: rid, usage: usage(input, output) },
  },
  { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: `re ${prompt}` } },
];
const lines = (records: object[], from = 0) =>
  records
    .map((l, i) =>
      JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 10, 5, 0, 0, from + i)).toISOString(),
        ...l,
      }),
    )
    .join('\n')
    .concat('\n');

function setup(records: object[]) {
  const home = tmp();
  const day = join(home, 'sessions/2026/11/05');
  mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-2026-11-05T00-00-00-${THREAD}.jsonl`);
  writeFileSync(
    file,
    lines([
      { type: 'session_meta', payload: { id: THREAD, cwd: '/w', cli_version: '0.166.0' } },
      ...records,
    ]),
  );
  const cfg = resolveConfig(
    {
      storage: { path: join(home, 'db.sqlite') },
      sources: { 'claude-code': { enabled: false }, codex: { roots: [join(home, 'sessions')] } },
      privacy: { claudeJsonPath: join(home, 'none.json') },
    },
    {},
    home,
  );
  return { home, file, cfg };
}

async function sessionStats(dbPath: string) {
  const s = await createSqliteStorage({ path: dbPath, readOnly: true });
  try {
    const [x] = await s.query.listSessions({}, { limit: 5 });
    return x?.stats;
  } finally {
    await s.close();
  }
}

describe('Codex robustness', () => {
  it('a response_id repeated in a later turn gets its own step instead of failing the file', async () => {
    const { cfg } = setup([...turn('one', 'resp_1', 100, 10), ...turn('two', 'resp_1', 200, 20)]);
    const r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    const stats = await sessionStats(cfg.dbPath);
    expect(stats?.stepCount).toBe(2);
    expect(stats?.usage.input).toBe(300);
    expect(stats?.usage.output).toBe(30);
    const s = await createSqliteStorage({ path: cfg.dbPath, readOnly: true });
    try {
      const turns = await s.query.getTurns(`codex:${THREAD}` as never);
      const ids: (string | undefined)[] = [];
      for (const t of turns) {
        const d = await s.query.getTurnDetail(`${t.sessionId}#t${t.seq}` as never);
        for (const st of d.steps) ids.push(st.nativeRequestId);
      }
      expect(ids).toEqual(['resp_1', 'resp_1#2']);
    } finally {
      await s.close();
    }
    // Idempotent: a re-ingest of an appended file keeps the same ids.
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
  });

  it('a quarantined file is marked error and skipped until its stat changes', async () => {
    const { file, cfg } = setup(turn('one', 'resp_1', 100, 10));
    const st = statSync(file);
    const storage = await createSqliteStorage({ path: cfg.dbPath });
    await storage.migrate();
    const errors: string[] = [];
    const make = (quarantine?: { path: string; size: number; mtimeMs: number }[]) =>
      new Coordinator({
        repo: storage.ingest,
        roots: { claudeCode: [], codex: cfg.codexRoots },
        ...(quarantine ? { quarantine } : {}),
        onError: (m) => errors.push(m),
      });
    let c = make([{ path: file, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }]);
    await c.scanOnce();
    await c.scanOnce();
    expect(errors).toEqual([`${file}: ${WORKER_CRASH_ERROR}`]);
    const cp = await storage.ingest.getFileCheckpoint(file);
    expect(cp?.status).toBe('error');
    expect(cp?.lastError).toBe(WORKER_CRASH_ERROR);
    expect(cp?.committedOffset).toBe(0);
    await c.stop();
    // A new process (no quarantine list) does not retry it either: same stat.
    c = make();
    await c.scanOnce();
    expect((await storage.ingest.getFileCheckpoint(file))?.status).toBe('error');
    // Changed: read again.
    appendFileSync(file, lines(turn('two', 'resp_2', 5, 1), 100));
    await c.scanOnce();
    expect((await storage.ingest.getFileCheckpoint(file))?.status).toBe('active');
    await c.stop();
    await storage.close();
    expect((await sessionStats(cfg.dbPath))?.stepCount).toBe(2);
  });

  /** A fake worker: crashes (`crash` code) while "ingesting" `file` unless it got a quarantine. */
  function fakeWorker(dir: string, crash: string, afterLoop = false): URL {
    const entry = join(dir, 'worker.mjs');
    writeFileSync(
      entry,
      `import { writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
const { file, out } = JSON.parse(workerData.dbPath);
if (workerData.config.quarantine) {
  writeFileSync(out, JSON.stringify(workerData.config.quarantine));
  parentPort.on('message', (m) => {
    if (m.type === 'stop') { parentPort.postMessage({ type: 'stopped' }); parentPort.close(); }
  });
  parentPort.postMessage({ type: 'ready' });
} else {
  parentPort.postMessage({ type: 'progress', progress: { phase: 'scan', filesDone: 0, filesTotal: 1, current: file } });
  ${afterLoop ? "parentPort.postMessage({ type: 'progress', progress: { phase: 'scan', filesDone: 1, filesTotal: 1 } });" : ''}
  setTimeout(() => { ${crash} }, 20);
}
`,
    );
    return pathToFileURL(entry);
  }

  it('a crash after the scan loop (no current file) quarantines nothing', async () => {
    const dir = tmp();
    const file = join(dir, 'fine.jsonl');
    writeFileSync(file, 'x\n');
    const out = join(dir, 'quarantine.json');
    const errors: string[] = [];
    const host = new IngestHost({
      dbPath: JSON.stringify({ file, out }),
      config: { roots: { claudeCode: [], codex: [] } },
      mode: 'worker',
      workerUrl: fakeWorker(dir, 'process.exit(7);', true),
      restartBaseMs: 10,
      onError: (m) => errors.push(m),
    });
    await host.start();
    await until(() => host.status.restarts >= 3);
    await host.stop();
    expect(errors.join('\n')).not.toContain('too large');
    expect(() => readFileSync(out)).toThrow();
  });

  it('the coordinator clears the current file before the post-scan phases', async () => {
    const { cfg } = setup(turn('one', 'resp_1', 100, 10));
    const storage = await createSqliteStorage({ path: cfg.dbPath });
    await storage.migrate();
    const progress: { phase: string; current?: string }[] = [];
    const c = new Coordinator({
      repo: storage.ingest,
      roots: { claudeCode: [], codex: cfg.codexRoots },
      onProgress: (p) => progress.push(p),
    });
    await c.scanOnce();
    await c.stop();
    await storage.close();
    expect(progress.at(-2)).toEqual({ phase: 'scan', filesDone: 1, filesTotal: 1 });
    expect(progress.at(-1)?.phase).toBe('idle');
    expect(progress.some((p) => p.current !== undefined)).toBe(true);
  });

  it('quarantines the current file after a worker runs out of memory', async () => {
    const dir = tmp();
    const file = join(dir, 'huge.jsonl');
    writeFileSync(file, 'x\n');
    const out = join(dir, 'quarantine.json');
    const errors: string[] = [];
    const host = new IngestHost({
      dbPath: JSON.stringify({ file, out }),
      config: { roots: { claudeCode: [], codex: [] } },
      mode: 'worker',
      workerUrl: fakeWorker(
        dir,
        'const a = []; for (;;) a.push(new Array(1e5).fill({ x: a.length }));',
      ),
      restartBaseMs: 10,
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
      onError: (m) => errors.push(m),
    });
    await host.start();
    await until(() => host.status.restarts === 1 && host.status.running, 30_000);
    await until(() => {
      try {
        return readFileSync(out, 'utf8').length > 0;
      } catch {
        return false;
      }
    });
    const st = statSync(file);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual([
      { path: file, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) },
    ]);
    expect(errors.join('\n')).toMatch(/ERR_WORKER_OUT_OF_MEMORY|out of memory/i);
    expect(errors.join('\n')).toContain(`${file}: too large / crashed the ingest worker`);
    await host.stop();
  }, 60_000);

  it('quarantines a file after two crashes in a row on it', async () => {
    const dir = tmp();
    const file = join(dir, 'bad.jsonl');
    writeFileSync(file, 'x\n');
    const out = join(dir, 'quarantine.json');
    const errors: string[] = [];
    const host = new IngestHost({
      dbPath: JSON.stringify({ file, out }),
      config: { roots: { claudeCode: [], codex: [] } },
      mode: 'worker',
      workerUrl: fakeWorker(dir, 'process.exit(7);'),
      restartBaseMs: 10,
      onError: (m) => errors.push(m),
    });
    await host.start();
    await until(() => host.status.restarts === 2 && host.status.running);
    await until(() => {
      try {
        return readFileSync(out, 'utf8').length > 0;
      } catch {
        return false;
      }
    });
    expect(
      (JSON.parse(readFileSync(out, 'utf8')) as { path: string }[]).map((q) => q.path),
    ).toEqual([file]);
    // The first crash alone did not quarantine it.
    const crashes = errors.filter((m) => m.includes('exited with code 7'));
    expect(crashes).toHaveLength(2);
    expect(
      errors.indexOf(`${file}: too large / crashed the ingest worker; skipped until it changes`),
    ).toBeGreaterThan(errors.indexOf(crashes[0] as string));
    await host.stop();
  });
});
