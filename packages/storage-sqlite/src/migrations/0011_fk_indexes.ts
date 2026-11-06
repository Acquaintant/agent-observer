/**
 * M5: partial indexes on the remaining foreign-key columns that had none. Deleting a parent row
 * checks every child table that references it; without an index that is a full scan per deleted
 * row. A full `rebuild` deletes every content block (checked against tool_calls.output_block_id,
 * compactions.summary_block_id and context_items.block_id — 138 k rows on a real copy), which
 * made it take over 15 minutes (design.md §5.4.6).
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const COLUMNS: readonly [string, string][] = [
  ['tool_calls', 'output_block_id'],
  ['compactions', 'summary_block_id'],
  ['context_items', 'block_id'],
  ['session_files', 'file_id'],
  ['files', 'superseded_by'],
  ['files', 'source_id'],
];

export const fkIndexes: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    for (const [t, c] of COLUMNS) {
      await sql`CREATE INDEX IF NOT EXISTS ${sql.id(`${t}_${c}`)} ON ${sql.table(t)}(${sql.ref(c)})
        WHERE ${sql.ref(c)} IS NOT NULL`.execute(db);
    }
  },
};
