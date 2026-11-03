import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyClaudePath,
  classifyFileChange,
  discoverClaude,
  expandHome,
  headHash,
  type LineChunk,
  liveClaudeSessions,
  readLines,
  SourceWatcher,
  statFile,
  tailFingerprint,
} from '../src/index';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/claude-code');
const MAIN = '3edfb073-612d-47e8-bb06-e4dd942889a3';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-source-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function collect(
  path: string,
  offset = 0,
  line = 0,
  chunkSize?: number,
): Promise<LineChunk[]> {
  const out: LineChunk[] = [];
  for await (const c of readLines(path, {
    fileId: 1,
    offset,
    line,
    ...(chunkSize ? { chunkSize } : {}),
  })) {
    out.push(c);
  }
  return out;
}

describe('discovery', () => {
  it('finds main and subagent transcripts and attaches subagent meta', async () => {
    const root = join(FIXTURES, 'subagent');
    const files = await discoverClaude(root);
    const main = files.find((f) => f.role === 'main');
    const sub = files.find((f) => f.role === 'subagent');
    expect(files).toHaveLength(2);
    expect(main).toMatchObject({ agent: 'claude-code', nativeSessionId: MAIN, codec: 'none' });
    expect(sub).toMatchObject({ nativeSessionId: MAIN, subagentId: 'af0903e419966eaf4' });
    expect(sub?.meta).toBeTypeOf('object');
  });

  it('classifies paths without touching the filesystem', () => {
    const root = '/r';
    expect(classifyClaudePath(root, `/r/p/${MAIN}.jsonl`)?.role).toBe('main');
    expect(classifyClaudePath(root, `/r/p/${MAIN}/subagents/agent-x1.jsonl`)?.role).toBe(
      'subagent',
    );
    expect(classifyClaudePath(root, `/r/p/${MAIN}/subagents/agent-x1.meta.json`)?.role).toBe(
      'subagent_meta',
    );
    expect(classifyClaudePath(root, '/r/p/notes.jsonl')).toBeNull();
    expect(classifyClaudePath(root, `/elsewhere/p/${MAIN}.jsonl`)).toBeNull();
  });

  it('returns nothing for a missing root', async () => {
    expect(await discoverClaude(join(tmp(), 'nope'))).toEqual([]);
  });

  it('expands ~', () => {
    expect(expandHome('~/x', '/home/u')).toBe('/home/u/x');
    expect(expandHome('~', '/home/u')).toBe('/home/u');
  });
});

describe('reader', () => {
  it('yields complete lines with byte offsets and leaves a partial line for later', async () => {
    const p = join(tmp(), 'a.jsonl');
    writeFileSync(p, '{"a":1}\n\n{"b":"é"}\r\n{"c":');
    const chunks = await collect(p);
    const recs = chunks.flatMap((c) => c.records);
    expect(recs.map((r) => r.json)).toEqual([{ a: 1 }, { b: 'é' }]);
    expect(recs.map((r) => [r.line, r.offset, r.len])).toEqual([
      [0, 0, 7],
      [2, 9, 10],
    ]);
    const end = chunks.at(-1)?.endOffset ?? 0;
    expect(end).toBe(21);
    appendFileSync(p, '3}\n');
    const more = await collect(p, end, chunks.at(-1)?.endLine ?? 0);
    expect(more.flatMap((c) => c.records).map((r) => [r.json, r.line, r.offset])).toEqual([
      [{ c: 3 }, 3, 21],
    ]);
  });

  it('handles lines larger than the read size', async () => {
    const p = join(tmp(), 'big.jsonl');
    const big = 'x'.repeat(300_000);
    writeFileSync(p, `{"s":"${big}"}\n{"t":2}\n`);
    const chunks = await collect(p, 0, 0, 4096);
    const recs = chunks.flatMap((c) => c.records);
    expect(recs).toHaveLength(2);
    expect((recs[0]?.json as { s: string } | undefined)?.s.length).toBe(300_000);
    expect(recs[1]?.offset).toBe(300_000 + 9);
    const bytes = chunks.reduce((n, c) => n + c.bytes.length, 0);
    expect(bytes).toBe(300_000 + 9 + 8);
  });

  it('marks invalid JSON lines instead of throwing', async () => {
    const p = join(tmp(), 'bad.jsonl');
    writeFileSync(p, 'not json\n{"ok":true}\n');
    const recs = (await collect(p)).flatMap((c) => c.records);
    expect(recs[0]?.parseError).toBeTruthy();
    expect(recs[1]?.json).toEqual({ ok: true });
  });

  it('stops at `end`', async () => {
    const p = join(tmp(), 'e.jsonl');
    writeFileSync(p, '{"a":1}\n{"b":2}\n');
    const recs: unknown[] = [];
    for await (const c of readLines(p, { fileId: 1, offset: 0, line: 0, end: 8 })) {
      recs.push(...c.records.map((r) => r.json));
    }
    expect(recs).toEqual([{ a: 1 }]);
  });
});

