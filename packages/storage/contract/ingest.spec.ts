import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeContextWindow,
  emptySessionStats,
  importRootPath,
  type SessionId,
} from '@agent-observer/model';
import { expect, it } from 'vitest';
import { emptyBatch, type IngestBatch } from '../src/batch';
import { NotFoundError, SourceMissingError } from '../src/errors';
import { remapFileIds } from '../src/golden';
import type { ContractContext } from './context';
import { dump, loadGolden, registerFiles, replay, sessionsOf } from './golden-data';

const SUB = 'claude-code-subagent' as const;

/** Session stats a single-pass ingest implies: summed deltas, last absolute values. */
function expectedStats(batches: IngestBatch[], id: SessionId) {
  const s = emptySessionStats();
  let agent: string | undefined;
  let model: string | undefined;
  for (const b of batches) {
    for (const u of b.sessions) {
      if (u.id !== id) continue;
      agent = u.agent;
      if (u.model !== undefined) model = u.model;
      const d = u.statsDelta ?? {};
      s.turnCount += d.turnCount ?? 0;
      s.stepCount += d.stepCount ?? 0;
      s.toolCallCount += d.toolCallCount ?? 0;
      s.toolErrorCount += d.toolErrorCount ?? 0;
      s.compactionCount += d.compactionCount ?? 0;
      s.subagentCount += d.subagentCount ?? 0;
      if (d.usage) {
        s.usage.input += d.usage.input;
        s.usage.output += d.usage.output;
        s.usage.cacheRead += d.usage.cacheRead;
        s.usage.cacheWrite += d.usage.cacheWrite;
        s.usage.reasoning += d.usage.reasoning;
      }
      if (u.peakContextTokens !== undefined) {
        s.peakContextTokens = Math.max(s.peakContextTokens ?? 0, u.peakContextTokens);
      }
      if (u.lastContextTokens !== undefined) s.lastContextTokens = u.lastContextTokens;
      if (u.contextWindow !== undefined) s.contextWindow = u.contextWindow;
    }
  }
  // Claude Code records no window: the store derives it from the model id (design.md §7)
  if (s.contextWindow === null && agent === 'claude-code')
    s.contextWindow = claudeContextWindow(model, s.peakContextTokens);
  return s;
}

async function statsOf(ctx: ContractContext, id: SessionId) {
  const all = await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 500 });
  return all.find((s) => s.id === id);
}

