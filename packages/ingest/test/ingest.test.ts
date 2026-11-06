import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@agent-observer/adapter-claude-code';
import type { Adapter, DiscoveredFile } from '@agent-observer/model';
import { type IngestBatch, SourceMissingError } from '@agent-observer/storage';
import { describe, expect, it } from 'vitest';
import { Coordinator } from '../src/coordinator';
import { type FileState, ingestFile } from '../src/file-task';
import { copyFixture, FIXED_NOW, FIXTURES, fixtureFiles, tempDir } from './helpers';
import { MemoryIngestRepo } from './memory-repo';

const MAIN = '3edfb073-612d-47e8-bb06-e4dd942889a3';
const deps = (repo: MemoryIngestRepo, extra: Partial<Parameters<typeof ingestFile>[0]> = {}) => ({
  repo,
  adapters: [claudeCodeAdapter],
  now: () => FIXED_NOW,
  ...extra,
});

async function mainFile(root: string): Promise<DiscoveredFile> {
  const f = (await fixtureFiles(root)).find((x) => x.role === 'main');
  if (!f) throw new Error('no main file');
  return f;
}

describe('file task', () => {
  it('ingests a file once and then skips it while unchanged', async () => {
    const repo = new MemoryIngestRepo();
    const f = await mainFile(join(FIXTURES, 'subagent'));
    const r1 = await ingestFile(deps(repo), f);
    expect(r1.outcome).toBe('ingested');
    expect(r1.sessionId).toBe(`claude:${MAIN}`);
    const cp = await repo.getFileCheckpoint(f.path);
    expect(cp?.committedOffset).toBe(readFileSync(f.path).length);
    expect(cp?.resumeOffset).toBe(cp?.committedOffset);
    expect(cp?.adapterVersion).toBe(claudeCodeAdapter.version);
    expect(repo.batches.every((b) => b.rawChunks.length > 0)).toBe(true);
    const n = repo.batches.length;
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    expect(repo.batches).toHaveLength(n);
  });

  it('archives each source byte exactly once in raw chunks', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const bytes = readFileSync(f.path);
    writeFileSync(f.path, bytes.subarray(0, 300_123));
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    writeFileSync(f.path, bytes);
    await ingestFile(deps(repo), f);
    const chunks = repo.batches
      .flatMap((b) => b.rawChunks)
      .sort((a, b) => a.startOffset - b.startOffset);
    let pos = 0;
    for (const c of chunks) {
      expect(c.startOffset).toBe(pos);
      expect(Buffer.from(c.data).equals(bytes.subarray(c.startOffset, c.endOffset))).toBe(true);
      pos = c.endOffset;
    }
    expect(pos).toBe(bytes.length);
    rmSync(root, { recursive: true, force: true });
  });

  it('re-parses from resume_offset on append and truncates the replaced tail', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const bytes = readFileSync(f.path);
    writeFileSync(f.path, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    const cp1 = await repo.getFileCheckpoint(f.path);
    if (!cp1) throw new Error('no checkpoint');
    expect(cp1.resumeOffset).toBeLessThan(cp1.committedOffset);
    writeFileSync(f.path, bytes);
    const before = repo.batches.length;
    const r = await ingestFile(deps(repo), f);
    expect(r.outcome).toBe('ingested');
    const next = repo.batches[before];
    expect(next?.truncateFrom).toBe(cp1.resumeOffset);
    // The re-parse emits the turn that straddled the old end again.
    expect(next?.turns.length).toBeGreaterThan(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('reuses the cached parser when the last commit ended at a safe point', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const repo = new MemoryIngestRepo();
    const cache = new Map<string, FileState>();
    await ingestFile(deps(repo, { cache }), f);
    expect(cache.has(f.path)).toBe(true);
    const before = repo.batches.length;
    appendFileSync(f.path, `${JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' })}\n`);
    const r = await ingestFile(deps(repo, { cache }), f);
    expect(r.outcome).toBe('ingested');
    const b = repo.batches[before];
    expect(b?.truncateFrom).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  it('continues a mid-turn append from the committed end when the parser is cached', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const bytes = readFileSync(f.path);
    writeFileSync(f.path, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const repo = new MemoryIngestRepo();
    const cache = new Map<string, FileState>();
    await ingestFile(deps(repo, { cache }), f);
    const cp = await repo.getFileCheckpoint(f.path);
    expect(cp && cp.resumeOffset < cp.committedOffset).toBe(true);
    expect(cache.get(f.path)?.offset).toBe(cp?.committedOffset);
    writeFileSync(f.path, bytes);
    const before = repo.batches.length;
    expect((await ingestFile(deps(repo, { cache }), f)).outcome).toBe('ingested');
    expect(repo.batches.slice(before).every((b) => b.truncateFrom === undefined)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it('skips unchanged files by stat and retries errored files only after they change', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    let fail = true;
    class Failing extends MemoryIngestRepo {
      override commitBatch(b: IngestBatch) {
        if (fail && b.file.status !== 'error') return Promise.reject(new Error('disk full'));
        return super.commitBatch(b);
      }
    }
    const repo = new Failing();
    expect((await ingestFile(deps(repo), f)).outcome).toBe('error');
    expect((await repo.getFileCheckpoint(f.path))?.status).toBe('error');
    fail = false;
    // Same stat: not retried.
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    appendFileSync(f.path, `${JSON.stringify({ type: 'custom-title', customTitle: 'x' })}\n`);
    expect((await ingestFile(deps(repo), f)).outcome).toBe('ingested');
    expect((await repo.getFileCheckpoint(f.path))?.status).toBe('active');
    rmSync(root, { recursive: true, force: true });
  });

  it('retries an errored file after a chmod-only change (ctime)', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    let fail = true;
    class Failing extends MemoryIngestRepo {
      override commitBatch(b: IngestBatch) {
        if (fail && b.file.status !== 'error') return Promise.reject(new Error('EACCES'));
        return super.commitBatch(b);
      }
    }
    const repo = new Failing();
    expect((await ingestFile(deps(repo), f)).outcome).toBe('error');
    fail = false;
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    await new Promise((r) => setTimeout(r, 20));
    chmodSync(f.path, 0o600);
    expect((await ingestFile(deps(repo), f)).outcome).toBe('ingested');
    rmSync(root, { recursive: true, force: true });
  });

  it('fills in a missing ctime on the next scan (databases migrated to 0004)', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    const cp = repo.files.get(f.path);
    if (!cp) throw new Error('no checkpoint');
    expect(cp.ctimeMs).not.toBeNull();
    const ctime = cp.ctimeMs;
    cp.ctimeMs = null; // as left by migration 0004
    const n = repo.batches.length;
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    expect(repo.files.get(f.path)?.ctimeMs).toBe(ctime);
    const b = repo.batches.slice(n);
    expect(b).toHaveLength(1);
    expect(b[0]?.sessions).toEqual([]);
    expect(b[0]?.file).toEqual({ fileId: cp.fileId, ctimeMs: ctime });
    // Recorded once: the next scan writes nothing.
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    expect(repo.batches).toHaveLength(n + 1);
    rmSync(root, { recursive: true, force: true });
  });

  it('records a half-line append without re-parsing', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    const n = repo.batches.length;
    appendFileSync(f.path, '{"type":"user","mess');
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    const b = repo.batches.slice(n);
    expect(b).toHaveLength(1);
    expect(b[0]?.sessions).toEqual([]);
    expect((await ingestFile(deps(repo), f)).outcome).toBe('unchanged');
    expect(repo.batches).toHaveLength(n + 1);
    rmSync(root, { recursive: true, force: true });
  });

  it('skips an adapter-version rebuild while a session file is missing', async () => {
    const repo = new (class extends MemoryIngestRepo {
      override rebuildSession(id: string) {
        return Promise.reject(new SourceMissingError(id, ['/gone.jsonl']));
      }
    })();
    const f = await mainFile(join(FIXTURES, 'subagent'));
    await ingestFile(deps(repo), f);
    const bumped: Adapter = { ...claudeCodeAdapter, version: claudeCodeAdapter.version + 1 };
    const r = await ingestFile({ repo, adapters: [bumped], now: () => FIXED_NOW }, f);
    expect(r.outcome).toBe('skipped');
    expect(r.error).toMatch(/missing/);
    expect((await repo.getFileCheckpoint(f.path))?.adapterVersion).toBe(claudeCodeAdapter.version);
  });

  it('rebuilds the session when the file was rewritten', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    const bytes = readFileSync(f.path);
    writeFileSync(
      f.path,
      Buffer.concat([Buffer.from('{"type":"mode"}\n'), bytes.subarray(0, 50_000)]),
    );
    const r = await ingestFile(deps(repo), f);
    expect(r.outcome).toBe('rebuilt');
    expect(repo.rebuilt).toEqual([`claude:${MAIN}`]);
    rmSync(root, { recursive: true, force: true });
  });

  it('rebuilds when the adapter version changes', async () => {
    const repo = new MemoryIngestRepo();
    const f = await mainFile(join(FIXTURES, 'subagent'));
    await ingestFile(deps(repo), f);
    const bumped: Adapter = {
      ...claudeCodeAdapter,
      version: claudeCodeAdapter.version + 1,
      matches: (x) => claudeCodeAdapter.matches(x),
      createParser: (o) => claudeCodeAdapter.createParser(o),
    };
    const r = await ingestFile({ repo, adapters: [bumped], now: () => FIXED_NOW }, f);
    expect(r.outcome).toBe('rebuilt');
    expect((await repo.getFileCheckpoint(f.path))?.adapterVersion).toBe(bumped.version);
  });

  it('marks a vanished file missing', async () => {
    const root = copyFixture('subagent');
    const f = await mainFile(root);
    const repo = new MemoryIngestRepo();
    await ingestFile(deps(repo), f);
    rmSync(f.path);
    expect((await ingestFile(deps(repo), f)).outcome).toBe('missing');
    expect((await repo.getFileCheckpoint(f.path))?.status).toBe('missing');
    rmSync(root, { recursive: true, force: true });
  });

  it('treats a tool_use id repeated after its turn closed as the same call', async () => {
    const root = tempDir();
    const dir = join(root, 'p');
    mkdirSync(dir);
    const path = join(dir, `${MAIN}.jsonl`);
    const base = { sessionId: MAIN, cwd: '/tmp/x' };
    const user = (uuid: string, t: number) => ({
      ...base,
      type: 'user',
      uuid,
      timestamp: new Date(t).toISOString(),
      message: { role: 'user', content: `prompt ${uuid}` },
    });
    const assistant = (id: string, t: number) => ({
      ...base,
      type: 'assistant',
      uuid: `u-${id}`,
      timestamp: new Date(t).toISOString(),
      message: {
        id,
        role: 'assistant',
        model: 'm',
        content: [{ type: 'tool_use', id: 'toolu_dup', name: 'Bash', input: { command: 'ls' } }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    const end = (t: number) => ({
      ...base,
      type: 'system',
      subtype: 'turn_duration',
      durationMs: 1,
      timestamp: new Date(t).toISOString(),
    });
    const lines = [
      user('a', 1000),
      assistant('msg_1', 2000),
      end(3000),
      user('b', 4000),
      assistant('msg_2', 5000),
      end(6000),
    ];
    writeFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    const repo = new MemoryIngestRepo();
    const f = (await fixtureFiles(root))[0] as DiscoveredFile;
    expect((await ingestFile(deps(repo), f)).outcome).toBe('ingested');
    const calls = repo.batches.flatMap((b) => b.toolCalls);
    expect(new Set(calls.map((c) => c.seq))).toEqual(new Set([0]));
    const turns = new Map(repo.batches.flatMap((b) => b.turns).map((t) => [t.seq, t]));
    expect([...turns.values()].reduce((n, t) => n + t.toolCallCount, 0)).toBe(1);
    const delta = repo.batches
      .flatMap((b) => b.sessions)
      .reduce((n, u) => n + (u.statsDelta?.toolCallCount ?? 0), 0);
    expect(delta).toBe(1);
    rmSync(root, { recursive: true, force: true });
  });

  it('records unparsable lines on the checkpoint without failing', async () => {
    const root = tempDir();
    const dir = join(root, 'p');
    mkdirSync(dir);
    const path = join(dir, `${MAIN}.jsonl`);
    writeFileSync(path, 'garbage\n{"type":"mode","mode":"default"}\n');
    const repo = new MemoryIngestRepo();
    const f = (await fixtureFiles(root))[0] as DiscoveredFile;
    const r = await ingestFile(deps(repo), f);
    expect(r.outcome).toBe('ingested');
    expect((await repo.getFileCheckpoint(path))?.lastError).toMatch(/1 unparsable line/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('coordinator', () => {
  it('scans roots (most recent first), skips unchanged files and applies liveness', async () => {
    const root = copyFixture('subagent');
    const sessionsDir = tempDir();
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: MAIN }),
    );
    const repo = new MemoryIngestRepo();
    const c = new Coordinator({
      repo,
      roots: { claudeCode: [root], codex: [] },
      claudeSessionsDirs: [sessionsDir],
    });
    const r1 = await c.scanOnce();
    expect(r1.files).toBe(2);
    expect(r1.results.map((x) => x.outcome)).toEqual(['ingested', 'ingested']);
    const main = repo.batches.flatMap((b) => b.sessions).filter((s) => s.id === `claude:${MAIN}`);
    expect(main.at(-1)?.status).toBe('live');
    const r2 = await c.scanOnce();
    expect(r2.results.map((x) => x.outcome)).toEqual(['unchanged', 'unchanged']);
    // The process exits: the session ends without its file changing.
    rmSync(join(sessionsDir, `${process.pid}.json`));
    await c.scanOnce();
    expect(repo.statuses.get(`claude:${MAIN}` as never)).toBe('ended');
    await c.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  });
});

describe('learnPrivate prefilter', () => {
  it('every private key starts with one of the quoted prefixes', async () => {
    const { PRIVATE_KEYS } = await import('@agent-observer/model');
    const { PRIVATE_PREFIXES } = await import('../src/file-task');
    for (const k of PRIVATE_KEYS)
      expect(
        PRIVATE_PREFIXES.some((p) => `"${k}"`.startsWith(p)),
        k,
      ).toBe(true);
  });
});
