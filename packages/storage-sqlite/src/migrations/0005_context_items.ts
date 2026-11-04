/**
 * M2 context-window model: `context_items` records the record that created each item (so
 * `truncateDerived` removes items created in a truncated tail, e.g. `kept` items of a re-parsed
 * compaction) and gets an index for "items dropped by compaction K".
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const contextItems: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    for (const c of ['raw_file_id', 'raw_line', 'raw_offset', 'raw_len']) {
      await sql`ALTER TABLE context_items ADD COLUMN ${sql.raw(c)} INTEGER`.execute(db);
    }
    await sql`CREATE INDEX ctx_dropped ON context_items(dropped_by_compaction_id)
              WHERE dropped_by_compaction_id IS NOT NULL`.execute(db);
    await sql`CREATE INDEX ctx_raw ON context_items(raw_file_id, raw_offset)`.execute(db);
  },
};
