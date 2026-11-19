/**
 * What a parser holds back while its file may still grow is written when the session ends
 * without another byte (design.md §4.2, §5.4): the liveness timeout of a running server, a
 * restart after it, a scan in manual mode, the `.jsonl` turning into its `.zst`. The end state
 * is always that of a fresh single-pass import of the same file; a session that goes on after
 * that still ends up like a single pass.
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { zstdCompressSync } from 'node:zlib';
import { type AssembledRows, Assembler, Coordinator, registrationOf } from '@agent-observer/ingest';
import type { SessionId } from '@agent-observer/model';
import { discoverCodex, statFile } from '@agent-observer/source';
import { type ChangeSet, emptyBatch } from '@agent-observer/storage';
import { dump } from '@agent-observer/storage/contract';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatOnceReport } from '../src/once';

const CODEX = join(import.meta.dirname, '../../../fixtures/codex/subagent-compaction');
const DAY = 'sessions/2026/10/20';
const FILE = 'rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl';
const SID = 'codex:01a15767-13f8-7172-b2bb-faba581deb17' as SessionId;
const CHILD_FILE = 'rollout-2026-10-20T14-10-36-01a157ee-e427-78f2-bcd2-496f9f45080c.jsonl';
const CHILD = 'codex:01a157ee-e427-78f2-bcd2-496f9f45080c' as SessionId;
const MIN = 60_000;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
// Liveness of a Codex rollout is its mtime against the clock: the clock moves, the file does not.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date());
});
afterEach(() => {
  vi.useRealTimers();
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

const ALL = readFileSync(join(CODEX, DAY, FILE), 'utf8')
  .split('\n')
  .filter(Boolean);
/** The rollout up to a `function_call` that has neither its usage record nor its output yet. */
const kind = (line: string | undefined): string => {
  const j = JSON.parse(line ?? '{}') as { type?: string; payload?: { type?: string } };
  return j.payload?.type ?? j.type ?? '';
};
const OPEN = ALL.findIndex(
  (l, i) => i > 40 && kind(l) === 'function_call' && kind(ALL[i + 1]) === 'token_usage_record',
);
if (OPEN < 0) throw new Error('the fixture has no function_call followed by its usage record');
const text = (lines: string[], eol = '\n') => lines.map((l) => l + eol).join('');
const CUT = text(ALL.slice(0, OPEN + 1));

interface Home {
  root: string;
  file: string;
  db: string;
}
function home(): Home {
  const dir = mkdtempSync(join(tmpdir(), 'ao-final-'));
  dirs.push(dir);
  const root = join(dir, 'sessions');
  mkdirSync(join(dir, DAY), { recursive: true });
  return { root, file: join(dir, DAY, FILE), db: join(dir, 'observer.db') };
}

type Store = Awaited<ReturnType<typeof createSqliteStorage>>;
async function open(h: Home): Promise<Store> {
  const s = await createSqliteStorage({ path: h.db });
  await s.migrate();
  return s;
}
const coordinator = (h: Home, s: Store, changes?: ChangeSet[], notices?: string[]) =>
  new Coordinator({
    repo: s.ingest,
    roots: { claudeCode: [], codex: [h.root] },
    ...(changes ? { onChanges: (c) => changes.push(c) } : {}),
    ...(notices ? { onNotice: (m) => notices.push(m) } : {}),
  });
/** What a prune must not see come back: blobs, search docs, rows. */
const content = (h: Home) => {
  const d = new DatabaseSync(h.db, { readOnly: true });
  const n = (q: string) => Number((d.prepare(q).get() as { n: number }).n);
  try {
    return {
      blobs: n('SELECT count(*) AS n FROM blobs'),
      docs: n('SELECT count(*) AS n FROM search_bodies'),
      revision: n('SELECT sum(revision) AS n FROM sessions'),
      status: (
        d.prepare('SELECT status FROM sessions WHERE id = ?').all(SID) as { status: string }[]
      ).map((r) => r.status),
    };
  } finally {
    d.close();
  }
};
const forgetRepair = (h: Home) => {
  const d = new DatabaseSync(h.db);
  d.exec("DELETE FROM app_state WHERE key = 'final_flush_repair'");
  d.close();
};
const state = async (s: Store, sid: SessionId = SID) => {
  let steps = 0;
  let tools = 0;
  let errors = 0;
  const turns = await s.query.getTurns(sid);
  for (const t of turns) {
    const d = await s.query.getTurnDetail(`${sid}#t${t.seq}` as never);
    steps += d.steps.length;
    tools += d.toolCalls.length;
    errors += d.toolCalls.filter((c) => c.status === 'error').length;
  }
  const sessions = await s.query.listSessions({ rootsOnly: false }, { limit: 10 });
  // The counters of the session row are what its rows add up to, in every state these tests
  // look at: something flushed twice shows here first (the rows are upserts, the counters
  // are sums).
  const stats = sessions.find((x) => x.id === sid)?.stats;
  if (stats) {
    expect({
      turnCount: stats.turnCount,
      stepCount: stats.stepCount,
      toolCallCount: stats.toolCallCount,
      toolErrorCount: stats.toolErrorCount,
      compactionCount: stats.compactionCount,
    }).toEqual({
      turnCount: turns.length,
      stepCount: steps,
      toolCallCount: tools,
      toolErrorCount: errors,
      compactionCount: (await s.query.getContextCurve(sid)).compactions.length,
    });
  }
  return {
    dump: await dump(s, [sid], ['revision']),
    steps,
    status: sessions.map((x) => x.status),
  };
};

