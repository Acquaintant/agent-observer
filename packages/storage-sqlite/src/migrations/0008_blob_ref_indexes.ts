/**
 * M4: partial indexes on every blob reference column that had none. Deleting unreferenced blobs
 * (retention, design.md §5.6) checks each foreign key per deleted blob; without these indexes
 * that is a full scan of tool_calls / hook_runs / request_headers for every blob.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const COLUMNS: readonly [string, string][] = [
  ['tool_calls', 'input_blob_id'],
  ['tool_calls', 'output_blob_id'],
  ['tool_calls', 'extra_blob_id'],
  ['hook_runs', 'stdout_blob_id'],
  ['hook_runs', 'stderr_blob_id'],
  ['request_headers', 'system_blob_id'],
  ['request_headers', 'tools_blob_id'],
];

export const blobRefIndexes: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    for (const [t, c] of COLUMNS) {
      await sql`CREATE INDEX IF NOT EXISTS ${sql.id(`${t}_${c}`)} ON ${sql.table(t)}(${sql.ref(c)})
        WHERE ${sql.ref(c)} IS NOT NULL`.execute(db);
    }
  },
};
