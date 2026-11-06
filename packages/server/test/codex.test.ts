/**
 * Codex sources end to end (design.md §5.4): discovery under sessions/ and archived_sessions/,
 * one logical session per thread across `.jsonl` / `.jsonl.zst` / archived copies, supersede
 * with checkpoint transfer, doctor counts.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib';
import { Coordinator } from '@agent-observer/ingest';
import type { SessionId } from '@agent-observer/model';
import { dump } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { type ResolvedConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import { runIngestOnce } from '../src/once';

const FIX = join(import.meta.dirname, '../../../fixtures/codex/subagent-compaction');
const DAY = 'sessions/2026/10/20';
const PARENT_FILE = 'rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl';
const CHILD_FILE = 'rollout-2026-10-20T14-10-36-01a157ee-e427-78f2-bcd2-496f9f45080c.jsonl';
const PARENT = 'codex:01a15767-13f8-7172-b2bb-faba581deb17' as SessionId;
const CHILD = 'codex:01a157ee-e427-78f2-bcd2-496f9f45080c' as SessionId;

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-codex-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(): { home: string; sessions: string; archived: string; cfg: ResolvedConfig } {
  const home = tmp();
  const sessions = join(home, 'sessions');
  const archived = join(home, 'archived_sessions');
  mkdirSync(join(home, DAY), { recursive: true });
  mkdirSync(archived, { recursive: true });
  for (const f of [PARENT_FILE, CHILD_FILE]) copyFileSync(join(FIX, DAY, f), join(home, DAY, f));
  const cfg = resolveConfig(
    {
      storage: { path: join(home, 'observer.db') },
      sources: { 'claude-code': { enabled: false }, codex: { roots: [sessions, archived] } },
    },
    {},
    tmp(),
  );
  return { home, sessions, archived, cfg };
}

async function snapshot(cfg: ResolvedConfig) {
  const s = await createSqliteStorage({ path: cfg.dbPath, readOnly: true });
  try {
    const files = await s.ingest.listFiles({ agent: 'codex' });
    return {
      dump: await dump(s, [PARENT, CHILD], ['revision', 'raw', 'resultRaw', 'status']),
      files: files.map((f) => ({ name: f.path.split('/').pop(), status: f.status })),
      roots: (await s.query.listSessions({}, { limit: 50 })).map((x) => x.id),
      statuses: (await s.query.listSessions({ rootsOnly: false }, { limit: 50 })).map(
        (x) => x.status,
      ),
    };
  } finally {
    await s.close();
  }
}

describe('Codex sources', () => {
  it('ingests a thread and its sub-thread as one tree; doctor counts the rollouts', async () => {
    const { cfg } = setup();
    const r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes).toEqual({ ingested: 2 });
    const snap = await snapshot(cfg);
    expect(snap.roots).toEqual([PARENT]);
    const checks = await runDoctor(cfg);
    const roots = checks.filter((c) => c.name === 'codex root');
    expect(roots[0]?.detail).toContain('2 rollouts (2 .jsonl, 0 .jsonl.zst)');
    expect(roots[1]?.detail).toContain('0 rollouts');
    expect(checks.find((c) => c.name === 'codex threads')?.detail).toContain(
      '2 threads; 0 duplicate',
    );
  });

  it('a .jsonl compressed to .jsonl.zst, then deleted, then archived stays one unchanged session', async () => {
    const { home, archived, cfg } = setup();
    await runIngestOnce(cfg);
    const before = await snapshot(cfg);
    const plain = join(home, DAY, PARENT_FILE);
    // Codex compresses the finished rollout next to the original first.
    writeFileSync(`${plain}.zst`, zstdCompressSync(readFileSync(plain)));
    let r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    let snap = await snapshot(cfg);
    expect(snap.dump).toEqual(before.dump);
    expect(snap.files).toEqual(
      expect.arrayContaining([
        { name: PARENT_FILE, status: 'superseded' },
        { name: `${PARENT_FILE}.zst`, status: 'active' },
      ]),
    );
    expect((await runDoctor(cfg)).find((c) => c.name === 'codex threads')?.detail).toContain(
      '1 duplicate',
    );
    // The plain file goes away: not a missing source.
    rmSync(plain);
    r = await runIngestOnce(cfg);
    snap = await snapshot(cfg);
    expect(snap.statuses).not.toContain('source_missing');
    expect(snap.dump).toEqual(before.dump);
    // Moved into archived_sessions (flat).
    renameSync(`${plain}.zst`, join(archived, `${PARENT_FILE}.zst`));
    r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    snap = await snapshot(cfg);
    expect(snap.statuses).not.toContain('source_missing');
    expect(snap.dump).toEqual(before.dump);
    expect(snap.files.filter((f) => f.status === 'active').map((f) => f.name)).toEqual(
      expect.arrayContaining([`${PARENT_FILE}.zst`, CHILD_FILE]),
    );
    // An unchanged .zst is not decompressed or re-read again.
    r = await runIngestOnce(cfg);
    expect(r.outcomes).toEqual({ unchanged: 2 });
  });

  it('a resumed rollout: the .jsonl that extends its older .zst is ingested as an append', async () => {
    const { home, cfg } = setup();
    const plain = join(home, DAY, PARENT_FILE);
    const full = readFileSync(plain);
    const lines = full.toString('utf8').split('\n');
    const half = Buffer.from(`${lines.slice(0, 200).join('\n')}\n`);
    // Only the compressed first half exists at first.
    rmSync(plain);
    writeFileSync(`${plain}.zst`, zstdCompressSync(half));
    await runIngestOnce(cfg);
    // The session is resumed: a new .jsonl holds the whole history.
    writeFileSync(plain, full);
    const r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes.rebuilt ?? 0).toBe(0);
    const snap = await snapshot(cfg);
    const fresh = setup();
    await runIngestOnce(fresh.cfg);
    expect(snap.dump).toEqual((await snapshot(fresh.cfg)).dump);
  });

  it('a copy that is not a prefix of what was ingested rebuilds the session', async () => {
    const { home, archived, cfg } = setup();
    await runIngestOnce(cfg);
    const plain = join(home, DAY, PARENT_FILE);
    const lines = readFileSync(plain, 'utf8').split('\n');
    // A longer archived copy whose head differs (an edited first line).
    const edited = [lines[0]?.replace('"session_meta"', '"session_meta" '), ...lines.slice(1)];
    writeFileSync(
      join(archived, `${PARENT_FILE}.zst`),
      zstdCompressSync(Buffer.from(`${edited.join('\n')}{"type":"world_state","payload":{}}\n`)),
    );
    const r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes.rebuilt).toBe(1);
  });

  it('the imported copy is deleted and only a shorter copy is left: rows kept, source_missing, resumed when it returns', async () => {
    const { home, archived, cfg } = setup();
    await runIngestOnce(cfg);
    const full = await snapshot(cfg);
    const plain = join(home, DAY, PARENT_FILE);
    const bytes = readFileSync(plain);
    // An older, shorter copy in archived_sessions (a strict prefix), then the primary goes.
    const head = bytes.toString('utf8').split('\n').slice(0, 20).join('\n');
    for (const [name, data] of [
      [PARENT_FILE, Buffer.from(`${head}\n`)],
      [`${PARENT_FILE}.zst`, zstdCompressSync(Buffer.from(`${head}\n`))],
      // no content size in the frame header: decoded once, then cached by (path, size, mtime)
      [
        `${PARENT_FILE}.zst`,
        zstdCompressSync(Buffer.from(`${head}\n`), {
          params: { [zlibConstants.ZSTD_c_contentSizeFlag]: 0 },
        }),
      ],
    ] as const) {
      const copy = join(archived, name);
      writeFileSync(copy, data);
      renameSync(plain, `${plain}.away`);
      const r = await runIngestOnce(cfg);
      expect(r.errors).toEqual([]);
      expect(r.outcomes.rebuilt ?? 0).toBe(0);
      const s = await snapshot(cfg);
      expect(s.dump).toEqual(full.dump);
      const parent = await createSqliteStorage({ path: cfg.dbPath, readOnly: true });
      const sum = (await parent.query.listSessions({}, { limit: 50 })).find((x) => x.id === PARENT);
      await parent.close();
      expect(sum?.status).toBe('source_missing');
      expect(s.files.find((f) => f.name === PARENT_FILE && f.status === 'missing')).toBeDefined();
      // the shorter copy is not registered (it never took the checkpoint)
      expect(s.files).toHaveLength(full.files.length);
      // a second scan changes nothing
      await runIngestOnce(cfg);
      expect((await snapshot(cfg)).dump).toEqual(full.dump);
      // the full copy comes back: normal again
      renameSync(`${plain}.away`, plain);
      const back = await runIngestOnce(cfg);
      expect(back.errors).toEqual([]);
      expect((await snapshot(cfg)).dump).toEqual(full.dump);
      rmSync(copy);
    }
  });

  // Lifecycle cases with a restart (a new coordinator: `runIngestOnce`) between steps.
  const OLD = Date.now() / 1000 - 3600;
  const fresh = async () => {
    const f = setup();
    await runIngestOnce(f.cfg);
    return (await snapshot(f.cfg)).dump;
  };

  it('E: a live .jsonl that is not a prefix wins over a longer, older .zst (rebuild from it)', async () => {
    const { home, cfg } = setup();
    const plain = join(home, DAY, PARENT_FILE);
    const full = readFileSync(plain);
    // An older, longer .zst whose content differs from the live .jsonl.
    const lines = full.toString('utf8').split('\n');
    const other = Buffer.from(
      `${[lines[0]?.replace('"session_meta"', '"session_meta" '), ...lines.slice(1)].join('\n')}{"type":"world_state","payload":{}}\n`,
    );
    writeFileSync(`${plain}.zst`, zstdCompressSync(other));
    utimesSync(`${plain}.zst`, OLD, OLD);
    rmSync(plain);
    let r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    // The session resumes: the live .jsonl is written now.
    writeFileSync(plain, full);
    r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes.rebuilt).toBe(1);
    const snap = await snapshot(cfg);
    expect(snap.files).toEqual(
      expect.arrayContaining([
        { name: PARENT_FILE, status: 'active' },
        { name: `${PARENT_FILE}.zst`, status: 'superseded' },
      ]),
    );
    expect(snap.dump).toEqual(await fresh());
  });

  it('F: a corrupt .zst never replaces a healthy .jsonl (fresh, and after the .jsonl was ingested)', async () => {
    const corrupt = (path: string) => {
      const good = zstdCompressSync(readFileSync(path.replace(/\.zst$/, '')));
      // Valid header (declares the full size), truncated body.
      writeFileSync(path, good.subarray(0, Math.floor(good.length / 2)));
    };
    // Fresh: both copies present from the start.
    const a = setup();
    const plainA = join(a.home, DAY, PARENT_FILE);
    corrupt(`${plainA}.zst`);
    let r = await runIngestOnce(a.cfg);
    expect(r.errors.join('\n')).toContain('not used');
    let snap = await snapshot(a.cfg);
    expect(snap.roots).toEqual([PARENT]);
    expect(snap.files).toEqual(
      expect.arrayContaining([
        { name: PARENT_FILE, status: 'active' },
        { name: `${PARENT_FILE}.zst`, status: 'error' },
      ]),
    );
    expect(snap.dump).toEqual(await fresh());
    // Next start: the known-bad .zst is skipped without decoding or new errors.
    r = await runIngestOnce(a.cfg);
    expect(r.errors).toEqual([]);
    // After the .jsonl was ingested.
    const b = setup();
    await runIngestOnce(b.cfg);
    const plainB = join(b.home, DAY, PARENT_FILE);
    corrupt(`${plainB}.zst`);
    r = await runIngestOnce(b.cfg);
    snap = await snapshot(b.cfg);
    expect(snap.files).toEqual(
      expect.arrayContaining([
        { name: PARENT_FILE, status: 'active' },
        { name: `${PARENT_FILE}.zst`, status: 'error' },
      ]),
    );
    expect(snap.dump).toEqual(await fresh());
  });

  it('H: partial .jsonl → longer .zst → full .jsonl appends each time and equals one pass', async () => {
    const { home, cfg } = setup();
    const plain = join(home, DAY, PARENT_FILE);
    const full = readFileSync(plain);
    const lines = full.toString('utf8').split('\n');
    const part = (n: number) => Buffer.from(`${lines.slice(0, n).join('\n')}\n`);
    writeFileSync(plain, part(150));
    utimesSync(plain, OLD, OLD);
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
    writeFileSync(`${plain}.zst`, zstdCompressSync(part(260)));
    let r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes.rebuilt ?? 0).toBe(0);
    expect((await snapshot(cfg)).files).toEqual(
      expect.arrayContaining([{ name: `${PARENT_FILE}.zst`, status: 'active' }]),
    );
    writeFileSync(plain, full);
    r = await runIngestOnce(cfg);
    expect(r.errors).toEqual([]);
    expect(r.outcomes.rebuilt ?? 0).toBe(0);
    const snap = await snapshot(cfg);
    expect(snap.files).toEqual(
      expect.arrayContaining([
        { name: PARENT_FILE, status: 'active' },
        { name: `${PARENT_FILE}.zst`, status: 'superseded' },
      ]),
    );
    expect(snap.dump).toEqual(await fresh());
  });

  it('a file error reported to onError is cleared once the file ingests cleanly', async () => {
    const { home, cfg } = setup();
    rmSync(join(home, DAY, CHILD_FILE));
    const plain = join(home, DAY, PARENT_FILE);
    const good = readFileSync(plain);
    rmSync(plain);
    writeFileSync(`${plain}.zst`, Buffer.from('not zstd at all'));
    const storage = await createSqliteStorage({ path: cfg.dbPath });
    await storage.migrate();
    const errors: string[] = [];
    const cleared: string[] = [];
    const c = new Coordinator({
      repo: storage.ingest,
      roots: { claudeCode: [], codex: cfg.codexRoots },
      onError: (_m, path) => errors.push(path ?? ''),
      onErrorCleared: (path) => cleared.push(path),
    });
    await c.scanOnce();
    expect(errors).toEqual([`${plain}.zst`]);
    // Still corrupt (the only copy left, unchanged): the error stays.
    await c.scanOnce();
    await c.scanOnce();
    expect(cleared).toEqual([]);
    writeFileSync(`${plain}.zst`, zstdCompressSync(good));
    await c.scanOnce();
    expect(cleared).toEqual([`${plain}.zst`]);
    await c.stop();
    await storage.close();
  });
});
