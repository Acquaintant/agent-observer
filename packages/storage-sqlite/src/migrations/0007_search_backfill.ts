/**
 * M4: `search_docs` is written with every batch from now on (design.md §5.3). Rows committed
 * before this migration have no docs: it records the highest content block / tool call ids at
 * that moment, and the ingest worker indexes rows up to them in small transactions in the
 * background (`IngestRepository.backfillSearchIndex`), so startup is not blocked. A new database
 * records 0 / 0 and has nothing to backfill.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const searchBackfill: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`INSERT INTO app_state(key, value)
      SELECT 'search_backfill', json_object(
        'block', 0, 'blockMax', (SELECT coalesce(max(id), 0) FROM content_blocks),
        'tool', 0, 'toolMax', (SELECT coalesce(max(id), 0) FROM tool_calls))
      WHERE EXISTS (SELECT 1 FROM content_blocks) OR EXISTS (SELECT 1 FROM tool_calls)
      ON CONFLICT(key) DO NOTHING`.execute(db);
  },
};
