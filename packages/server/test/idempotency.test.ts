/**
 * Live-append idempotency (design.md §5.4): a transcript that grows in many random pieces —
 * cut mid-line, with small batches and read sizes, with and without the parser cache, main and
 * subagent files interleaved — must end up exactly like a single-pass ingest.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { type FileState, ingestFile } from '@agent-observer/ingest';
import { discoverClaude, discoverCodex } from '@agent-observer/source';
import type { IngestBatch, IngestRepository } from '@agent-observer/storage';
import { dump } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, describe, expect, it } from 'vitest';

const FIX = join(import.meta.dirname, '../../../fixtures/claude-code');
const CODEX_FIX = join(import.meta.dirname, '../../../fixtures/codex');

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Mode {
  cuts: number;
  cache: boolean;
  lines?: number;
  interleave?: boolean;
  seed?: number;
  chunk?: number;
  /** Rewrite the fixture with CRLF line endings. */
  crlf?: boolean;
  /** Codex: write every state of the file as `.jsonl.zst` (compressed prefix). */
  zst?: boolean;
  /**
   * Use only the first lines of the files whose name contains the key: a transcript that
   * stops in the middle (e.g. at a tool call that was never answered).
   */
  head?: Record<string, number>;
}

function fixtureFiles(dir: string): string[] {
  const meta = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8')) as {
    files: { file: string }[];
  };
  const out = meta.files.map((f) => f.file);
  for (const f of [...out]) {
    if (f.includes('/subagents/') && f.endsWith('.jsonl')) {
      out.push(f.replace(/\.jsonl$/, '.meta.json'));
    }
  }
  return out;
}

