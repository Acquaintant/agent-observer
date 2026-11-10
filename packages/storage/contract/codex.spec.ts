/**
 * Codex-specific contract (M3, design.md §4.2 / §5.4): sub-threads are separate sessions whose
 * root comes from the parent chain, compactions carry the compaction call's usage and the
 * replacement history, tool calls keep their execution detail, and a `.jsonl` superseded by its
 * `.jsonl.zst` keeps every derived row readable.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { compactionId, type SessionId, turnId } from '@agent-observer/model';
import { expect, it } from 'vitest';
import { emptyBatch } from '../src/batch';
import { remapFileIds } from '../src/golden';
import type { ContractContext } from './context';
import {
  dump,
  loadGolden,
  recordStat,
  registerFiles,
  replay,
  repoRoot,
  sessionsOf,
} from './golden-data';

const CODEX = 'codex-subagent-compaction' as const;
const PARENT = 'codex:01a15767-13f8-7172-b2bb-faba581deb17' as SessionId;
const CHILD = 'codex:01a157ee-e427-78f2-bcd2-496f9f45080c' as SessionId;

export function codexSpecs(ctx: ContractContext): void {
  it('a Codex sub-thread hangs under its parent: tree, depth, roots-only list and agent filter', async () => {
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    const q = ctx.storage().query;
    const roots = await q.listSessions({}, { limit: 50 });
    expect(roots.map((s) => s.id)).toEqual([PARENT]);
    expect((await q.listSessions({ agent: 'codex', rootsOnly: false }, { limit: 50 })).length).toBe(
      2,
    );
    expect(await q.listSessions({ agent: 'claude-code' }, { limit: 50 })).toEqual([]);
    const tree = await q.getSessionTree(PARENT);
    expect(tree.map((n) => n.session.id)).toEqual([PARENT, CHILD]);
    const child = tree[1];
    expect(child?.session).toMatchObject({ rootSessionId: PARENT, depth: 1, agent: 'codex' });
    expect(child?.link).toMatchObject({ parentSessionId: PARENT, kind: 'spawn' });
    expect(child?.link?.viaToolCallId).toBeTruthy();
    // The parent's spawn_agent call points at the child.
    let linked = false;
    for (const t of await q.getTurns(PARENT)) {
      const d = await q.getTurnDetail(turnId(PARENT, t.seq));
      for (const c of d.toolCalls)
        if (c.subagentSessionId === CHILD) linked = c.kind === 'subagent';
    }
    expect(linked).toBe(true);
  });

  it('the child keeps its root when it is committed before its parent', async () => {
    const data = loadGolden(ctx.dataDir, CODEX);
    const ids = await registerFiles(ctx.storage(), data, ctx.dataDir);
    const batches = data.single.map((b) => remapFileIds(b, ids));
    const childFirst = [
      ...batches.filter((b) => b.sessions.some((s) => s.id === CHILD)),
      ...batches.filter((b) => !b.sessions.some((s) => s.id === CHILD)),
    ];
    for (const b of childFirst) await ctx.storage().ingest.commitBatch(b);
    const tree = await ctx.storage().query.getSessionTree(PARENT);
    expect(tree.map((n) => [n.session.id, n.session.depth])).toEqual([
      [PARENT, 0],
      [CHILD, 1],
    ]);
  });

  it('a Codex compaction carries the call usage, an encrypted summary and the replacement history', async () => {
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    const q = ctx.storage().query;
    const curve = await q.getContextCurve(PARENT);
    expect(curve.compactions.length).toBe(1);
    const c = await q.getCompaction(compactionId(PARENT, 0));
    expect(c.compaction.callUsage?.input).toBeGreaterThan(0);
    expect(c.compaction.missing).toContain('summary');
    expect(c.compaction.missing).not.toContain('callUsage');
    expect(c.compaction.preTokens).toBeGreaterThan(0);
    // The new epoch holds the summary plus the replacement history.
    expect(c.after.items.length).toBeGreaterThan(1);
    expect(c.after.items[0]?.kind).toBe('summary');
    // The inherited history of the child is context, not a compaction of its own.
    expect((await q.getContextCurve(CHILD)).compactions).toEqual([]);
    expect((await q.getContextAt(CHILD, 0)).items.length).toBeGreaterThan(1);
  });

  it('Codex tool calls keep their execution detail (commands, exit codes, file changes)', async () => {
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    const q = ctx.storage().query;
    let withExtra = 0;
    for (const t of await q.getTurns(CHILD)) {
      const d = await q.getTurnDetail(turnId(CHILD, t.seq));
      for (const c of d.toolCalls) {
        if (!c.extra) continue;
        withExtra++;
        expect(c.extra.byteLen).toBeGreaterThan(0);
        expect(c.extra.text?.length).toBeGreaterThan(0);
      }
    }
    expect(withExtra).toBeGreaterThan(0);
  });

  it('importing the Codex fixture in appended chunks equals importing it at once', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, CODEX);
    const ids = sessionsOf(r.batches);
    const single = await dump(ctx.storage(), ids);
    for (const id of ids) await ctx.storage().ingest.rebuildSession(id);
    const chunked = loadGolden(ctx.dataDir, CODEX).chunked.map((b) => remapFileIds(b, r.fileIds));
    for (const b of chunked) await ctx.storage().ingest.commitBatch(b);
    expect(await dump(ctx.storage(), ids)).toEqual(single);
  });

  it('getRaw reads Codex lines from the plain file and, after markFileSuperseded, from the .zst', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, CODEX);
    const q = ctx.storage().query;
    const turns = await q.getTurns(PARENT);
    const d = await q.getTurnDetail(turnId(PARENT, turns.at(-1)?.seq ?? 0));
    const ref = d.steps[0]?.raw;
    if (!ref) throw new Error('no step raw ref');
    const text = await q.getRaw(ref);
    expect(text).toBeTruthy();
    // Compress the source into a new file, as Codex does when a rollout ends.
    const file = r.data.files.find((f) => f.path.includes('01a15767'));
    if (!file) throw new Error('no parent file');
    const dir = mkdtempSync(join(tmpdir(), 'ao-contract-zst-'));
    try {
      const zst = join(dir, 'rollout-parent.jsonl.zst');
      writeFileSync(zst, zstdCompressSync(readFileSync(resolve(repoRoot(ctx.dataDir), file.path))));
      const moved = await ctx.storage().ingest.ensureFile({
        agent: 'codex',
        rootPath: dir,
        path: zst,
        role: 'main',
        codec: 'zstd',
        nativeSessionId: '01a15767-13f8-7172-b2bb-faba581deb17',
      });
      await ctx.storage().ingest.markFileSuperseded(ref.fileId, moved.fileId);
      // The scan that supersedes reads the new copy next and records its stat.
      await recordStat(ctx.storage(), moved.fileId, zst);
      const after = await q.getTurnDetail(turnId(PARENT, turns.at(-1)?.seq ?? 0));
      const ref2 = after.steps[0]?.raw;
      expect(ref2).toMatchObject({ fileId: moved.fileId, offset: ref.offset, len: ref.len });
      expect(ref2 && (await q.getRaw(ref2))).toBe(text);
      const files = await ctx.storage().ingest.listFiles({ agent: 'codex' });
      expect(files.find((f) => f.fileId === ref.fileId)?.status).toBe('superseded');
      // The old file left the session: a rebuild resets only the surviving copy.
      await ctx.storage().ingest.rebuildSession(PARENT);
      const again = await ctx.storage().ingest.listFiles({ agent: 'codex' });
      expect(again.find((f) => f.fileId === ref.fileId)?.status).toBe('superseded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopenUnfinalized: once per store, the files that stopped inside a turn lose their recorded mtime', async () => {
    const repo = ctx.storage().ingest;
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const before = await repo.listFiles();
    const codex = (await repo.listFiles({ agent: 'codex' })).map((f) => f.fileId);
    expect(codex).toHaveLength(2);
    const [inTurn, atBoundary] = codex as [number, number];
    // Both Codex files and one Claude file have their stat recorded; one of each stopped
    // inside a turn (its resume point is before its committed end).
    const stat = { size: 100, mtimeMs: 5000, ctimeMs: 5000, committedOffset: 100 };
    const claude = before.find((f) => !codex.includes(f.fileId));
    if (!claude) throw new Error('no claude file');
    await repo.commitBatch({ ...emptyBatch({ fileId: inTurn, ...stat, resumeOffset: 40 }) });
    await repo.commitBatch({ ...emptyBatch({ fileId: atBoundary, ...stat, resumeOffset: 100 }) });
    await repo.commitBatch({ ...emptyBatch({ fileId: claude.fileId, ...stat, resumeOffset: 40 }) });
    const mtimes = async () =>
      Object.fromEntries((await repo.listFiles()).map((f) => [f.fileId, f.mtimeMs]));
    expect(await repo.reopenUnfinalized(['codex'])).toBe(1);
    expect(await mtimes()).toMatchObject({
      [inTurn]: null,
      [atBoundary]: 5000,
      [claude.fileId]: 5000,
    });
    // Nothing else of the checkpoint moved, and no session did.
    const after = (await repo.listFiles()).find((f) => f.fileId === inTurn);
    expect(after?.ctimeMs).toBe(5000);
    expect(after).toMatchObject({
      size: 100,
      committedOffset: 100,
      resumeOffset: 40,
      status: 'active',
    });
    // Once per store: a file that stops inside a turn later is not reopened again.
    await repo.commitBatch({ ...emptyBatch({ fileId: atBoundary, ...stat, resumeOffset: 10 }) });
    expect(await repo.reopenUnfinalized(['codex'])).toBe(0);
    expect(await repo.reopenUnfinalized(['codex', 'claude-code'])).toBe(0);
    expect((await mtimes())[atBoundary]).toBe(5000);
  });

  it('reopenUnfinalized leaves the files of pruned sessions alone', async () => {
    const repo = ctx.storage().ingest;
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const codex = (await repo.listFiles({ agent: 'codex' })).map((f) => f.fileId);
    const claude = (await repo.listFiles({ agent: 'claude-code' })).map((f) => f.fileId);
    const stat = {
      size: 100,
      mtimeMs: 5000,
      ctimeMs: 5000,
      committedOffset: 100,
      resumeOffset: 40,
    };
    for (const fileId of [...codex, ...claude]) {
      await repo.commitBatch({ ...emptyBatch({ fileId, ...stat }) });
    }
    // The Codex tree is pruned; the Claude one is not.
    const pruned = await repo.prune({
      pruneAfterDays: 1,
      maxDbBytes: 2 ** 40,
      now: Date.UTC(2100, 0, 1),
      agents: { 'claude-code': { pruneAfterDays: 1_000_000 } },
    });
    expect([...pruned.prunedSessions].sort()).toEqual([PARENT, CHILD].sort());
    expect(await repo.reopenUnfinalized(['codex', 'claude-code'])).toBe(claude.length);
    const files = await repo.listFiles();
    for (const f of files) {
      expect(f.mtimeMs, f.path).toBe(codex.includes(f.fileId) ? 5000 : null);
    }
    expect((await repo.sessionRowCounts(PARENT))?.status).toBe('pruned');
  });

  it('sessionRowCounts: the status and the rows of a session', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    expect(await repo.sessionRowCounts(PARENT)).toBeNull();
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    const turns = await q.getTurns(PARENT);
    let steps = 0;
    let tools = 0;
    for (const t of turns) {
      const d = await q.getTurnDetail(turnId(PARENT, t.seq));
      steps += d.steps.length;
      tools += d.toolCalls.length;
    }
    const got = await repo.sessionRowCounts(PARENT);
    expect(got).toMatchObject({
      turns: turns.length,
      steps,
      toolCalls: tools,
      compactions: (await q.getContextCurve(PARENT)).compactions.length,
    });
    expect(got?.contentBlocks).toBeGreaterThan(steps);
    expect(['live', 'ended', 'idle']).toContain(got?.status);
  });

  it('reopenUnfinalized on a new store marks nothing and is done', async () => {
    const repo = ctx.storage().ingest;
    expect(await repo.reopenUnfinalized(['codex'])).toBe(0);
    await replay(ctx.storage(), ctx.dataDir, CODEX);
    const f = (await repo.listFiles({ agent: 'codex' }))[0];
    if (!f) throw new Error('no file');
    await repo.commitBatch({
      ...emptyBatch({ fileId: f.fileId, size: 9, mtimeMs: 7, committedOffset: 9, resumeOffset: 1 }),
    });
    expect(await repo.reopenUnfinalized(['codex'])).toBe(0);
    expect((await repo.getFileCheckpoint(f.path))?.mtimeMs).toBe(7);
  });
}