describe('fingerprints and identity', () => {
  it('detects appends, rewrites and unchanged files', async () => {
    const p = join(tmp(), 'f.jsonl');
    writeFileSync(p, '{"a":1}\n'.repeat(1000));
    const s1 = await statFile(p);
    if (!s1) throw new Error('stat');
    const committed = s1.size;
    const known = {
      dev: s1.dev,
      ino: s1.ino,
      size: s1.size,
      mtimeMs: s1.mtimeMs,
      headHash: await headHash(p, committed),
      tailFp: await tailFingerprint(p, committed),
      committedOffset: committed,
    };
    const cur = async () => ({
      headHash: await headHash(p, committed),
      tailFp: await tailFingerprint(p, committed),
    });
    expect(classifyFileChange(known, s1, await cur())).toBe('unchanged');
    expect(classifyFileChange(null, s1, await cur())).toBe('new');
    appendFileSync(p, '{"b":2}\n');
    const s2 = await statFile(p);
    if (!s2) throw new Error('stat');
    expect(classifyFileChange(known, s2, await cur())).toBe('appended');
    writeFileSync(p, `{"z":0}\n${'{"a":1}\n'.repeat(1000)}`);
    const s3 = await statFile(p);
    if (!s3) throw new Error('stat');
    expect(classifyFileChange(known, s3, await cur())).toBe('rewritten');
    writeFileSync(p, '{"a":1}\n');
    const s4 = await statFile(p);
    if (!s4) throw new Error('stat');
    expect(classifyFileChange(known, s4, await cur())).toBe('rewritten');
    expect(await statFile(join(tmp(), 'missing'))).toBeNull();
  });
});

describe('liveness', () => {
  it('reports sessions whose pid file belongs to a running process', async () => {
    const d = tmp();
    writeFileSync(
      join(d, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: MAIN.toUpperCase() }),
    );
    writeFileSync(
      join(d, '999999999.json'),
      JSON.stringify({ pid: 999_999_999, sessionId: 'dead' }),
    );
    writeFileSync(join(d, '12.json'), '{broken');
    expect([...(await liveClaudeSessions(d))]).toEqual([MAIN]);
    expect((await liveClaudeSessions(join(d, 'none'))).size).toBe(0);
  });
});

describe('watcher', () => {
  it('reports changed paths and poll ticks', async () => {
    const root = tmp();
    mkdirSync(join(root, 'p'));
    const w = new SourceWatcher({ roots: [root], pollIntervalMs: 50, debounceMs: 10 });
    const polled = new Promise<void>((resolve) => w.once('poll', () => resolve()));
    const changed = new Promise<string[]>((resolve) => w.once('change', resolve));
    w.start();
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(join(root, 'p', `${MAIN}.jsonl`), '{}\n');
    await polled;
    const paths = await Promise.race([
      changed,
      new Promise<string[]>((r) => setTimeout(() => r([]), 2000)),
    ]);
    w.stop();
    // fs.watch delivery is best-effort (the poll tick is the fallback), so only check shape.
    for (const p of paths) expect(p.startsWith(root)).toBe(true);
  });
});