/** A fresh store that reads the finished file once: what every other path must end up as. */
async function fresh(
  bytes: string | Buffer,
  name = FILE,
  sid: SessionId = SID,
): Promise<Awaited<ReturnType<typeof state>>> {
  const h = home();
  writeFileSync(h.file.replace(FILE, name), bytes);
  const t = Date.now();
  later(10 * MIN);
  const s = await open(h);
  try {
    await coordinator(h, s).scanOnce();
    return await state(s, sid);
  } finally {
    await s.close();
    vi.setSystemTime(t);
  }
}

/** A store as an earlier version left it: the session ended, its last flush was not final. */
async function asLeftByAnEarlierVersion(h: Home, opts: { zst?: boolean } = {}): Promise<void> {
  const s = await open(h);
  await coordinator(h, s).scanOnce();
  const cp = await s.ingest.getFileCheckpoint(h.file);
  if (!cp) throw new Error('no checkpoint');
  // What it did when the session timed out: the status, and nothing else. Its checkpoint had
  // the file's stat (so the file was skipped from then on), and the repair had never run.
  const st = await statFile(h.file);
  if (!st) throw new Error('no file');
  await s.ingest.commitBatch(
    emptyBatch({ fileId: cp.fileId, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs }),
  );
  await s.ingest.setSessionStatus([SID], 'ended');
  if (opts.zst) {
    // Codex then compressed the rollout: the `.zst` took over the checkpoint (stat recorded,
    // so nothing was flushed here either).
    rmSync(h.file);
    writeFileSync(`${h.file}.zst`, zstdCompressSync(Buffer.from(CUT)));
    const zst = (await discoverCodex(h.root)).find((f) => f.path === `${h.file}.zst`);
    const zs = await statFile(`${h.file}.zst`);
    if (!zst || !zs) throw new Error('no .zst');
    const moved = await s.ingest.ensureFile(registrationOf(zst));
    await s.ingest.markFileSuperseded(cp.fileId, moved.fileId);
    await s.ingest.commitBatch(
      emptyBatch({
        fileId: moved.fileId,
        dev: zs.dev,
        ino: zs.ino,
        size: zs.size,
        mtimeMs: zs.mtimeMs,
        ctimeMs: zs.ctimeMs,
      }),
    );
  }
  await s.close();
  forgetRepair(h);
}

