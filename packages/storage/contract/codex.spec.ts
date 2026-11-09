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
}
