/**
 * M4 (verification round 2): `search_bodies` replaces `search_doc_sigs` — a row per doc with its
 * signature, plus the doc body when it is not derivable from the row's inline columns (blob
 * prefixes, cut inputs), so every search path reads the text the index was built from
 * (design.md §5.3). The index is rebuilt by the background backfill.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const searchBodies: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`DROP TABLE IF EXISTS search_doc_sigs`.execute(db);
    await sql`DROP TABLE IF EXISTS search_docs`.execute(db);
    await sql`CREATE VIRTUAL TABLE search_docs USING fts5(
      body, content = '', contentless_delete = 1, tokenize = 'trigram', detail = none
    )`.execute(db);
    await sql`INSERT INTO search_docs(search_docs, rank) VALUES ('deletemerge', 0)`.execute(db);
    await sql`CREATE TABLE IF NOT EXISTS search_bodies(
      rowid INTEGER PRIMARY KEY,
      sig   INTEGER NOT NULL,
      body  TEXT
    ) STRICT`.execute(db);
    await sql`DELETE FROM search_bodies`.execute(db);
    await sql`DELETE FROM app_state WHERE key = 'search_backfill'`.execute(db);
    await sql`INSERT INTO app_state(key, value)
      SELECT 'search_backfill', json_object(
        'block', 0, 'blockMax', (SELECT coalesce(max(id), 0) FROM content_blocks),
        'tool', 0, 'toolMax', (SELECT coalesce(max(id), 0) FROM tool_calls))
      WHERE EXISTS (SELECT 1 FROM content_blocks) OR EXISTS (SELECT 1 FROM tool_calls)`.execute(db);
  },
};
