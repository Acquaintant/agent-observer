/** ingestRawBodies against the in-memory repo (design.md §4.4, §5.4 step 9): what a pass commits. */
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Coordinator } from '../src/coordinator';
import {
  ingestRawBodies,
  RAW_BODY_GIVEN_UP_BATCH,
  RAW_BODY_PENDING_MS,
  restoreRawBodies,
} from '../src/raw-bodies';
import { MemoryIngestRepo } from './memory-repo';

const FIX = join(import.meta.dirname, '../../../fixtures/claude-code/raw-bodies/raw-bodies');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function copy(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-rawing-'));
  dirs.push(d);
  cpSync(FIX, d, { recursive: true });
  return d;
}
const lines = (dir: string) =>
  readFileSync(join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
const at = (line: string) => Date.parse((JSON.parse(line) as { timestamp: string }).timestamp);

describe('ingestRawBodies', () => {
  it('commits every indexed call once, with its pieces as blobs and the checkpoint', async () => {
    const dir = copy();
    const repo = new MemoryIngestRepo();
    const now = () => at(lines(dir)[5] as string) + 1000;
    const scan = await ingestRawBodies({ repo, now }, { dir, maxAgeDays: 30 });
    expect(scan).toMatchObject({
      active: true,
      lines: 6,
      badLines: 0,
      stored: 6,
      pending: 0,
      missing: 0,
      expired: 0,
    });
    const bodies = repo.rawBodies.flatMap((b) => b.bodies);
    expect(bodies.map((b) => [b.status, b.querySource, b.thread?.type ?? null])).toEqual([
      ['ok', 'sdk', 'create'],
      ['ok', 'sdk', 'continue'],
      ['ok', 'sdk', 'create'],
      ['ok', 'sdk', 'continue'],
      ['ok', 'compact', null],
      ['ok', 'sdk', 'create'],
    ]);
    // Every piece and response a row names is a blob of the same commit or an earlier one.
    const blobs = new Set(repo.rawBodies.flatMap((b) => b.blobs.map((x) => x.hash)));
    for (const b of bodies) {
      for (const p of b.parts ?? []) expect(blobs.has(p.hash)).toBe(true);
      expect(blobs.has(b.responseHash as string)).toBe(true);
      expect(b.params).not.toContain('user_id');
      expect(JSON.stringify(b.parts)).not.toContain('cache_control');
    }
    // Only the compact call carries a prompt; the account ids were learned, not stored.
    expect(bodies.map((b) => b.promptHash !== undefined)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
    ]);
    expect(repo.rawBodies.flatMap((b) => b.privateValues ?? []).length).toBeGreaterThan(0);
    const size = readFileSync(join(dir, 'index.jsonl')).length;
    expect((await repo.ensureRawBodyDir(dir)).committedOffset).toBe(size);
    // Nothing new: nothing committed.
    const n = repo.rawBodies.length;
    expect(await ingestRawBodies({ repo, now }, { dir, maxAgeDays: 30 })).toMatchObject({
      lines: 0,
      stored: 0,
    });
    expect(repo.rawBodies).toHaveLength(n);
  });

  it('leaves a half-written last line for the next pass', async () => {
    const dir = copy();
    const all = lines(dir);
    const last = all[5] as string;
    writeFileSync(join(dir, 'index.jsonl'), `${all.slice(0, 5).join('\n')}\n${last.slice(0, 40)}`);
    const repo = new MemoryIngestRepo();
    const now = () => at(last) + 1000;
    const cfg = { dir, maxAgeDays: 30 };
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ lines: 5, stored: 5 });
    writeFileSync(join(dir, 'index.jsonl'), `${all.join('\n')}\n`);
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ lines: 1, stored: 1 });
  });

  it('waits ten minutes for a file by the clock, not by how often it looked; takes it whenever it comes', async () => {
    const dir = copy();
    const all = lines(dir);
    const last = all[5] as string;
    const entry = JSON.parse(all[1] as string) as { request_id: string; response_file: string };
    const later = JSON.parse(all[3] as string) as { request_id: string; request_file: string };
    // The index line is there before its file (and one request never comes at all).
    rmSync(join(dir, entry.response_file));
    rmSync(join(dir, later.request_file));
    const repo = new MemoryIngestRepo();
    let clock = at(last) + 1000;
    const now = () => clock;
    const cfg = { dir, maxAgeDays: 30 };
    const rowsOf = (id: string) =>
      repo.rawBodies.flatMap((b) => b.bodies).filter((b) => b.requestId === id);
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({
      lines: 6,
      stored: 4,
      pending: 2,
      missing: 0,
    });
    // Looked at again and again within the same second (every file event is a pass): still
    // waited for, and nothing is read or written while the files look the same.
    for (let i = 0; i < 50; i++) {
      expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ pending: 2, missing: 0 });
    }
    expect(rowsOf(entry.request_id)).toHaveLength(1);
    // Nine minutes on it is still waited for; the file comes and is taken.
    clock = at(all[1] as string) + RAW_BODY_PENDING_MS - 60_000;
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ pending: 2, missing: 0 });
    copyFileSync(join(FIX, entry.response_file), join(dir, entry.response_file));
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ stored: 1, pending: 1 });
    expect(rowsOf(entry.request_id).at(-1)).toMatchObject({ status: 'ok', attempts: 2 });
    // The other one: ten minutes after its call it is given up, once.
    clock = at(all[3] as string) + RAW_BODY_PENDING_MS + 1;
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ pending: 0, missing: 1 });
    expect(rowsOf(later.request_id).at(-1)).toMatchObject({ status: 'request_missing' });
    const given = rowsOf(later.request_id).length;
    for (let i = 0; i < 5; i++) await ingestRawBodies({ repo, now }, cfg);
    expect(rowsOf(later.request_id)).toHaveLength(given);
    // Hours later the file is there after all (a scan sees the directory change): taken.
    clock += 5 * 3_600_000;
    copyFileSync(join(FIX, later.request_file), join(dir, later.request_file));
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ stored: 1, missing: 0 });
    expect(rowsOf(later.request_id).at(-1)).toMatchObject({ status: 'ok' });
    expect(await repo.listPendingRawBodies(1, { which: 'missing' })).toEqual([]);
  });

  it('given-up bodies are looked at again only when the directory changed; rebuild --raw-bodies looks at all', async () => {
    const dir = copy();
    const all = lines(dir);
    const e = JSON.parse(all[3] as string) as { request_id: string; request_file: string };
    rmSync(join(dir, e.request_file));
    const repo = new MemoryIngestRepo();
    const now = () => at(all[5] as string) + RAW_BODY_PENDING_MS + 60_000;
    // (No waiting for the directory's timestamp to settle in a test.)
    const deps = { repo, now, dirSettleMs: 0 };
    const cfg = { dir, maxAgeDays: 30 };
    const rowsOf = () =>
      repo.rawBodies.flatMap((b) => b.bodies).filter((b) => b.requestId === e.request_id);
    expect(await ingestRawBodies(deps, cfg)).toMatchObject({ stored: 5, missing: 1 });
    // The directory as it is has been seen: scans do not even ask for the given-up bodies.
    await ingestRawBodies(deps, cfg);
    expect((await repo.ensureRawBodyDir(dir)).givenUpDirMtime).not.toBeNull();
    const asked = repo.givenUpListings;
    for (let i = 0; i < 20; i++) await ingestRawBodies(deps, cfg);
    expect(repo.givenUpListings).toBe(asked);
    expect(rowsOf()).toHaveLength(1);
    // A file appears (the directory changes): looked at once. It is half written: read once
    // more, not forever.
    writeFileSync(join(dir, e.request_file), '{"model":');
    expect(await ingestRawBodies(deps, cfg)).toMatchObject({ stored: 0, missing: 1 });
    expect(rowsOf()).toHaveLength(2);
    expect(rowsOf().at(-1)).toMatchObject({ status: 'request_missing', attempts: 2 });
    for (let i = 0; i < 5; i++) await ingestRawBodies(deps, cfg);
    expect(rowsOf()).toHaveLength(2);
    // Rewritten in place the directory does not change, so a scan does not see it…
    copyFileSync(join(FIX, e.request_file), join(dir, e.request_file));
    for (let i = 0; i < 3; i++) await ingestRawBodies(deps, cfg);
    expect(rowsOf()).toHaveLength(2);
    // …`rebuild --raw-bodies` looks at every body without content, whatever its files looked like.
    expect(await restoreRawBodies(deps, cfg)).toEqual({
      active: true,
      checked: 1,
      restored: 1,
      tooOld: 0,
      noFiles: 0,
    });
    expect(rowsOf().at(-1)).toMatchObject({ status: 'ok' });
    expect(repo.rawBodies.at(-1)?.restore).toBe(true);
  });

  it('more given-up bodies than a batch: a batch per pass, then nothing until the directory changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ao-rawing-'));
    dirs.push(dir);
    const N = RAW_BODY_GIVEN_UP_BATCH * 2 + 10;
    const t = Date.now() - 3_600_000;
    let text = '';
    for (let i = 0; i < N; i++)
      text += `${JSON.stringify({
        timestamp: new Date(t + i).toISOString(),
        session_id: '00000000-0000-4000-8000-000000000001',
        query_source: 'sdk',
        request_id: `req_${i}`,
        request_file: `f${i}.request.json`,
        response_file: `req_${i}.response.json`,
      })}\n`;
    writeFileSync(join(dir, 'index.jsonl'), text);
    const repo = new MemoryIngestRepo();
    const deps = { repo, dirSettleMs: 0 };
    expect(await ingestRawBodies(deps, { dir })).toMatchObject({ lines: N, missing: N });
    // The look at all of them takes three passes (a batch each); then scans stop asking.
    for (let i = 0; i < 3; i++) await ingestRawBodies(deps, { dir });
    expect(await repo.ensureRawBodyDir(dir)).toMatchObject({ sweepDirMtime: null, sweepAfter: 0 });
    const asked = repo.givenUpListings;
    for (let i = 0; i < 5; i++) await ingestRawBodies(deps, { dir });
    expect(repo.givenUpListings).toBe(asked);
    // The files of one near the end appear: found within three passes, one batch per pass.
    const k = N - 3;
    writeFileSync(join(dir, `f${k}.request.json`), '{"model":"m","messages":[]}');
    writeFileSync(join(dir, `req_${k}.response.json`), '{"id":"msg"}');
    const got: number[] = [];
    for (let i = 0; i < 3; i++) got.push((await ingestRawBodies(deps, { dir })).stored);
    expect(got).toEqual([0, 0, 1]);
    expect(repo.givenUpListings).toBe(asked + 3);
  });

  it('a line without a timestamp, or with one still to come, counts from when it was first seen', async () => {
    const dir = copy();
    const all = lines(dir).map((l) => JSON.parse(l) as Record<string, unknown>);
    const seen = at(lines(dir)[5] as string) + 1000;
    const { timestamp: _t, ...bare } = all[0] as Record<string, unknown>;
    const ahead: Record<string, unknown> = {
      ...all[1],
      timestamp: new Date(seen + 3 * 86_400_000).toISOString(),
    };
    // Neither has its response yet.
    rmSync(join(dir, String(bare.response_file)));
    rmSync(join(dir, String(ahead.response_file)));
    writeFileSync(join(dir, 'index.jsonl'), `${JSON.stringify(bare)}\n${JSON.stringify(ahead)}\n`);
    const repo = new MemoryIngestRepo();
    let clock = seen;
    const now = () => clock;
    const cfg = { dir, maxAgeDays: 30 };
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ lines: 2, pending: 2 });
    const [a, b] = repo.rawBodies.flatMap((x) => x.bodies);
    // Not 0 (which would be 1970: past every retention, never waited for).
    expect(a).toMatchObject({ at: seen, ageAt: seen, atMissing: true, status: 'pending' });
    expect(b).toMatchObject({ at: seen + 3 * 86_400_000, ageAt: seen, status: 'pending' });
    expect(b?.atMissing).toBeUndefined();
    // Both are waited for ten minutes from then, and given up after.
    clock = seen + RAW_BODY_PENDING_MS - 1;
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ pending: 2, missing: 0 });
    clock = seen + RAW_BODY_PENDING_MS;
    expect(await ingestRawBodies({ repo, now }, cfg)).toMatchObject({ pending: 0, missing: 2 });
    // Neither is past a 30-day retention on the day it was seen, the "future" one included.
    const fresh = new MemoryIngestRepo();
    clock = seen;
    await ingestRawBodies({ repo: fresh, now }, cfg);
    expect(fresh.rawBodies.flatMap((x) => x.bodies).map((x) => x.status)).toEqual([
      'pending',
      'pending',
    ]);
  });

  it('the same input at the same time gives the same outcome; lines read again of dropped bodies are not read', async () => {
    const dir = copy();
    const all = lines(dir);
    const first = JSON.parse(all[0] as string) as { request_file: string };
    rmSync(join(dir, first.request_file));
    const t = at(all[5] as string);
    const run = async (now: number) => {
      const repo = new MemoryIngestRepo();
      const scan = await ingestRawBodies({ repo, now: () => now }, { dir, maxAgeDays: 30 });
      return { repo, scan, status: repo.rawBodies.flatMap((b) => b.bodies).map((b) => b.status) };
    };
    // Which of "waited for" and "given up" a body without its file is depends on the time of
    // its call and the clock, and on nothing else.
    const early = [await run(t + 60_000), await run(t + 60_000)];
    expect(early[0]?.status).toEqual(['pending', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(early[1]?.status).toEqual(early[0]?.status);
    expect(early[1]?.scan).toEqual(early[0]?.scan);
    const late = [await run(t + 3_600_000), await run(t + 3_600_000)];
    expect(late[0]?.status).toEqual(['request_missing', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(late[1]?.status).toEqual(late[0]?.status);
    // Bodies whose content was dropped (here: seen 40 days on), then the index starts over:
    // the lines are read, the files are not.
    const repo = new MemoryIngestRepo();
    const old = { repo, now: () => t + 40 * 86_400_000 };
    expect(await ingestRawBodies(old, { dir, maxAgeDays: 30 })).toMatchObject({ expired: 6 });
    writeFileSync(join(dir, 'index.jsonl'), `${[...all].reverse().join('\n')}\n`);
    const n = repo.rawBodies.flatMap((b) => b.bodies).length;
    // (Also with the limit lifted: what was dropped is not read again by a scan.)
    expect(await ingestRawBodies(old, { dir })).toMatchObject({
      lines: 6,
      stored: 0,
      expired: 0,
      final: 6,
    });
    expect(repo.rawBodies.flatMap((b) => b.bodies)).toHaveLength(n);
    expect(repo.rawBodies.flatMap((b) => b.blobs)).toEqual([]);
  });

  it('counts bodies, not index lines: a request id named three times is one body', async () => {
    const dir = copy();
    const all = lines(dir);
    writeFileSync(join(dir, 'index.jsonl'), `${[all[0], all[0], all[1], all[0]].join('\n')}\n`);
    const repo = new MemoryIngestRepo();
    const now = () => at(all[5] as string) + 1000;
    expect(await ingestRawBodies({ repo, now }, { dir })).toMatchObject({
      lines: 4,
      stored: 2,
      pending: 0,
      missing: 0,
    });
    // The same for bodies that were dropped before and are named again.
    const old = new MemoryIngestRepo();
    const later = { repo: old, now: () => at(all[5] as string) + 40 * 86_400_000 };
    expect(await ingestRawBodies(later, { dir, maxAgeDays: 30 })).toMatchObject({
      lines: 4,
      expired: 2,
    });
    appendFileSync(join(dir, 'index.jsonl'), `${all[0]}\n${all[0]}\n${all[1]}\n`);
    expect(await ingestRawBodies(later, { dir, maxAgeDays: 30 })).toMatchObject({
      lines: 3,
      expired: 0,
      final: 2,
    });
  });

  it('reads nothing of a call past the age limit, and only files of the right kind', async () => {
    const dir = copy();
    const all = lines(dir);
    const last = at(all[5] as string);
    const late = new MemoryIngestRepo();
    expect(
      await ingestRawBodies(
        { repo: late, now: () => last + 40 * 86_400_000 },
        { dir, maxAgeDays: 30 },
      ),
    ).toMatchObject({ lines: 6, stored: 0, expired: 6 });
    expect(late.rawBodies.flatMap((b) => b.blobs)).toEqual([]);
    // Without a limit they are kept however old.
    const forever = new MemoryIngestRepo();
    expect(
      await ingestRawBodies({ repo: forever, now: () => last + 4000 * 86_400_000 }, { dir }),
    ).toMatchObject({ stored: 6, expired: 0 });
    // `request_file` must name a `.request.json`, `response_file` a `.response.json`.
    const e = JSON.parse(all[0] as string) as Record<string, string>;
    const swapped = {
      ...e,
      request_id: 'req_swapped',
      request_file: e.response_file,
      response_file: e.request_file,
    };
    appendFileSync(join(dir, 'index.jsonl'), `${JSON.stringify(swapped)}\n`);
    const repo = new MemoryIngestRepo();
    await ingestRawBodies({ repo, now: () => last + 3_600_000 }, { dir });
    const row = repo.rawBodies.flatMap((b) => b.bodies).find((b) => b.requestId === 'req_swapped');
    expect(row).toMatchObject({ status: 'request_missing', filesSig: '-|-' });
    expect(row?.parts).toBeUndefined();
    expect(row?.responseHash).toBeUndefined();
  });

  it('is inactive without the directory or its index', async () => {
    const repo = new MemoryIngestRepo();
    const d = mkdtempSync(join(tmpdir(), 'ao-rawing-'));
    dirs.push(d);
    expect((await ingestRawBodies({ repo }, { dir: join(d, 'none') })).active).toBe(false);
    expect((await ingestRawBodies({ repo }, { dir: d })).active).toBe(false);
    expect(repo.rawBodies).toEqual([]);
  });
});

describe('Coordinator: raw bodies past their age', () => {
  it('asks the store at the end of every scan, whatever retention.auto says, and says when something went', async () => {
    const dir = copy();
    const root = mkdtempSync(join(tmpdir(), 'ao-rawing-root-'));
    dirs.push(root);
    const repo = new MemoryIngestRepo();
    const notices: string[] = [];
    // No `retention` schedule (retention.auto is off): the expiry does not depend on it.
    const c = new Coordinator({
      repo,
      roots: { claudeCode: [root], codex: [] },
      rawBodies: [{ dir, maxAgeDays: 30 }],
      onNotice: (m) => notices.push(m),
    });
    repo.nextExpiry = { expired: 2, blobsRemoved: 5 };
    const first = await c.scanOnce();
    expect(first.rawBodies).toMatchObject({ lines: 6 });
    expect(first.rawBodiesExpired).toEqual({ expired: 2, blobsRemoved: 5 });
    expect(repo.expiries).toEqual([{ maxAgeDays: 30 }]);
    expect(notices).toEqual([
      'raw bodies: dropped the stored content of 2 call(s) older than 30 day(s) (5 blob(s) freed); the files in the directory are not touched',
    ]);
    // Every scan asks; nothing to drop is nothing to say.
    const second = await c.scanOnce();
    expect(second.rawBodiesExpired).toBeUndefined();
    expect(repo.expiries).toHaveLength(2);
    expect(notices).toHaveLength(1);
    // Kept forever (no age limit): never asked. Also with the directory gone, the stored
    // bodies still age.
    const forever = new MemoryIngestRepo();
    await new Coordinator({
      repo: forever,
      roots: { claudeCode: [root], codex: [] },
      rawBodies: [{ dir }],
    }).scanOnce();
    expect(forever.expiries).toEqual([]);
    const gone = new MemoryIngestRepo();
    await new Coordinator({
      repo: gone,
      roots: { claudeCode: [root], codex: [] },
      rawBodies: [{ dir: join(root, 'no-such-dir'), maxAgeDays: 7 }],
    }).scanOnce();
    expect(gone.expiries).toEqual([{ maxAgeDays: 7 }]);
  });
});
