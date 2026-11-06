import { DatabaseSync } from 'node:sqlite';
/** Writer lock, worker restart and rebuild refusal (architecture.md §4, design.md §5.4.6). */

import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { type ResolvedConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import { IngestHost } from '../src/ingest-host';
import { runIngestOnce, runRebuild } from '../src/once';
import { acquireWriterLock, WriterLockError } from '../src/writer-lock';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/claude-code');
const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-host-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function copyTree(from: string, to: string): void {
  for (const e of readdirSync(from, { withFileTypes: true, recursive: true })) {
    if (!e.isFile() || !/\.jsonl$|\.meta\.json$/.test(e.name)) continue;
    const p = join(e.parentPath, e.name);
    const t = join(to, relative(from, p));
    mkdirSync(dirname(t), { recursive: true });
    copyFileSync(p, t);
  }
}

function config(root: string, db: string): ResolvedConfig {
  return resolveConfig(
    {
      storage: { path: db },
      sources: { 'claude-code': { roots: [root] }, codex: { enabled: false } },
    },
    {},
    tmp(),
  );
}

const until = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('writer lock', () => {
  it('refuses a second writer and takes over a stale lock', async () => {
    const db = join(tmp(), 'observer.db');
    const a = acquireWriterLock(db);
    expect(existsSync(`${db}.writer.lock`)).toBe(true);
    expect(() => acquireWriterLock(db)).toThrow(WriterLockError);
    a.release();
    expect(existsSync(`${db}.writer.lock`)).toBe(false);
    // A lock left behind by a process that no longer exists is taken over.
    writeFileSync(`${db}.writer.lock`, '999999999\n');
    const b = acquireWriterLock(db);
    b.release();
  });

  it('takes over a lock carrying its own pid that this process does not hold (pid reuse)', () => {
    const db = join(tmp(), 'reuse.db');
    // A crashed earlier process that had our pid (containers, PID 1) left this behind.
    writeFileSync(`${db}.writer.lock`, `${process.pid}\n`);
    const l = acquireWriterLock(db);
    // Now it is held by this process: a second attempt is refused and names the lock file.
    expect(() => acquireWriterLock(db)).toThrow(`(lock ${db}.writer.lock)`);
    l.release();
    expect(existsSync(`${db}.writer.lock`)).toBe(false);
  });

  it('recognises its own lock through a symlinked directory or a relative path', () => {
    const dir = tmp();
    const db = join(dir, 'linked.db');
    const alias = join(tmp(), 'alias');
    symlinkSync(dir, alias);
    const l = acquireWriterLock(db);
    // Same database, different spelling: still held by this process, so refused (not stale).
    expect(() => acquireWriterLock(join(alias, 'linked.db'))).toThrow(WriterLockError);
    expect(() => acquireWriterLock(relative(process.cwd(), db))).toThrow(WriterLockError);
    l.release();
    expect(existsSync(`${db}.writer.lock`)).toBe(false);
  });

  it('makes ingest --once and rebuild refuse while another writer holds the DB', async () => {
    const root = tmp();
    copyTree(join(FIXTURES, 'subagent'), root);
    const db = join(tmp(), 'observer.db');
    const held = acquireWriterLock(db);
    await expect(runIngestOnce(config(root, db))).rejects.toThrow(/another agent-observer/);
    await expect(runRebuild(config(root, db))).rejects.toThrow(WriterLockError);
    held.release();
    const r = await runIngestOnce(config(root, db));
    expect(r.errors).toEqual([]);
    expect(existsSync(`${db}.writer.lock`)).toBe(false);
  });
});

/** Starts `n` processes that race for the lock at the same moment; returns how many won. */
async function race(db: string, n: number): Promise<number> {
  const dir = tmp();
  const script = join(dir, 'contender.mjs');
  const lockModule = pathToFileURL(join(import.meta.dirname, '../src/writer-lock.ts')).href;
  writeFileSync(
    script,
    `import { acquireWriterLock } from ${JSON.stringify(lockModule)};
const go = Number(process.argv[3]);
while (Date.now() < go) {}
try {
  const l = acquireWriterLock(process.argv[2]);
  process.stdout.write('won');
  setTimeout(() => l.release(), 1500);
} catch (e) {
  process.stdout.write(e.name === 'WriterLockError' ? 'lost' : 'error:' + e.message);
}
`,
  );
  const go = Date.now() + 1500;
  const runs = Array.from(
    { length: n },
    () =>
      new Promise<string>((resolve) => {
        const p = spawn(process.execPath, [script, db, String(go)], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        let out = '';
        p.stdout.on('data', (d) => {
          out += String(d);
        });
        p.on('exit', () => resolve(out));
      }),
  );
  const outs = await Promise.all(runs);
  for (const o of outs) expect(['won', 'lost']).toContain(o);
  return outs.filter((o) => o === 'won').length;
}

describe('writer lock under contention', () => {
  it('lets exactly one of many concurrent writers in', async () => {
    expect(await race(join(tmp(), 'a.db'), 6)).toBe(1);
  }, 20_000);

  it('lets exactly one contender take over a stale lock', async () => {
    const db = join(tmp(), 'b.db');
    writeFileSync(`${db}.writer.lock`, '999999999\n');
    expect(await race(db, 6)).toBe(1);
  }, 20_000);

  it('treats a fresh empty lock as held and an old empty one as stale', async () => {
    const db = join(tmp(), 'c.db');
    writeFileSync(`${db}.writer.lock`, '');
    expect(() => acquireWriterLock(db)).toThrow(WriterLockError);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${db}.writer.lock`, old, old);
    acquireWriterLock(db).release();
  });
});

describe('rebuild', () => {
  it('rebuilds sessions whose source files are missing from the raw archive', async () => {
    const root = tmp();
    copyTree(join(FIXTURES, 'subagent'), root);
    const db = join(tmp(), 'observer.db');
    const cfg = config(root, db);
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
    const main = readdirSync(root, { recursive: true, encoding: 'utf8' }).find(
      (p) => p.endsWith('.jsonl') && !p.includes('subagents'),
    );
    if (!main) throw new Error('no main transcript');
    rmSync(join(root, main));
    const id = `claude:${main.split('/').at(-1)?.replace('.jsonl', '')}`;
    const r = await runRebuild(cfg, id);
    expect(r.outcomes).toEqual({ rebuilt: 1 });
    expect(r.errors).toEqual([]);
  });

  it('counts archive rebuilds in ingest --once and reports sessions that cannot be rebuilt', async () => {
    const root = tmp();
    copyTree(join(FIXTURES, 'subagent'), root);
    const db = join(tmp(), 'observer.db');
    const cfg = config(root, db);
    await runIngestOnce(cfg);
    // Every transcript (main and subagents: one session each) is deleted.
    const mains = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((p) =>
      p.endsWith('.jsonl'),
    );
    expect(mains.length).toBeGreaterThan(1);
    for (const m of mains) rmSync(join(root, m));
    await runIngestOnce(cfg); // marks them missing
    // An adapter bump; one archive loses its first chunk.
    const sqlite = new DatabaseSync(db);
    sqlite.exec('UPDATE files SET adapter_version = 1');
    const gap = sqlite
      .prepare("SELECT id, path FROM files WHERE status = 'missing' ORDER BY id LIMIT 1")
      .get() as { id: number; path: string };
    sqlite.exec(`DELETE FROM raw_chunks WHERE file_id = ${gap.id} AND start_offset = 0`);
    sqlite.close();
    const checks = await runDoctor(cfg);
    const blocked = checks.filter((c) => c.name === 'cannot rebuild');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.detail).toContain('raw archive');
    const r = await runIngestOnce(cfg);
    const missing = mains.length;
    expect(r.outcomes.rebuilt).toBe(missing - 1);
    expect(r.errors).toEqual([expect.stringMatching(/raw archive has a gap/)]);
    expect(r.errors[0]).toContain(gap.path);
  });
});

describe('ingest host', () => {
  it('restarts a crashing worker with backoff', async () => {
    const dir = tmp();
    const marker = join(dir, 'crashed-once');
    const entry = join(dir, 'worker.mjs');
    // Crashes on its first run, then behaves: ready → start, stop → stopped + exit.
    writeFileSync(
      entry,
      `import { existsSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
if (!existsSync(workerData.dbPath)) { writeFileSync(workerData.dbPath, ''); process.exit(3); }
parentPort.on('message', (m) => {
  if (m.type === 'stop') { parentPort.postMessage({ type: 'stopped' }); parentPort.close(); }
});
parentPort.postMessage({ type: 'ready' });
`,
    );
    const errors: string[] = [];
    const host = new IngestHost({
      dbPath: marker,
      config: { roots: { claudeCode: [], codex: [] } },
      mode: 'worker',
      workerUrl: pathToFileURL(entry),
      restartBaseMs: 10,
      onError: (m) => errors.push(m),
    });
    await host.start();
    await until(() => host.status.restarts === 1 && host.status.running);
    expect(errors.join()).toMatch(/exited with code 3; restarting/);
    await host.stop();
    expect(host.status.running).toBe(false);
  });

  it('sends the account values to the worker before start, and again after a restart', async () => {
    const dir = tmp();
    const log = join(dir, 'messages.log');
    const marker = join(dir, 'crashed-once');
    const entry = join(dir, 'worker.mjs');
    // Logs every message type (and value count); crashes after its first start.
    writeFileSync(
      entry,
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
parentPort.on('message', (m) => {
  appendFileSync(${JSON.stringify(log)}, m.type + (m.values ? ':' + m.values.length : '') + '\\n');
  if (m.type === 'start' && !existsSync(workerData.dbPath)) { writeFileSync(workerData.dbPath, ''); process.exit(3); }
  if (m.type === 'stop') { parentPort.postMessage({ type: 'stopped' }); parentPort.close(); }
});
parentPort.postMessage({ type: 'ready' });
`,
    );
    const host = new IngestHost({
      dbPath: marker,
      config: { roots: { claudeCode: [], codex: [] } },
      mode: 'worker',
      workerUrl: pathToFileURL(entry),
      restartBaseMs: 10,
    });
    host.setPrivateValues(['a@b.example', 'acct-1']);
    await host.start();
    await until(() => host.status.restarts === 1 && host.status.running);
    await until(() => readFileSync(log, 'utf8').split('\n').filter(Boolean).length >= 4);
    host.setPrivateValues(['a@b.example', 'acct-1', 'new@b.example']);
    await until(() => readFileSync(log, 'utf8').includes('private-values:3'));
    await host.stop();
    expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toEqual([
      'private-values:2',
      'start',
      'private-values:2',
      'start',
      'private-values:3',
      'stop',
    ]);
  });
});