export function ingestSpecs(ctx: ContractContext, fixtures = true): void {
  it('returns null for an unknown file checkpoint', async () => {
    expect(await ctx.storage().ingest.getFileCheckpoint('/nonexistent/file.jsonl')).toBeNull();
  });

  it('lists no files in an empty store', async () => {
    expect(await ctx.storage().ingest.listFiles()).toEqual([]);
  });

  if (!fixtures) return;

  // ensureFile / checkpoints
  it('ensureFile creates a file row with zero offsets and returns the same fileId on repeat', async () => {
    const reg = {
      agent: 'claude-code' as const,
      rootPath: '/contract/root',
      path: '/contract/root/p/00000000-0000-4000-8000-000000000001.jsonl',
      role: 'main' as const,
      codec: 'none' as const,
      nativeSessionId: '00000000-0000-4000-8000-000000000001',
    };
    const a = await ctx.storage().ingest.ensureFile(reg);
    expect(a).toMatchObject({
      path: reg.path,
      rootPath: reg.rootPath,
      agent: 'claude-code',
      role: 'main',
      committedOffset: 0,
      committedLine: 0,
      resumeOffset: 0,
      resumeLine: 0,
      status: 'active',
    });
    const b = await ctx.storage().ingest.ensureFile(reg);
    expect(b.fileId).toBe(a.fileId);
    expect(await ctx.storage().ingest.listFiles()).toHaveLength(1);
  });

  it("an imported file is registered under the agent's import source and can be listed apart", async () => {
    const repo = ctx.storage().ingest;
    const rooted = await repo.ensureFile({
      agent: 'codex',
      rootPath: '/contract/sessions',
      path: '/contract/sessions/rollout-a-00000000-0000-4000-8000-00000000000a.jsonl',
      role: 'main',
      codec: 'none',
    });
    const imported = await repo.ensureFile({
      agent: 'codex',
      rootPath: importRootPath('codex'),
      path: '/anywhere/else/thread.jsonl.zst',
      role: 'main',
      codec: 'zstd',
      nativeSessionId: '00000000-0000-4000-8000-00000000000b',
      imported: true,
    });
    expect(rooted.imported).toBe(false);
    expect(imported).toMatchObject({
      imported: true,
      rootPath: 'import:codex',
      agent: 'codex',
      codec: 'zstd',
      nativeSessionId: '00000000-0000-4000-8000-00000000000b',
    });
    const paths = async (f?: Parameters<typeof repo.listFiles>[0]) =>
      (await repo.listFiles(f)).map((x) => x.path.split('/').pop());
    expect(await paths({ imported: true })).toEqual(['thread.jsonl.zst']);
    expect(await paths({ imported: false })).toHaveLength(1);
    expect(await paths()).toHaveLength(2);
    expect((await repo.getFileCheckpoint(imported.path))?.imported).toBe(true);
  });

  it('commitBatch stores the checkpoint in the same transaction as the derived rows', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    for (const [, fileId] of r.fileIds) {
      const last = r.batches.filter((b) => b.file.fileId === fileId).at(-1);
      const cp = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
      expect(cp).toMatchObject({
        committedOffset: last?.file.committedOffset,
        committedLine: last?.file.committedLine,
        resumeOffset: last?.file.resumeOffset,
        tailFp: last?.file.tailFp,
        adapterVersion: last?.file.adapterVersion,
      });
    }
  });

  it('a failed commitBatch leaves neither rows nor checkpoint behind', async () => {
    const data = loadGolden(ctx.dataDir, SUB);
    const ids = await registerFiles(ctx.storage(), data, ctx.dataDir);
    const first = remapFileIds(data.single[0] as IngestBatch, ids);
    const step = first.steps[0];
    if (!step) throw new Error('fixture has no steps');
    // A tool call on a step that exists nowhere: the store must reject the whole batch.
    const bad: IngestBatch = {
      ...first,
      toolCalls: [
        ...first.toolCalls,
        {
          sessionId: step.sessionId,
          seq: 99_999,
          turnSeq: 99_999,
          stepSeq: 99_999,
          nativeCallId: 'toolu_contract_missing_step',
          name: 'Bash',
          kind: 'shell',
          input: null,
          output: null,
          status: 'pending',
        },
      ],
    };
    await expect(ctx.storage().ingest.commitBatch(bad)).rejects.toThrow();
    expect(await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 50 })).toEqual([]);
    expect(await ctx.storage().query.getTurns(step.sessionId)).toEqual([]);
    const cp = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === first.file.fileId);
    expect(cp?.committedOffset).toBe(0);
    expect(await ctx.storage().query.changesSince(0)).toEqual([]);
  });

  // idempotency
  it('committing the same fixture batch twice yields identical rows (deterministic keys)', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const ids = sessionsOf(r.batches);
    // Stats are additive deltas by contract, so they are compared elsewhere.
    const omit = ['revision', 'stats'];
    const before = await dump(ctx.storage(), ids, omit);
    for (const b of r.batches) await ctx.storage().ingest.commitBatch(b);
    expect(await dump(ctx.storage(), ids, omit)).toEqual(before);
  });

  it('importing a fixture in several appended chunks equals importing it at once', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const ids = sessionsOf(r.batches);
    const single = await dump(ctx.storage(), ids);
    for (const id of ids) await ctx.storage().ingest.rebuildSession(id);
    const chunked = loadGolden(ctx.dataDir, SUB).chunked.map((b) => remapFileIds(b, r.fileIds));
    for (const b of chunked) await ctx.storage().ingest.commitBatch(b);
    expect(await dump(ctx.storage(), ids)).toEqual(single);
  });

  it('commitBatch accumulates session stats and increments the session revision', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    for (const id of sessionsOf(r.batches)) {
      const s = await statsOf(ctx, id);
      expect(s?.stats).toEqual(expectedStats(r.batches, id));
      expect(s?.stats.turnCount).toBe((await ctx.storage().query.getTurns(id)).length);
      const touching = r.batches.filter((b) => b.sessions.some((u) => u.id === id)).length;
      expect(s?.revision).toBe(touching);
    }
  });

  it('commitBatch returns a ChangeSet whose changes match change_log', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const fromSets = r.changeSets.flatMap((c) => c.changes);
    expect(fromSets.length).toBeGreaterThan(0);
    expect(await ctx.storage().query.changesSince(0)).toEqual(fromSets);
    const last = r.changeSets.at(-1);
    expect(last?.lastChangeSeq).toBe(fromSets.at(-1)?.seq);
    for (const cs of r.changeSets) {
      for (const s of cs.sessions) expect(s.summary.revision).toBe(s.revision);
    }
  });

  // truncate / rebuild
  it('truncateDerived removes rows at or after the offset and keeps earlier ones', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const main = r.batches[0]?.sessions[0]?.id as SessionId;
    const turns = await ctx.storage().query.getTurns(main);
    expect(turns.length).toBeGreaterThan(1);
    const cut = turns[1]?.raw;
    if (!cut) throw new Error('turn without raw ref');
    await ctx.storage().ingest.truncateDerived(cut.fileId, cut.offset);
    const after = await ctx.storage().query.getTurns(main);
    expect(after.length).toBeGreaterThan(0);
    expect(after.length).toBeLessThan(turns.length);
    for (const t of after) expect(t.raw?.offset ?? 0).toBeLessThan(cut.offset);
    expect(after[0]?.seq).toBe(turns[0]?.seq);
    const s = await statsOf(ctx, main);
    expect(s?.stats.turnCount).toBe(after.length);
  });

  it('truncateDerived followed by re-commit restores the original rows', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const ids = sessionsOf(r.batches);
    const before = await dump(ctx.storage(), ids);
    const fileId = r.batches[0]?.file.fileId as number;
    await ctx.storage().ingest.truncateDerived(fileId, 0);
    for (const b of r.batches.filter((x) => x.file.fileId === fileId)) {
      await ctx.storage().ingest.commitBatch(b);
    }
    expect(await dump(ctx.storage(), ids)).toEqual(before);
  });

  it('truncateDerived + recommit leaves session stats identical to a single-pass ingest', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB, 'chunked');
    expect(r.batches.some((b) => b.truncateFrom !== undefined)).toBe(true);
    const single = loadGolden(ctx.dataDir, SUB).single;
    for (const id of sessionsOf(r.batches)) {
      expect((await statsOf(ctx, id))?.stats).toEqual(expectedStats(single, id));
    }
  });

  it('rebuildSession drops derived data and resets the session files for re-import', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const main = r.batches[0]?.sessions[0]?.id as SessionId;
    const fileId = r.batches[0]?.file.fileId as number;
    await ctx.storage().ingest.rebuildSession(main);
    expect(await ctx.storage().query.getTurns(main)).toEqual([]);
    const s = await statsOf(ctx, main);
    // the window is derived from the (kept) model id, not stored
    if (s)
      expect(s.stats).toEqual({
        ...emptySessionStats(),
        contextWindow: claudeContextWindow(s.model, null),
      });
    const cp = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
    expect(cp).toMatchObject({ committedOffset: 0, resumeOffset: 0, committedLine: 0 });
  });

  it('rebuildSession refuses (and changes nothing) while a session file is missing', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const main = r.batches[0]?.sessions[0]?.id as SessionId;
    const fileId = r.batches[0]?.file.fileId as number;
    await ctx.storage().ingest.markFileMissing(fileId);
    const before = await dump(ctx.storage(), [main]);
    const cpBefore = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
    await expect(ctx.storage().ingest.rebuildSession(main)).rejects.toBeInstanceOf(
      SourceMissingError,
    );
    expect(await dump(ctx.storage(), [main])).toEqual(before);
    const cpAfter = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
    expect(cpAfter).toEqual(cpBefore);
  });

  it('a checkpoint-only batch does not bump the session revision or write change_log', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const last = r.batches.at(-1) as IngestBatch;
    const id = last.sessions[0]?.id as SessionId;
    const rev = (await statsOf(ctx, id))?.revision;
    const seq = r.changeSets.at(-1)?.lastChangeSeq ?? 0;
    const { statsDelta: _d, ...session } = last.sessions[0] as IngestBatch['sessions'][number];
    const cs = await ctx.storage().ingest.commitBatch({
      ...emptyBatch({ ...last.file, lastIngestAt: (last.file.lastIngestAt ?? 0) + 1 }),
      sessions: [session],
      sessionFiles: last.sessionFiles,
      sessionLinks: last.sessionLinks,
    });
    expect(cs.changes).toEqual([]);
    expect(cs.lastChangeSeq).toBe(seq);
    expect((await statsOf(ctx, id))?.revision).toBe(rev);
    expect(await ctx.storage().query.changesSince(seq)).toEqual([]);
  });

  // file identity
  it('markFileMissing sets status=missing, keeps data and marks sessions source_missing', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const main = r.batches[0]?.sessions[0]?.id as SessionId;
    const fileId = r.batches[0]?.file.fileId as number;
    const turns = await ctx.storage().query.getTurns(main);
    await ctx.storage().ingest.markFileMissing(fileId);
    const cp = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
    expect(cp?.status).toBe('missing');
    expect(cp?.missingSince).not.toBeNull();
    expect(await ctx.storage().query.getTurns(main)).toEqual(turns);
    expect((await statsOf(ctx, main))?.status).toBe('source_missing');
  });

  it('markFileSuperseded transfers the checkpoint to the new file and records superseded_by', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const fileId = r.batches[0]?.file.fileId as number;
    const old = (await ctx.storage().ingest.listFiles()).find((f) => f.fileId === fileId);
    if (!old) throw new Error('missing file');
    const moved = await ctx.storage().ingest.ensureFile({
      agent: old.agent,
      rootPath: old.rootPath,
      path: `${old.path}.zst`,
      role: old.role,
      codec: 'zstd',
      ...(old.nativeSessionId !== null ? { nativeSessionId: old.nativeSessionId } : {}),
    });
    await ctx.storage().ingest.markFileSuperseded(old.fileId, moved.fileId);
    const files = await ctx.storage().ingest.listFiles();
    const a = files.find((f) => f.fileId === old.fileId);
    const b = files.find((f) => f.fileId === moved.fileId);
    expect(a).toMatchObject({ status: 'superseded', supersededBy: moved.fileId });
    expect(b).toMatchObject({
      committedOffset: old.committedOffset,
      committedLine: old.committedLine,
      resumeOffset: old.resumeOffset,
      resumeLine: old.resumeLine,
      tailFp: old.tailFp,
      headHash: old.headHash,
    });
  });

  it('markFileSuperseded moves the raw archive to the new file with the checkpoint', async () => {
    const repo = ctx.storage().ingest;
    const reg = (name: string) => ({
      agent: 'claude-code' as const,
      rootPath: '/contract/root',
      path: `/contract/root/p/${name}`,
      role: 'main' as const,
      codec: 'none' as const,
      nativeSessionId: '00000000-0000-4000-8000-0000000000aa',
    });
    const a = await repo.ensureFile(reg('a.jsonl'));
    const b = await repo.ensureFile(reg('b.jsonl'));
    const data = new TextEncoder().encode('{"n":1}\n{"n":2}\n');
    await repo.putRawChunk({
      fileId: a.fileId,
      startOffset: 0,
      endOffset: data.length,
      startLine: 0,
      lineCount: 2,
      data,
    });
    await repo.commitBatch(
      emptyBatch({ fileId: a.fileId, committedOffset: data.length, committedLine: 2 }),
    );
    // Something left on the target from an earlier life must not survive the move.
    await repo.putRawChunk({
      fileId: b.fileId,
      startOffset: 0,
      endOffset: 4,
      startLine: 0,
      lineCount: 1,
      data: new TextEncoder().encode('old\n'),
    });
    await repo.markFileSuperseded(a.fileId, b.fileId);
    expect(await repo.readRawArchive(a.fileId)).toBeNull();
    expect(await repo.readRawArchive(b.fileId)).toEqual(data);
  });

  // raw archive
  it('putRawChunk archives raw lines that getRaw can read back after the source is gone', async () => {
    const data = loadGolden(ctx.dataDir, SUB);
    const sample = data.rawSamples[0];
    if (!sample) throw new Error('no raw samples');
    const gone = await ctx.storage().ingest.ensureFile({
      agent: 'claude-code',
      rootPath: join(tmpdir(), 'agent-observer-contract-missing'),
      path: join(tmpdir(), 'agent-observer-contract-missing', 'p', 'gone.jsonl'),
      role: 'main',
      codec: 'none',
    });
    const enc = new TextEncoder();
    const prefix = enc.encode('{"type":"padding"}\n');
    const line = enc.encode(`${sample.text}\n`);
    const bytes = new Uint8Array(prefix.length + line.length);
    bytes.set(prefix, 0);
    bytes.set(line, prefix.length);
    const base = 1000;
    await ctx.storage().ingest.putRawChunk({
      fileId: gone.fileId,
      startOffset: base,
      endOffset: base + bytes.length,
      startLine: 10,
      lineCount: 2,
      data: bytes,
    });
    const ref = {
      fileId: gone.fileId,
      line: 11,
      offset: base + prefix.length,
      len: line.length - 1,
    };
    expect(await ctx.storage().query.getRaw(ref)).toBe(sample.text);
    // Committing an empty batch for the file must not disturb the archive.
    await ctx.storage().ingest.commitBatch(emptyBatch({ fileId: gone.fileId, status: 'missing' }));
    expect(await ctx.storage().query.getRaw(ref)).toBe(sample.text);
  });

  it('putRawChunk skips bytes already archived and keeps getRaw exact', async () => {
    const dir = join(tmpdir(), 'agent-observer-contract-raw');
    const f = await ctx.storage().ingest.ensureFile({
      agent: 'claude-code',
      rootPath: dir,
      path: join(dir, 'p', 'raw.jsonl'),
      role: 'main',
      codec: 'none',
    });
    const enc = new TextEncoder();
    const lines = ['{"a":1}', '{"b":2}', '{"c":3}'];
    const all = enc.encode(lines.map((l) => `${l}\n`).join(''));
    const at = (i: number) => lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0);
    const chunk = (from: number, to: number) => ({
      fileId: f.fileId,
      startOffset: at(from),
      endOffset: at(to),
      startLine: from,
      lineCount: to - from,
      data: all.slice(at(from), at(to)),
    });
    await ctx.storage().ingest.putRawChunk(chunk(0, 2));
    await ctx.storage().ingest.putRawChunk(chunk(0, 1)); // re-import after a rebuild
    await ctx.storage().ingest.putRawChunk(chunk(1, 3)); // overlaps the archived end
    for (let i = 0; i < 3; i++) {
      const ref = { fileId: f.fileId, line: i, offset: at(i), len: (lines[i] ?? '').length };
      expect(await ctx.storage().query.getRaw(ref)).toBe(lines[i]);
    }
  });

  it('rebuildSession keeps the raw archive unless the file was rewritten', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, SUB);
    const main = r.batches[0]?.sessions[0]?.id as SessionId;
    const fileId = r.batches[0]?.file.fileId as number;
    const enc = new TextEncoder();
    const text = '{"type":"archived"}';
    // An offset far past the fixture's end, so getRaw cannot read it from the source file.
    const base = 50_000_000;
    await ctx.storage().ingest.putRawChunk({
      fileId,
      startOffset: base,
      endOffset: base + text.length + 1,
      startLine: 1_000_000,
      lineCount: 1,
      data: enc.encode(`${text}\n`),
    });
    const ref = { fileId, line: 1_000_000, offset: base, len: text.length };
    await ctx.storage().ingest.rebuildSession(main);
    expect(await ctx.storage().query.getRaw(ref)).toBe(text);
    await ctx.storage().ingest.rebuildSession(main, { discardRawOf: fileId });
    expect(await ctx.storage().query.getRaw(ref)).toBeNull();
  });

  // retention (M4)
  const replayTwo = async () => {
    const a = await replay(ctx.storage(), ctx.dataDir, SUB);
    const b = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const all = await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 500 });
    const latest = Math.max(...all.map((x) => x.lastEventAt ?? 0));
    return { a, b, all, latest };
  };
  const DAY = 86_400_000;
  const NEVER = 2 ** 31;

  it('prune drops blobs and search docs of old sessions, keeps structure, sets status=pruned', async () => {
    const { a, b, all, latest } = await replayTwo();
    const s = ctx.storage();
    const ids = all.map((x) => x.id).sort();
    const blockBlobs = [...a.batches, ...b.batches]
      .flatMap((x) => x.contentBlocks)
      .flatMap((c) => (c.content.blob ? [c.content.blob.hash] : []));
    expect(blockBlobs.length).toBeGreaterThan(0);
    const before = (await dump(s, ids, ['revision', 'status', 'search'])) as Record<
      string,
      unknown
    >;
    const needle = (await s.query.searchSessions('Bash', {}, { limit: 5 })).length;
    expect(needle).toBeGreaterThan(0);
    const policy = { pruneAfterDays: 180, maxDbBytes: Number.MAX_SAFE_INTEGER };

    // Nothing is old enough yet; a per-agent override is honoured.
    expect((await s.ingest.prune({ ...policy, now: latest + DAY })).prunedSessions).toEqual([]);
    const later = latest + 181 * DAY;
    expect(
      (
        await s.ingest.prune({
          ...policy,
          agents: { 'claude-code': { pruneAfterDays: 365 } },
          now: later,
          dryRun: true,
        })
      ).prunedSessions,
    ).toEqual([]);

    // A dry run reports and changes nothing.
    const dry = await s.ingest.prune({ ...policy, now: later, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect([...dry.prunedSessions].sort()).toEqual(ids);
    expect(dry.trees).toHaveLength(2);
    for (const t of dry.trees) expect(t.reason).toBe('age');
    expect(dry.trees.reduce((n, t) => n + t.sessions, 0)).toBe(ids.length);
    expect(dry.blobsRemoved).toBeGreaterThan(0);
    expect(dry.searchDocsRemoved).toBeGreaterThan(0);
    expect(dry.bytesAfter).toBeLessThan(dry.bytesBefore);
    expect(await dump(s, ids, ['revision', 'status', 'search'])).toEqual(before);
    expect((await s.query.searchSessions('Bash', {}, { limit: 5 })).length).toBe(needle);

    const r = await s.ingest.prune({ ...policy, now: later });
    expect(r.dryRun).toBe(false);
    expect([...r.prunedSessions].sort()).toEqual(ids);
    expect(r.blobsRemoved).toBeGreaterThan(0);
    const after = await s.query.listSessions({ rootsOnly: false }, { limit: 500 });
    for (const x of after) expect(x.status).toBe('pruned');
    // Structure and stats stay; only blob references go.
    const d = (await dump(s, ids, ['revision', 'status', 'search'])) as {
      sessions: { stats: unknown }[];
      turns: unknown;
      curves: unknown;
      details: { blocks: { content: { blob?: unknown } }[] }[];
    };
    const was = before as typeof d;
    expect(d.sessions.map((x) => x.stats)).toEqual(was.sessions.map((x) => x.stats));
    expect(d.turns).toEqual(was.turns);
    expect(d.curves).toEqual(was.curves);
    expect(d.details.length).toBe(was.details.length);
    for (const t of d.details) for (const blk of t.blocks) expect(blk.content.blob).toBeUndefined();
    for (const h of blockBlobs.slice(0, 20)) {
      await expect(s.blobs.get(h)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await s.query.searchSessions('Bash', {}, { limit: 5 })).toEqual([]);
    // Pruning is recorded in the change log; a second run finds nothing to do.
    const log = await s.query.changesSince(0);
    if (log === 'resync') throw new Error('unexpected resync');
    expect(
      log.filter(
        (c) =>
          c.kind === 'session_upsert' && (c.payload as { status?: string }).status === 'pruned',
      ).length,
    ).toBe(ids.length);
    const again = await s.ingest.prune({ ...policy, now: later });
    expect(again.prunedSessions).toEqual([]);
    expect(again.trees).toEqual([]);
  });

  it('pruned sessions stay pruned through liveness updates (rescan / restart) and are not re-pruned', async () => {
    const { all, latest } = await replayTwo();
    const s = ctx.storage();
    const ids = all.map((x) => x.id);
    const policy = { pruneAfterDays: 180, maxDbBytes: Number.MAX_SAFE_INTEGER };
    const later = latest + 181 * DAY;
    // A short term (no trigram) is matched by scanning stored text: pruned sessions are skipped.
    expect((await s.query.searchSessions('as', {}, { limit: 5 })).length).toBeGreaterThan(0);
    expect((await s.ingest.prune({ ...policy, now: later })).prunedSessions).toHaveLength(
      ids.length,
    );
    expect(await s.query.searchSessions('as', {}, { limit: 5 })).toEqual([]);
    const head = await s.query.lastChangeSeq();
    // What the first scan after a restart does: every unchanged session is set to ended / idle.
    for (const status of ['ended', 'idle', 'live'] as const) {
      const cs = await s.ingest.setSessionStatus(ids, status);
      expect(cs.changes).toEqual([]);
      expect(cs.sessions).toEqual([]);
    }
    expect(await s.query.lastChangeSeq()).toBe(head);
    const left = await s.query.listSessions({ rootsOnly: false }, { limit: 500 });
    for (const x of left) expect(x.status).toBe('pruned');
    const again = await s.ingest.prune({ ...policy, now: later });
    expect(again.prunedSessions).toEqual([]);
    expect(await s.query.lastChangeSeq()).toBe(head);
  });

  it('prune respects maxDbBytes by pruning the oldest sessions first', async () => {
    const { all, latest } = await replayTwo();
    const s = ctx.storage();
    const now = latest + 2 * DAY;
    const roots = all
      .filter((x) => x.depth === 0)
      .sort((x, y) => (x.lastEventAt ?? 0) - (y.lastEventAt ?? 0));
    expect(roots).toHaveLength(2);
    const dry = await s.ingest.prune({ pruneAfterDays: NEVER, maxDbBytes: 1, now, dryRun: true });
    expect(dry.trees.map((t) => t.rootSessionId)).toEqual(roots.map((x) => x.id));
    for (const t of dry.trees) expect(t.reason).toBe('size');
    // Only as much as needed, oldest first.
    const oldest = dry.trees[0];
    if (!oldest) throw new Error('no tree');
    const one = await s.ingest.prune({
      pruneAfterDays: NEVER,
      maxDbBytes: dry.bytesBefore - Math.max(1, Math.floor(oldest.bytes / 2)),
      now,
      dryRun: true,
    });
    expect(one.trees.map((t) => t.rootSessionId)).toEqual([oldest.rootSessionId]);
    // Under the limit: nothing.
    expect(
      (await s.ingest.prune({ pruneAfterDays: NEVER, maxDbBytes: dry.bytesBefore, now })).trees,
    ).toEqual([]);
    // Recent trees are never pruned for size.
    expect(
      (await s.ingest.prune({ pruneAfterDays: NEVER, maxDbBytes: 1, now: latest, dryRun: true }))
        .trees,
    ).toEqual(dry.trees.filter((t) => (t.lastEventAt ?? 0) < latest - DAY));
    const real = await s.ingest.prune({ pruneAfterDays: NEVER, maxDbBytes: 1, now });
    expect(real.trees.map((t) => t.rootSessionId)).toEqual(roots.map((x) => x.id));
    expect(real.bytesAfter).toBeLessThan(real.bytesBefore);
    const left = await s.query.listSessions({ rootsOnly: false }, { limit: 500 });
    for (const x of left) expect(x.status).toBe('pruned');
  });
}
