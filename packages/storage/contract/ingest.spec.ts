import { expect, it } from 'vitest';
import type { ContractContext } from './context';

export function ingestSpecs(ctx: ContractContext): void {
  it('returns null for an unknown file checkpoint', async () => {
    expect(await ctx.storage().ingest.getFileCheckpoint('/nonexistent/file.jsonl')).toBeNull();
  });

  it('lists no files in an empty store', async () => {
    expect(await ctx.storage().ingest.listFiles()).toEqual([]);
  });

  // ensureFile / checkpoints
  it.todo('ensureFile creates a file row with zero offsets and returns the same fileId on repeat');
  it.todo('commitBatch stores the checkpoint in the same transaction as the derived rows');
  it.todo('a failed commitBatch leaves neither rows nor checkpoint behind');

  // idempotency
  it.todo('committing the same fixture batch twice yields identical rows (deterministic keys)');
  it.todo('importing a fixture in several appended chunks equals importing it at once');
  it.todo('commitBatch accumulates session stats and increments the session revision');
  it.todo('commitBatch returns a ChangeSet whose changes match change_log');

  // truncate / rebuild
  it.todo('truncateDerived removes rows at or after the offset and keeps earlier ones');
  it.todo('truncateDerived followed by re-commit restores the original rows');
  it.todo('truncateDerived + recommit leaves session stats identical to a single-pass ingest');
  it.todo('rebuildSession drops derived data and resets the session files for re-import');

  // file identity
  it.todo('markFileMissing sets status=missing, keeps data and marks sessions source_missing');
  it.todo('markFileSuperseded transfers the checkpoint to the new file and records superseded_by');

  // raw archive
  it.todo('putRawChunk archives raw lines that getRaw can read back after the source is gone');

  // retention
  it.todo('prune drops blobs and search docs of old sessions, keeps structure, sets status=pruned');
  it.todo('prune respects maxDbBytes by pruning the oldest sessions first');
}