/** Counts batches and truncations on their way to the store. */
function counting(repo: IngestRepository, stats: { batches: number; truncates: number }) {
  const commitBatch = (b: IngestBatch) => {
    stats.batches++;
    if (b.truncateFrom !== undefined) stats.truncates++;
    return repo.commitBatch(b);
  };
  return new Proxy(repo, {
    get(target, key) {
      if (key === 'commitBatch') return commitBatch;
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

async function run(fixture: string, mode: Mode) {
  const codex = fixture.startsWith('codex/');
  const src = codex ? join(CODEX_FIX, fixture.slice('codex/'.length)) : join(FIX, fixture);
  const root = mkdtempSync(join(tmpdir(), 'ao-idem-'));
  dirs.push(root);
  const files = fixtureFiles(src);
  for (const f of files.filter((x) => x.endsWith('.meta.json'))) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    copyFileSync(join(src, f), join(root, f));
  }
  const jsonl = files.filter((x) => x.endsWith('.jsonl'));
  const read = (f: string) => {
    let b = readFileSync(join(src, f));
    const head = Object.entries(mode.head ?? {}).find(([k]) => f.includes(k))?.[1];
    if (head !== undefined)
      b = Buffer.from(`${b.toString('utf8').split('\n').slice(0, head).join('\n')}\n`);
    return mode.crlf ? Buffer.from(b.toString('utf8').replace(/\n/g, '\r\n'), 'utf8') : b;
  };
  const bytes = new Map(jsonl.map((f) => [f, read(f)]));
  for (const f of jsonl) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    if (mode.zst) writeFileSync(join(root, `${f}.zst`), zstdCompressSync(Buffer.alloc(0)));
    else writeFileSync(join(root, f), '');
  }
  const storage = await createSqliteStorage({ path: ':memory:', now: () => 1 });
  await storage.migrate();
  const cache = new Map<string, FileState>();
  const stats = { batches: 0, truncates: 0 };
  const repo = counting(storage.ingest, stats);
  let seed = mode.seed ?? 1;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const cutsFor = (n: number) => {
    const c = new Set<number>();
    for (let i = 0; i < mode.cuts - 1; i++) c.add(Math.floor(rnd() * n));
    return [...c].sort((a, b) => a - b).concat([n]);
  };
  const plan = jsonl.map((f) => ({ f, cuts: cutsFor(bytes.get(f)?.length ?? 0) }));
  const target = (f: string) => (mode.zst ? `${f}.zst` : f);
  const write = (f: string, b: Buffer) =>
    writeFileSync(join(root, target(f)), mode.zst ? zstdCompressSync(b) : b);
  const step = async (f: string, cut: number) => {
    if (cut >= 0) write(f, (bytes.get(f) ?? Buffer.alloc(0)).subarray(0, cut));
    const found = codex ? await discoverCodex(root) : await discoverClaude(root);
    const d = found.find((x) => relative(root, x.path) === target(f));
    if (!d) throw new Error(`not discovered: ${f}`);
    const r = await ingestFile(
      {
        repo,
        now: () => 1,
        // A Codex `.jsonl` being appended to is live (its parser keeps the last step for the
        // usage record); once complete it has ended.
        ...(codex
          ? {
              statusFor: () =>
                cut >= 0 && cut < (bytes.get(f)?.length ?? 0)
                  ? ('live' as const)
                  : ('ended' as const),
            }
          : {}),
        ...(mode.chunk ? { chunkSize: mode.chunk } : {}),
        ...(mode.cache ? { cache } : {}),
        ...(mode.lines ? { limits: { lines: mode.lines } } : {}),
      },
      d,
    );
    if (r.outcome === 'error') throw new Error(r.error);
  };
  if (mode.interleave) {
    const max = Math.max(...plan.map((p) => p.cuts.length));
    for (let i = 0; i < max; i++) {
      for (const p of plan) await step(p.f, p.cuts[Math.min(i, p.cuts.length - 1)] ?? 0);
    }
  } else {
    for (const p of plan) for (const c of p.cuts) await step(p.f, c);
  }
  const all = await storage.query.listSessions({ rootsOnly: false }, { limit: 500 });
  const ids = all.map((s) => s.id).sort();
  // The counters of every session row are what its rows add up to (a row written twice is
  // one row; a counter added twice is not).
  for (const x of all) {
    const turns = await storage.query.getTurns(x.id);
    let steps = 0;
    let tools = 0;
    for (const t of turns) {
      const d = await storage.query.getTurnDetail(`${x.id}#t${t.seq}` as never);
      steps += d.steps.length;
      tools += d.toolCalls.length;
    }
    expect(
      [x.stats.turnCount, x.stats.stepCount, x.stats.toolCallCount],
      `${x.id} ${JSON.stringify(mode)}`,
    ).toEqual([turns.length, steps, tools]);
  }
  const d = await dump(storage, ids, ['revision']);
  const revisions = all.map((s) => s.revision);
  // A half line and an mtime-only touch are not changes: revisions must stay put.
  const main = plan[0];
  if (main) {
    write(main.f, Buffer.concat([bytes.get(main.f) ?? Buffer.alloc(0), Buffer.from('{"type":')]));
    await step(main.f, -1);
  }
  const after = await storage.query.listSessions({ rootsOnly: false }, { limit: 500 });
  await storage.close();
  return {
    dump: d,
    stats,
    revisionsStable: after.map((s) => s.revision).join() === revisions.join(),
  };
}

const MODES: Mode[] = [
  { cuts: 40, cache: false },
  { cuts: 40, cache: true },
  { cuts: 25, cache: true, lines: 3 },
  { cuts: 25, cache: false, lines: 3 },
  { cuts: 30, cache: true, interleave: true, seed: 7 },
  { cuts: 30, cache: false, interleave: true, seed: 9, lines: 5 },
  { cuts: 60, cache: true, chunk: 4096, lines: 1, seed: 3 },
  { cuts: 60, cache: false, chunk: 4096, lines: 1, seed: 5 },
];

describe('random mid-line appends equal a single pass', () => {
  for (const fx of ['subagent', 'compaction', 'compaction-full']) {
    it(fx, async () => {
      const single = await run(fx, { cuts: 1, cache: false });
      for (const mode of MODES) {
        const got = await run(fx, mode);
        expect(got.dump, JSON.stringify(mode)).toEqual(single.dump);
        // With the cache, appends continue from the committed end without truncate-and-replay.
        if (mode.cache) expect(got.stats.truncates, JSON.stringify(mode)).toBe(0);
        // Without the cache, every append replays from resume_offset: the truncate path runs.
        else expect(got.stats.truncates, JSON.stringify(mode)).toBeGreaterThan(0);
        expect(got.revisionsStable, JSON.stringify(mode)).toBe(true);
      }
    }, 120_000);

    it(`${fx} with CRLF line endings resumes at the right offsets`, async () => {
      const single = await run(fx, { cuts: 1, cache: false, crlf: true });
      expect(single.revisionsStable).toBe(true);
      for (const mode of [
        { cuts: 30, cache: false, crlf: true, lines: 3 },
        { cuts: 30, cache: true, crlf: true, chunk: 4096, seed: 11 },
      ]) {
        const got = await run(fx, mode);
        expect(got.dump, JSON.stringify(mode)).toEqual(single.dump);
      }
    }, 60_000);
  }
});

describe('Codex: random mid-line appends equal a single pass (.jsonl and .jsonl.zst)', () => {
  const fx = 'codex/subagent-compaction';
  it('plain .jsonl, with and without the parser cache', async () => {
    const single = await run(fx, { cuts: 1, cache: false });
    for (const mode of MODES) {
      const got = await run(fx, mode);
      expect(got.dump, JSON.stringify(mode)).toEqual(single.dump);
      // Buffered output items stay in the cached parser: appends continue without a replay.
      if (mode.cache) expect(got.stats.truncates, JSON.stringify(mode)).toBe(0);
      else expect(got.stats.truncates, JSON.stringify(mode)).toBeGreaterThan(0);
      expect(got.revisionsStable, JSON.stringify(mode)).toBe(true);
    }
  }, 180_000);

  it('a rollout that stops at an unanswered call: the step without usage is written once it has ended', async () => {
    // The parent rollout up to a `function_call` whose usage record and output never came.
    const name = 'faba581deb17';
    const file = fixtureFiles(join(CODEX_FIX, 'subagent-compaction')).find((f) => f.includes(name));
    const lines = readFileSync(
      join(CODEX_FIX, 'subagent-compaction', file as string),
      'utf8',
    ).split('\n');
    const kind = (l: string | undefined) => {
      const j = JSON.parse(l || '{}') as { type?: string; payload?: { type?: string } };
      return j.payload?.type ?? j.type;
    };
    const open = lines.findIndex(
      (l, i) =>
        i > 40 && kind(l) === 'function_call' && kind(lines[i + 1]) === 'token_usage_record',
    );
    expect(open).toBeGreaterThan(40);
    const head = { [name]: open + 1 };
    const single = await run(fx, { cuts: 1, cache: false, head });
    // One step more than the same bytes with the usage-less step still held back would give:
    // the whole rollout has it too, so the cut one is a strict prefix in steps.
    for (const mode of MODES) {
      const got = await run(fx, { ...mode, head });
      expect(got.dump, JSON.stringify(mode)).toEqual(single.dump);
      if (mode.cache) expect(got.stats.truncates, JSON.stringify(mode)).toBe(0);
      expect(got.revisionsStable, JSON.stringify(mode)).toBe(true);
    }
    for (const mode of [
      { cuts: 30, cache: false, crlf: true, lines: 3, head },
      { cuts: 30, cache: true, crlf: true, chunk: 4096, seed: 11, head },
      { cuts: 12, cache: false, zst: true, lines: 5, head },
      { cuts: 12, cache: true, zst: true, chunk: 4096, seed: 13, head },
    ]) {
      const base = await run(fx, {
        cuts: 1,
        cache: false,
        head,
        ...(mode.crlf ? { crlf: true } : {}),
        ...(mode.zst ? { zst: true } : {}),
      });
      const got = await run(fx, mode);
      expect(got.dump, JSON.stringify(mode)).toEqual(base.dump);
    }
    // Plain and compressed give the same rows (a .zst is always finished).
    expect((await run(fx, { cuts: 1, cache: false, zst: true, head })).dump).toEqual(single.dump);
  }, 240_000);

  it('CRLF line endings', async () => {
    const single = await run(fx, { cuts: 1, cache: false, crlf: true });
    expect(single.revisionsStable).toBe(true);
    for (const mode of [
      { cuts: 30, cache: false, crlf: true, lines: 3 },
      { cuts: 30, cache: true, crlf: true, chunk: 4096, seed: 11 },
    ]) {
      const got = await run(fx, mode);
      expect(got.dump, JSON.stringify(mode)).toEqual(single.dump);
    }
  }, 60_000);

  it('.jsonl.zst: decompressed offsets resume exactly and match the plain file', async () => {
    const plain = await run(fx, { cuts: 1, cache: false });
    const single = await run(fx, { cuts: 1, cache: false, zst: true });
    for (const mode of [
      { cuts: 12, cache: false, zst: true, lines: 5 },
      { cuts: 12, cache: true, zst: true, chunk: 4096, seed: 13 },
      { cuts: 12, cache: false, zst: true, crlf: true, seed: 17 },
    ]) {
      const got = await run(fx, mode);
      const base = mode.crlf
        ? await run(fx, { cuts: 1, cache: false, zst: true, crlf: true })
        : single;
      expect(got.dump, JSON.stringify(mode)).toEqual(base.dump);
      expect(got.revisionsStable, JSON.stringify(mode)).toBe(true);
    }
    // Same rows as the plain .jsonl, except that what is buffered at the end of a finished
    // (.zst) rollout is emitted: this fixture ends with task_complete, so nothing is.
    expect(single.dump).toEqual(plain.dump);
  }, 120_000);
});

describe('a deleted file that comes back shorter', () => {
  it('is re-imported from scratch and becomes active again', async () => {
    const src = join(FIX, 'subagent');
    const main = fixtureFiles(src).find((f) => f.endsWith('.jsonl') && !f.includes('subagents'));
    if (!main) throw new Error('no main transcript');
    const full = readFileSync(join(src, main));
    const lines = full.toString('utf8').split('\n');
    const short = Buffer.from(`${lines.slice(0, 100).join('\n')}\n`);
    const ingestOnce = async (
      root: string,
      storage: Awaited<ReturnType<typeof createSqliteStorage>>,
    ) => {
      const d = (await discoverClaude(root)).find((x) => relative(root, x.path) === main);
      if (!d) throw new Error('not discovered');
      return ingestFile({ repo: storage.ingest, now: () => 1 }, d);
    };
    const setup = (bytes: Buffer) => {
      const root = mkdtempSync(join(tmpdir(), 'ao-back-'));
      dirs.push(root);
      mkdirSync(dirname(join(root, main)), { recursive: true });
      writeFileSync(join(root, main), bytes);
      return root;
    };

    const root = setup(full);
    const storage = await createSqliteStorage({ path: ':memory:', now: () => 1 });
    await storage.migrate();
    expect((await ingestOnce(root, storage)).outcome).toBe('ingested');
    const d0 = (await discoverClaude(root)).find((x) => relative(root, x.path) === main);
    rmSync(join(root, main));
    if (d0)
      expect((await ingestFile({ repo: storage.ingest, now: () => 1 }, d0)).outcome).toBe(
        'missing',
      );
    writeFileSync(join(root, main), short);
    expect((await ingestOnce(root, storage)).outcome).toBe('rebuilt');
    const cp = await storage.ingest.getFileCheckpoint(join(root, main));
    expect(cp?.status).toBe('active');
    expect(cp?.committedOffset).toBe(short.length);

    const fresh = await createSqliteStorage({ path: ':memory:', now: () => 1 });
    await fresh.migrate();
    await ingestOnce(setup(short), fresh);
    const ids = (await fresh.query.listSessions({ rootsOnly: false }, { limit: 50 })).map(
      (s) => s.id,
    );
    expect(ids.length).toBeGreaterThan(0);
    const got = await dump(storage, ids, ['revision']);
    expect(got).toEqual(await dump(fresh, ids, ['revision']));
    const status = (await storage.query.listSessions({ rootsOnly: false }, { limit: 50 }))[0]
      ?.status;
    expect(status).not.toBe('source_missing');
    await storage.close();
    await fresh.close();
  });
});