describe('Codex: the step held back for its usage record', () => {
  it.each([false, true])('finalizes repeated response usage (restart %s)', async (restart) => {
    const first = ALL[OPEN + 1] as string;
    const second = JSON.parse(first);
    second.timestamp = new Date(Date.parse(second.timestamp) + 1000).toISOString();
    second.payload.usage.output_tokens += 100;
    const bytes = CUT + text([first, JSON.stringify(second)]);
    const want = await fresh(bytes);
    const h = home();
    writeFileSync(h.file, bytes);
    let s = await open(h);
    let c = coordinator(h, s);
    await c.scanOnce();
    const before = await s.ingest.sessionRowCounts(SID);
    if (restart) {
      await s.close();
      s = await open(h);
      c = coordinator(h, s);
    }
    later(6 * MIN);
    await c.scanOnce();
    expect(await s.ingest.sessionRowCounts(SID)).toEqual({ ...before, status: 'ended' });
    expect(await state(s)).toEqual(want);
    await s.close();
  });

  it('finalizes a legacy missing checkpoint when the same bytes return', async () => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h);
    const s = await open(h);
    const cp = await s.ingest.getFileCheckpoint(h.file);
    if (!cp) throw new Error('no checkpoint');
    renameSync(h.file, `${h.file}.away`);
    await s.ingest.markFileMissing(cp.fileId);
    later(6 * MIN);
    const c = coordinator(h, s);
    await c.scanOnce();
    renameSync(`${h.file}.away`, h.file);
    await c.scanOnce();
    expect(await state(s)).toEqual(want);
    await s.close();
  });

  it.each(['watch', 'scan'])('retries a vanished batch after a failed %s commit', async (entry) => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    const errors: string[] = [];
    const c = new Coordinator({
      repo: s.ingest,
      roots: { claudeCode: [], codex: [h.root] },
      onError: (message) => errors.push(message),
    });
    await c.scanOnce();
    rmSync(h.file);
    const commits = vi.spyOn(s.ingest, 'commitBatch');
    commits.mockRejectedValueOnce(new Error('failed vanished commit'));
    if (entry === 'watch') await c.ingestPaths([h.file]);
    else {
      const report = await c.scanOnce();
      expect(report.errors.join()).toContain('failed vanished commit');
      expect(report.results).toContainEqual(
        expect.objectContaining({ outcome: 'error', error: 'failed vanished commit' }),
      );
    }
    expect(errors.join()).toContain('failed vanished commit');
    expect((await s.ingest.getFileCheckpoint(h.file))?.status).toBe('active');
    if (entry === 'watch') await c.ingestPaths([h.file]);
    else await c.scanOnce();
    expect(commits).toHaveBeenCalledTimes(2);
    expect(commits.mock.calls[1]?.[0]).toBe(commits.mock.calls[0]?.[0]);
    expect((await state(s)).steps).toBe(want.steps);
    const settled = content(h);
    expect(settled.status).toEqual(['source_missing']);
    await c.scanOnce();
    expect(content(h)).toEqual(settled);
    await s.close();
  });

  it('leaves a pruned session alone when its cached live file vanishes', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    const c = coordinator(h, s);
    await c.scanOnce();
    await s.ingest.setSessionStatus([SID], 'ended');
    await s.ingest.prune({
      pruneAfterDays: 1,
      maxDbBytes: 2 ** 40,
      now: Date.now() + 400 * 86_400_000,
    });
    const before = content(h);
    expect(before.status).toEqual(['pruned']);
    rmSync(h.file);
    await c.scanOnce();
    expect(content(h)).toEqual(before);
    await s.close();
  });

  it('retries a rolled-back repair transaction in the same process', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h);
    later(6 * MIN);
    const s = await open(h);
    const d = new DatabaseSync(h.db);
    d.exec(`CREATE TRIGGER fail_repair BEFORE INSERT ON app_state WHEN NEW.key = 'final_flush_repair'
      BEGIN SELECT RAISE(ABORT, 'failed repair'); END`);
    const c = coordinator(h, s);
    await c.scanOnce();
    expect((await s.ingest.getFileCheckpoint(h.file))?.mtimeMs).not.toBeNull();
    d.exec('DROP TRIGGER fail_repair');
    d.close();
    expect((await c.scanOnce()).reopened).toBe(1);
    expect(await state(s)).toEqual(await fresh(CUT));
    await s.close();
  });

  it.each(['', '{'])('skips unchanged live files without a complete line (%j)', async (prefix) => {
    const h = home();
    writeFileSync(h.file, prefix);
    const s = await open(h);
    const c = coordinator(h, s);
    await c.scanOnce();
    expect((await c.scanOnce()).results[0]?.outcome).toBe('unchanged');
    appendFileSync(h.file, CUT.slice(prefix.length));
    expect((await c.scanOnce()).results[0]?.outcome).toBe('ingested');
    expect((await c.scanOnce()).results[0]?.outcome).toBe('unchanged');
    later(6 * MIN);
    await c.scanOnce();
    expect(await state(s)).toEqual(await fresh(CUT));
    await s.close();
  });

  it('is in a fresh import of the file, and one step more than while it is live', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    await coordinator(h, s).scanOnce();
    const live = await state(s);
    await s.close();
    expect(live.status).toEqual(['live']);
    const done = await fresh(CUT);
    expect(done.status).toEqual(['ended']);
    expect(done.steps).toBe(live.steps + 1);
  });

  it('is written when the session times out in a running server, and the change is announced', async () => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    const changes: ChangeSet[] = [];
    const c = coordinator(h, s, changes);
    await c.scanOnce();
    // While it is live nothing is written, however often it is looked at.
    changes.length = 0;
    for (let i = 0; i < 3; i++) {
      const r = await c.scanOnce();
      expect(r.results.map((x) => x.outcome)).toEqual(['unchanged']);
    }
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    expect((await state(s)).steps).toBe(want.steps - 1);
    // Five minutes without a byte: the session has ended.
    later(6 * MIN);
    const r = await c.scanOnce();
    expect(r.results.map((x) => x.outcome)).toEqual(['ingested']);
    expect(await state(s)).toEqual(want);
    // An open page learns of the step without a reload.
    const kinds = changes.flatMap((x) => x.changes).filter((x) => x.sessionId === SID);
    expect(kinds.map((x) => x.kind)).toEqual(expect.arrayContaining(['session_upsert', 'turn']));
    // Nothing more to do afterwards: the next scans skip the file by its stat.
    changes.length = 0;
    for (let i = 0; i < 2; i++) {
      expect((await c.scanOnce()).results.map((x) => x.outcome)).toEqual(['unchanged']);
    }
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    expect(await state(s)).toEqual(want);
    await c.stop();
    await s.close();
  });

  it('is written by the first scan of a server started after the timeout (also a manual-mode scan)', async () => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    let s = await open(h);
    await coordinator(h, s).scanOnce();
    await s.close();
    later(6 * MIN);
    s = await open(h);
    const c = coordinator(h, s);
    expect((await c.scanOnce()).results.map((x) => x.outcome)).toEqual(['ingested']);
    expect(await state(s)).toEqual(want);
    expect((await c.scanOnce()).results.map((x) => x.outcome)).toEqual(['unchanged']);
    await s.close();
  });

  it('wherever the rollout stops: a spread of cut points in both rollouts of the fixture', async () => {
    for (const [name, sid] of [
      [FILE, SID],
      [CHILD_FILE, CHILD],
    ] as const) {
      const lines = readFileSync(join(CODEX, DAY, name), 'utf8')
        .split('\n')
        .filter(Boolean);
      const cuts = new Set<number>([OPEN + 1]);
      for (let n = 3; n < lines.length; n += Math.ceil(lines.length / 24)) cuts.add(n);
      for (const n of name === FILE ? cuts : [...cuts].filter((x) => x !== OPEN + 1)) {
        const bytes = text(lines.slice(0, n));
        const want = await fresh(bytes, name, sid);
        // The same file read while live, then timed out: once in the same process, once
        // after a restart.
        for (const restart of [false, true]) {
          const h = home();
          const file = h.file.replace(FILE, name);
          writeFileSync(file, bytes);
          let s = await open(h);
          let c = coordinator(h, s);
          await c.scanOnce();
          if (restart) {
            await s.close();
            s = await open(h);
            c = coordinator(h, s);
          }
          later(6 * MIN);
          await c.scanOnce();
          expect(await state(s, sid), `${name} cut at line ${n}, restart ${restart}`).toEqual(want);
          await s.close();
        }
      }
    }
  }, 240_000);

  it('the .jsonl is replaced by its .zst after the timeout was missed', async () => {
    const zst = `${FILE}.zst`;
    const want = await fresh(zstdCompressSync(Buffer.from(CUT)), zst);
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    const c = coordinator(h, s);
    await c.scanOnce();
    expect((await state(s)).steps).toBe(want.steps - 1);
    // Codex compresses the finished rollout: the .jsonl goes, the .zst holds the same bytes.
    rmSync(h.file);
    writeFileSync(`${h.file}.zst`, zstdCompressSync(Buffer.from(CUT)));
    await c.scanOnce();
    const got = await state(s);
    expect(got.steps).toBe(want.steps);
    expect(got.status).toEqual(['ended']);
    // The rows are the same; they point at the file that holds them now.
    const strip = async (st: Store) => dump(st, [SID], ['revision', 'raw', 'resultRaw']);
    const ref = home();
    writeFileSync(`${ref.file}.zst`, zstdCompressSync(Buffer.from(CUT)));
    const rs = await open(ref);
    await coordinator(ref, rs).scanOnce();
    expect(await strip(s)).toEqual(await strip(rs));
    await rs.close();
    await s.close();
  });

  it('a session that goes on after it was finalised ends up like a single pass', async () => {
    for (const eol of ['\n', '\r\n']) {
      const whole = text(ALL, eol);
      const want = await fresh(whole);
      for (const restart of [false, true]) {
        const h = home();
        writeFileSync(h.file, text(ALL.slice(0, OPEN + 1), eol));
        let s = await open(h);
        let c = coordinator(h, s);
        await c.scanOnce();
        later(6 * MIN);
        await c.scanOnce();
        // It resumes: the rest arrives in pieces (cut mid-line), each one seen while live.
        const rest = Buffer.from(text(ALL.slice(OPEN + 1), eol));
        const piece = Math.ceil(rest.length / 7);
        for (let at = 0; at < rest.length; at += piece) {
          if (restart) {
            await s.close();
            s = await open(h);
            c = coordinator(h, s);
          }
          appendFileSync(h.file, rest.subarray(at, at + piece));
          // (The clock follows the file: it was written just now.)
          vi.setSystemTime(statSync(h.file).mtimeMs + 1000);
          await c.scanOnce();
        }
        expect((await state(s)).status).toEqual(['live']);
        later(6 * MIN);
        await c.scanOnce();
        expect(await state(s), `eol ${JSON.stringify(eol)}, restart ${restart}`).toEqual(want);
        await s.close();
      }
    }
  }, 120_000);

  it('the file vanishes while the session is live: what the parser held is written first', async () => {
    const want = await fresh(CUT);
    // Whichever notices first: the file-watch event for the path, or the next scan.
    for (const first of ['watch', 'scan'] as const) {
      const h = home();
      writeFileSync(h.file, CUT);
      const s = await open(h);
      const changes: ChangeSet[] = [];
      const c = coordinator(h, s, changes);
      await c.scanOnce();
      rmSync(h.file);
      changes.length = 0;
      if (first === 'watch') await c.ingestPaths([h.file]);
      else await c.scanOnce();
      const got = await state(s);
      expect(got.steps, first).toBe(want.steps);
      expect(got.status, first).toEqual(['source_missing']);
      expect(
        changes.flatMap((x) => x.changes).map((x) => x.kind),
        first,
      ).toContain('turn');
      // The other one comes after: nothing more happens.
      changes.length = 0;
      if (first === 'watch') await c.scanOnce();
      else await c.ingestPaths([h.file]);
      expect((await state(s)).steps, first).toBe(want.steps);
      expect(
        changes.flatMap((x) => x.changes),
        first,
      ).toEqual([]);
      await s.close();
    }
  });

  it('a file that vanishes while live and comes back is not flushed twice', async () => {
    const more = text(ALL.slice(0, OPEN + 9));
    const want = { same: await fresh(CUT), longer: await fresh(more) };
    for (const first of ['watch', 'scan'] as const) {
      for (const back of ['same', 'longer'] as const) {
        for (const restart of [false, true]) {
          const label = `${first} first, back ${back}, restart ${restart}`;
          const h = home();
          writeFileSync(h.file, CUT);
          let s = await open(h);
          let c = coordinator(h, s);
          await c.scanOnce();
          // It goes away while its session is live: what the parser held is written.
          renameSync(h.file, `${h.file}.away`);
          if (first === 'watch') await c.ingestPaths([h.file]);
          else await c.scanOnce();
          await c.scanOnce();
          expect((await state(s)).steps, label).toBe(want.same.steps);
          if (restart) {
            await s.close();
            s = await open(h);
            c = coordinator(h, s);
          }
          // It is back: with the bytes it had, or with more.
          if (back === 'same') renameSync(`${h.file}.away`, h.file);
          else writeFileSync(h.file, more);
          vi.setSystemTime(statSync(h.file).mtimeMs + 1000);
          await c.scanOnce();
          await state(s);
          await c.scanOnce();
          later(6 * MIN);
          await c.scanOnce();
          expect(await state(s), label).toEqual(want[back]);
          await c.scanOnce();
          expect(await state(s), label).toEqual(want[back]);
          await s.close();
        }
      }
    }
  }, 120_000);

  it('a file that had nothing held when it vanished comes back without a second look at its rows', async () => {
    // Read live up to the end of a turn, gone, back unchanged after a restart.
    const whole = text(ALL);
    const want = await fresh(whole);
    const h = home();
    writeFileSync(h.file, whole);
    let s = await open(h);
    let c = coordinator(h, s);
    await c.scanOnce();
    renameSync(h.file, `${h.file}.away`);
    await c.scanOnce();
    // The checkpoint no longer reads as "not flushed as final".
    const gone = (await s.ingest.listFiles()).find((f) => f.path.endsWith(FILE));
    expect(gone).toMatchObject({ status: 'missing', mtimeMs: 0 });
    await s.close();
    s = await open(h);
    c = coordinator(h, s);
    renameSync(`${h.file}.away`, h.file);
    later(6 * MIN);
    const r = await c.scanOnce();
    expect(r.results.map((x) => x.finalFlush)).toEqual([undefined]);
    expect(await state(s)).toEqual(want);
    await s.close();
  });

  it('a live file replaced by the same bytes under a new inode stays readable, and is still finalised', async () => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    const s = await open(h);
    const c = coordinator(h, s);
    await c.scanOnce();
    const turn = (await s.query.getTurns(SID))[0];
    const detail = await s.query.getTurnDetail(`${SID}#t${turn?.seq ?? 0}` as never);
    const raw = detail.blocks.find((b) => b.raw)?.raw;
    if (!raw) throw new Error('no raw ref');
    const line = await s.query.getRaw(raw);
    expect(line).toContain('"type"');
    const before = await s.ingest.getFileCheckpoint(h.file);
    // An editor's save, a sync tool: a new file takes the path, with the same content.
    writeFileSync(`${h.file}.tmp`, CUT);
    renameSync(`${h.file}.tmp`, h.file);
    vi.setSystemTime(statSync(h.file).mtimeMs + 1000);
    expect(statSync(h.file).ino).not.toBe(before?.ino);
    await expect(s.query.getRaw(raw)).rejects.toThrow();
    const r = await c.scanOnce();
    expect(r.results.map((x) => x.outcome)).toEqual(['unchanged']);
    // The checkpoint follows the file (so its records are readable again), and still says
    // "not flushed as final".
    const after = await s.ingest.getFileCheckpoint(h.file);
    expect(after).toMatchObject({ ino: statSync(h.file).ino, size: before?.size, mtimeMs: null });
    expect(await s.query.getRaw(raw)).toBe(line);
    expect((await state(s)).status).toEqual(['live']);
    // Nothing is written by the scans that follow while nothing changes.
    const settled = await s.ingest.getFileCheckpoint(h.file);
    await c.scanOnce();
    expect(await s.ingest.getFileCheckpoint(h.file)).toEqual(settled);
    later(6 * MIN);
    await c.scanOnce();
    expect(await state(s)).toEqual(want);
    await s.close();
  });

  it('a store first filled by an import has nothing to repair: its first scan says nothing', async () => {
    const h = home();
    // The file is somewhere else (not under a root) and is imported, then a server starts.
    const outside = join(h.root, '..', 'elsewhere');
    mkdirSync(outside, { recursive: true });
    const file = join(outside, FILE);
    writeFileSync(file, CUT);
    let s = await open(h);
    const report = await coordinator(h, s).importPaths([file]);
    expect(report).toMatchObject({ imported: 1, errors: 0 });
    const want = await state(s);
    expect(want.steps).toBe((await fresh(CUT)).steps);
    await s.close();
    s = await open(h);
    const notices: string[] = [];
    const changes: ChangeSet[] = [];
    const first = await coordinator(h, s, changes, notices).scanOnce();
    expect(first.reopened).toBeUndefined();
    expect(first.results.map((x) => [x.outcome, x.finalFlush])).toEqual([['unchanged', undefined]]);
    expect(notices).toEqual([]);
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    expect(await state(s)).toEqual(want);
    // The same for a store that was empty when this version first opened it.
    const empty = home();
    const es = await open(empty);
    await coordinator(empty, es).scanOnce();
    writeFileSync(empty.file, CUT);
    later(6 * MIN);
    const n2: string[] = [];
    const scan = await coordinator(empty, es, undefined, n2).scanOnce();
    expect(scan.reopened).toBeUndefined();
    expect(n2).toEqual([]);
    await es.close();
  });

  it('a store left by an earlier version is repaired by the next scan, once', async () => {
    const want = await fresh(CUT);
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h);
    later(6 * MIN);
    let s = await open(h);
    expect((await state(s)).steps).toBe(want.steps - 1);
    expect((await state(s)).status).toEqual(['ended']);
    const changes: ChangeSet[] = [];
    const first = await coordinator(h, s, changes).scanOnce();
    expect(first.reopened).toBe(1);
    expect(first.results.map((x) => x.outcome)).toEqual(['ingested']);
    // `ingest --once` says so in its line (and nothing when there was nothing to repair).
    const line = { files: 1, sessions: 1, ms: 1, outcomes: { ingested: 1 }, errors: [] };
    expect(formatOnceReport({ ...line, reopened: 1 })).toBe(
      '1 files, 1 sessions in 1 ms: {"ingested":1}; 1 session file(s) whose session had ended without a final flush were read once more',
    );
    expect(formatOnceReport(line)).toBe('1 files, 1 sessions in 1 ms: {"ingested":1}');
    expect(await state(s)).toEqual(want);
    expect(changes.flatMap((x) => x.changes).map((x) => x.kind)).toContain('turn');
    // Only once per store: later scans and later processes do not look again.
    expect((await coordinator(h, s).scanOnce()).reopened).toBeUndefined();
    await s.close();
    s = await open(h);
    const again = await coordinator(h, s).scanOnce();
    expect(again.reopened).toBeUndefined();
    expect(again.results.map((x) => x.outcome)).toEqual(['unchanged']);
    expect(await s.ingest.reopenUnfinalized(['codex'])).toBe(0);
    await s.close();
  });

  it('a store left by an earlier version whose rollout was compressed since is repaired too', async () => {
    const want = await fresh(zstdCompressSync(Buffer.from(CUT)), `${FILE}.zst`);
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h, { zst: true });
    later(6 * MIN);
    const s = await open(h);
    expect((await state(s)).steps).toBe(want.steps - 1);
    const first = await coordinator(h, s).scanOnce();
    expect(first.reopened).toBe(1);
    const got = await state(s);
    expect(got.steps).toBe(want.steps);
    expect(got.status).toEqual(['ended']);
    expect((await coordinator(h, s).scanOnce()).results.map((x) => x.outcome)).toEqual([
      'unchanged',
    ]);
    await s.close();
  });

  it('the repair leaves pruned sessions pruned', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h);
    // The session was pruned since (its file is still there, stopped inside a turn).
    let s = await open(h);
    const far = Date.now() + 400 * 86_400_000;
    const pruned = await s.ingest.prune({ pruneAfterDays: 1, maxDbBytes: 2 ** 40, now: far });
    expect(pruned.prunedSessions).toEqual([SID]);
    await s.close();
    forgetRepair(h);
    const before = content(h);
    expect(before.status).toEqual(['pruned']);
    later(6 * MIN);
    s = await open(h);
    const changes: ChangeSet[] = [];
    const first = await coordinator(h, s, changes).scanOnce();
    expect(first.reopened).toBeUndefined();
    expect(first.results.map((x) => x.outcome)).toEqual(['unchanged']);
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    await s.close();
    // Not a blob, not a search doc, not a revision more.
    expect(content(h)).toEqual(before);
  });

  it('a pruned session is never written back by a final flush; new bytes still bring it back', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    let s = await open(h);
    const c = coordinator(h, s);
    await c.scanOnce();
    // Its checkpoint says "not flushed as final" (the session was live), and then the session
    // is pruned before any scan saw it ended.
    expect((await s.ingest.getFileCheckpoint(h.file))?.mtimeMs).toBeNull();
    await s.ingest.setSessionStatus([SID], 'ended');
    const far = Date.now() + 400 * 86_400_000;
    expect(
      (await s.ingest.prune({ pruneAfterDays: 1, maxDbBytes: 2 ** 40, now: far })).prunedSessions,
    ).toEqual([SID]);
    await s.close();
    const before = content(h);
    later(6 * MIN);
    // The same process (its parser is cached) and a new one: neither writes anything.
    s = await open(h);
    const changes: ChangeSet[] = [];
    const again = coordinator(h, s, changes);
    const r = await again.scanOnce();
    expect(r.results.map((x) => [x.outcome, x.finalFlush])).toEqual([['unchanged', true]]);
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    expect(content(h)).toEqual(before);
    // The stat is recorded: it is not looked at again.
    expect((await s.ingest.getFileCheckpoint(h.file))?.mtimeMs).not.toBeNull();
    expect((await again.scanOnce()).results.map((x) => [x.outcome, x.finalFlush])).toEqual([
      ['unchanged', undefined],
    ]);
    expect(content(h)).toEqual(before);
    // New bytes are what takes a session out of `pruned`.
    appendFileSync(h.file, text(ALL.slice(OPEN + 1, OPEN + 6)));
    vi.setSystemTime(statSync(h.file).mtimeMs + 1000);
    await again.scanOnce();
    expect(content(h).status).toEqual(['live']);
    expect(content(h).blobs).toBeGreaterThan(before.blobs);
    await s.close();
  });

  it('a final flush that has nothing new writes nothing and announces nothing', async () => {
    // (1) A store whose rows are already complete (the file was first read when it had
    // ended), reopened by the repair: read once more, nothing written.
    const done = home();
    writeFileSync(done.file, CUT);
    later(6 * MIN);
    let s = await open(done);
    await coordinator(done, s).scanOnce();
    const want = await state(s);
    await s.close();
    forgetRepair(done);
    const before = content(done);
    s = await open(done);
    const changes: ChangeSet[] = [];
    const notices: string[] = [];
    const r = await coordinator(done, s, changes, notices).scanOnce();
    expect(r.reopened).toBe(1);
    expect(r.results.map((x) => [x.outcome, x.finalFlush])).toEqual([['unchanged', true]]);
    expect(changes.flatMap((x) => x.changes)).toEqual([]);
    expect(notices).toEqual([
      '1 session file(s) whose session had ended without a final flush were read once more; 0 had something left to write',
    ]);
    expect(await state(s)).toEqual(want);
    await s.close();
    expect(content(done)).toEqual(before);
    // (2) A rollout that ended at a turn boundary, read while live: when it times out there is
    // nothing to flush. Only the status changes (and is announced as that).
    const whole = home();
    vi.setSystemTime(Date.now() - 6 * MIN);
    writeFileSync(whole.file, text(ALL));
    vi.setSystemTime(statSync(whole.file).mtimeMs + 1000);
    s = await open(whole);
    const c = coordinator(whole, s, changes);
    await c.scanOnce();
    expect(content(whole).status).toEqual(['live']);
    const live = content(whole);
    later(6 * MIN);
    changes.length = 0;
    const end = await c.scanOnce();
    expect(end.results.map((x) => [x.outcome, x.finalFlush])).toEqual([['unchanged', true]]);
    expect(changes.flatMap((x) => x.changes).map((x) => x.kind)).toEqual(['session_upsert']);
    expect(content(whole)).toEqual({ ...live, status: ['ended'], revision: live.revision + 1 });
    expect(await state(s)).toEqual(await fresh(text(ALL)));
    await s.close();
  });

  it('a repair that was interrupted goes on in the next process, and says so again', async () => {
    const h = home();
    writeFileSync(h.file, CUT);
    await asLeftByAnEarlierVersion(h);
    later(6 * MIN);
    // The process that started the repair died right after marking the files.
    let s = await open(h);
    expect(await s.ingest.reopenUnfinalized(['codex'])).toBe(1);
    await s.close();
    s = await open(h);
    const notices: string[] = [];
    const c = coordinator(h, s, undefined, notices);
    const first = await c.scanOnce();
    expect(first.reopened).toBe(1);
    expect(notices).toEqual([
      '1 session file(s) whose session had ended without a final flush were read once more; 1 had something left to write',
    ]);
    expect(await state(s)).toEqual(await fresh(CUT));
    // Said once per process; later scans have nothing to report.
    expect((await c.scanOnce()).reopened).toBeUndefined();
    expect(notices).toHaveLength(1);
    await s.close();
  });

  it('the repair leaves files alone that ended at a turn boundary, compressed or not', async () => {
    const h = home();
    // A finished rollout (it ends with task_complete), and the same compressed under another
    // thread's name.
    writeFileSync(h.file, text(ALL));
    writeFileSync(
      `${h.file.replace(FILE, CHILD_FILE)}.zst`,
      zstdCompressSync(readFileSync(join(CODEX, DAY, CHILD_FILE))),
    );
    later(6 * MIN);
    const s = await open(h);
    await coordinator(h, s).scanOnce();
    const d = new DatabaseSync(h.db);
    d.exec("DELETE FROM app_state WHERE key = 'final_flush_repair'");
    d.close();
    expect(await s.ingest.reopenUnfinalized(['codex'])).toBe(0);
    expect(await s.ingest.reopenUnfinalized(['codex'])).toBe(0);
    await s.close();
  });
});

