import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { emptyBatch } from '../src/batch';
import type { ContractContext } from './context';
import { dump, replay, sessionsOf } from './golden-data';

export function lifecycleSpecs(ctx: ContractContext, fixtures = true): void {
  it('migrate() is idempotent', async () => {
    await ctx.storage().migrate();
    await ctx.storage().migrate();
  });

  it('exposes all three repositories', () => {
    const s = ctx.storage();
    expect(s.ingest).toBeDefined();
    expect(s.query).toBeDefined();
    expect(s.blobs).toBeDefined();
  });

  // Refusing a store created by another application, or one whose schema is newer than
  // supported (without modifying it), needs a hand-crafted database file, which is specific to
  // each implementation: SQLite covers both in packages/storage-sqlite/test/sqlite.test.ts
  // ("refuses a database created by another application without modifying it", "refuses a
  // database whose schema is newer than supported, without modifying it", and the same for a
  // newer derived schema version).

  if (!fixtures) return;

  it('keeps the archive layer when the derived layer is dropped and rebuilt', async () => {
    const s = ctx.storage();
    const r = await replay(s, ctx.dataDir, 'claude-code-subagent');
    const ids = sessionsOf(r.batches);
    const before = await dump(s, ids);
    // a Claude file whose source is gone: only its raw archive can bring it back
    const root = join(tmpdir(), 'agent-observer-contract-reset');
    const gone = await s.ingest.ensureFile({
      agent: 'claude-code',
      rootPath: root,
      path: join(root, 'p', '00000000-0000-4000-8000-00000000abcd.jsonl'),
      role: 'main',
      codec: 'none',
    });
    const bytes = new TextEncoder().encode('{"type":"padding"}\n{"type":"padding"}\n');
    await s.ingest.putRawChunk({
      fileId: gone.fileId,
      startOffset: 0,
      endOffset: bytes.length,
      startLine: 0,
      lineCount: 2,
      data: bytes,
    });
    await s.ingest.commitBatch(
      emptyBatch({
        fileId: gone.fileId,
        status: 'missing',
        committedOffset: bytes.length,
        committedLine: 2,
        resumeOffset: bytes.length,
        resumeLine: 2,
        adapterVersion: 1,
      }),
    );
    const files = await s.ingest.listFiles();
    const raw = new Map<number, Uint8Array | null>();
    for (const f of files) raw.set(f.fileId, await s.ingest.readRawArchive(f.fileId));
    const blobs = r.batches.flatMap((b) => b.blobs ?? []).map((b) => b.hash);
    expect(raw.get(gone.fileId)).toEqual(bytes);
    const needle = 'Read';
    expect((await s.query.searchSessions(needle, {}, { limit: 10 })).length).toBeGreaterThan(0);

    await s.ingest.resetDerived();

    // derived layer gone
    expect(await s.query.listSessions({ rootsOnly: false }, { limit: 500 })).toEqual([]);
    expect(await s.query.searchSessions(needle, {}, { limit: 10 })).toHaveLength(0);
    // archive layer kept: file identities, raw archive, blobs; checkpoints reset for re-import
    const after = await s.ingest.listFiles();
    expect(after.map((f) => [f.fileId, f.path, f.agent, f.role])).toEqual(
      files.map((f) => [f.fileId, f.path, f.agent, f.role]),
    );
    expect(after.find((f) => f.fileId === gone.fileId)?.status).toBe('missing');
    for (const f of after) {
      expect(f).toMatchObject({ committedOffset: 0, resumeOffset: 0, adapterVersion: 0 });
      expect(await s.ingest.readRawArchive(f.fileId)).toEqual(raw.get(f.fileId) ?? null);
    }
    for (const h of blobs) await expect(s.blobs.get(h)).resolves.toBeInstanceOf(Uint8Array);

    // re-importing yields the same derived layer
    for (const b of r.batches.filter((x) => x.file.fileId !== gone.fileId))
      await s.ingest.commitBatch(b);
    expect(await dump(s, ids)).toEqual(before);
  });
}