describe('a dry replay holds a bounded number of rows, whatever the size of the file', () => {
  // About 11 read chunks (1 MiB each), and ends at the unanswered call: the final flush is due.
  const BIG = text(ALL.slice(0, 3)) + text(ALL.slice(3)).repeat(10) + text(ALL.slice(3, OPEN + 1));
  const rowsOf = (r: AssembledRows) =>
    r.turns.length +
    r.steps.length +
    r.contentBlocks.length +
    r.toolCalls.length +
    r.compactions.length;

  /** Rows of the drains during `fn`: in total, in the largest one, and most still reachable. */
  const budget = async (fn: () => Promise<void>) => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const drained: { rows: WeakRef<object>; n: number }[] = [];
    const out = { drains: 0, total: 0, largest: 0, reachable: 0 };
    const drain = Assembler.prototype.drain;
    Assembler.prototype.drain = function (this: Assembler): AssembledRows {
      gc();
      let alive = 0;
      for (const d of drained) if (d.rows.deref() !== undefined) alive += d.n;
      out.reachable = Math.max(out.reachable, alive);
      const r = drain.call(this);
      const n = rowsOf(r);
      out.drains++;
      out.total += n;
      out.largest = Math.max(out.largest, n);
      drained.push({ rows: new WeakRef(r.contentBlocks), n });
      return r;
    };
    try {
      await fn();
    } finally {
      Assembler.prototype.drain = drain;
    }
    return out;
  };
  const expectBounded = (b: Awaited<ReturnType<typeof budget>>) => {
    expect(b.drains).toBeGreaterThanOrEqual(10);
    expect(b.largest).toBeLessThan(b.total / 4);
    expect(b.reachable).toBeLessThan(b.total / 4);
  };

  it('the compare pass of a restart after the timeout', async () => {
    const h = home();
    writeFileSync(h.file, BIG);
    let s = await open(h);
    await coordinator(h, s).scanOnce();
    await s.close();
    later(6 * MIN);
    s = await open(h);
    const c = coordinator(h, s);
    const b = await budget(async () => {
      const r = await c.scanOnce();
      expect(r.results.map((x) => x.finalFlush)).toEqual([true]);
    });
    expectBounded(b);
    expect(await state(s)).toEqual(await fresh(BIG));
    await s.close();
  }, 60_000);

  it('the replay up to the resume point when new bytes arrive after a restart', async () => {
    const h = home();
    writeFileSync(h.file, BIG);
    let s = await open(h);
    await coordinator(h, s).scanOnce();
    await s.close();
    const more = text(ALL.slice(OPEN + 1, OPEN + 3));
    appendFileSync(h.file, more);
    s = await open(h);
    const c = coordinator(h, s);
    const b = await budget(async () => {
      await c.scanOnce();
    });
    expectBounded(b);
    later(6 * MIN); // still live above: what it holds is flushed when it ends
    await c.scanOnce();
    expect(await state(s)).toEqual(await fresh(BIG + more));
    await s.close();
  }, 60_000);
});

describe('Claude Code: nothing is held back while a session is live', () => {
  const CLAUDE = join(import.meta.dirname, '../../../fixtures/claude-code');
  const cases = [
    ['subagent', 'project-2/3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl'],
    ['compaction', ''],
  ] as const;

  for (const [fixture, named] of cases) {
    it(`${fixture}: live, then ended without a byte, equals a fresh import at every kind of cut`, async () => {
      const meta = JSON.parse(readFileSync(join(CLAUDE, fixture, 'fixture.json'), 'utf8')) as {
        files: { file: string; kind: string }[];
      };
      const rel = named || (meta.files.find((f) => f.kind === 'claude-main')?.file as string);
      const uuid = (rel.split('/').pop() as string).replace('.jsonl', '');
      const sid = `claude:${uuid}` as SessionId;
      const lines = readFileSync(join(CLAUDE, fixture, rel), 'utf8')
        .split('\n')
        .filter(Boolean);
      const rec = lines.map(
        (l) =>
          JSON.parse(l) as {
            type?: string;
            subtype?: string;
            message?: { id?: string; content?: unknown };
          },
      );
      const has = (i: number, block: string) => {
        const content = rec[i]?.message?.content;
        return (
          Array.isArray(content) && (content as { type?: string }[]).some((b) => b.type === block)
        );
      };
      // The places where something could be pending: an assistant message still arriving in
      // several records (same message.id), a tool call without its result, an open turn
      // (right after the prompt), a compaction between its boundary and its summary.
      const cuts = new Set<number>();
      const first = (pred: (i: number) => boolean) => {
        const i = rec.findIndex((_, n) => pred(n));
        if (i >= 0) cuts.add(i + 1);
        return i;
      };
      const split = first(
        (i) =>
          rec[i]?.type === 'assistant' &&
          rec[i + 1]?.type === 'assistant' &&
          rec[i]?.message?.id !== undefined &&
          rec[i]?.message?.id === rec[i + 1]?.message?.id,
      );
      const call = first((i) => rec[i]?.type === 'assistant' && has(i, 'tool_use'));
      const prompt = first((i) => rec[i]?.type === 'user' && !has(i, 'tool_result'));
      first((i) => rec[i]?.type === 'system' && rec[i]?.subtype === 'compact_boundary');
      expect(call).toBeGreaterThan(0);
      expect(prompt).toBeGreaterThanOrEqual(0);
      if (fixture === 'subagent') expect(split).toBeGreaterThan(0);
      for (let n = 5; n < lines.length; n += Math.ceil(lines.length / 10)) cuts.add(n);
      for (const n of cuts) {
        const bytes = text(lines.slice(0, n));
        const make = () => {
          const dir = mkdtempSync(join(tmpdir(), 'ao-final-claude-'));
          dirs.push(dir);
          const root = join(dir, 'projects');
          const file = join(root, rel);
          mkdirSync(join(file, '..'), { recursive: true });
          mkdirSync(join(dir, 'sessions'), { recursive: true });
          writeFileSync(file, bytes);
          return { dir, root, db: join(dir, 'observer.db') };
        };
        const scan = async (h: ReturnType<typeof make>, s: Store) =>
          new Coordinator({
            repo: s.ingest,
            roots: { claudeCode: [h.root], codex: [] },
            claudeSessionsDirs: [join(h.dir, 'sessions')],
          }).scanOnce();
        const view = async (s: Store) => ({
          dump: await dump(s, [sid], ['revision']),
          status: (await s.query.listSessions({}, { limit: 5 })).map((x) => x.status),
        });
        // The reference: the same bytes read once, the process gone.
        const ref = make();
        const rs = await createSqliteStorage({ path: ref.db });
        await rs.migrate();
        await scan(ref, rs);
        const want = await view(rs);
        await rs.close();
        expect(want.status).toEqual(['ended']);
        // Read while the CLI is running, then the CLI exits and nothing else happens.
        const h = make();
        const pid = join(h.dir, 'sessions', `${process.pid}.json`);
        writeFileSync(pid, JSON.stringify({ pid: process.pid, sessionId: uuid }));
        const s = await createSqliteStorage({ path: h.db });
        await s.migrate();
        await scan(h, s);
        expect((await view(s)).status, `cut ${n}`).toEqual(['live']);
        rmSync(pid);
        const after = await scan(h, s);
        // The file is not read again: nothing was waiting in its parser.
        expect(after.results.map((x) => x.outcome)).toEqual(['unchanged']);
        expect(await view(s), `${fixture} cut at line ${n}`).toEqual(want);
        await s.close();
      }
    }, 240_000);
  }
});
