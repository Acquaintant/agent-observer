/**
 * M4 (review round 1): a smaller, cheaper search index (design.md §5.3).
 * - `search_docs` is recreated with `detail = none`: trigram postings without positions take
 *   about a quarter of the space. Queries become an AND of trigrams and every hit is checked on
 *   its body (search.ts), so results are unchanged.
 * - `search_doc_sigs` keeps a hash of each doc's body, so re-upserting a row whose doc did not
 *   change (a re-parse from `resume_offset`) writes nothing to the index.
 * - `deletemerge = 0`: deletes do not trigger segment rewrites (prune optimizes once instead).
 * The rows indexed so far are indexed again by the background backfill (migration 0007's key).
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const searchCompact: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`DROP TABLE IF EXISTS search_docs`.execute(db);
    await sql`CREATE VIRTUAL TABLE search_docs USING fts5(
      body, content = '', contentless_delete = 1, tokenize = 'trigram', detail = none
    )`.execute(db);
    // Deletes leave tombstones; with the default (10 %) every pruning transaction rewrote large
    // segments (minutes on a real database). Segments are merged by inserts as usual, and prune
    // runs one 'optimize' at the end instead.
    await sql`INSERT INTO search_docs(search_docs, rank) VALUES ('deletemerge', 0)`.execute(db);
    await sql`CREATE TABLE IF NOT EXISTS search_doc_sigs(
      rowid INTEGER PRIMARY KEY,
      sig   INTEGER NOT NULL
    ) STRICT`.execute(db);
    await sql`DELETE FROM search_doc_sigs`.execute(db);
    await sql`DELETE FROM app_state WHERE key = 'search_backfill'`.execute(db);
    await sql`INSERT INTO app_state(key, value)
      SELECT 'search_backfill', json_object(
        'block', 0, 'blockMax', (SELECT coalesce(max(id), 0) FROM content_blocks),
        'tool', 0, 'toolMax', (SELECT coalesce(max(id), 0) FROM tool_calls))
      WHERE EXISTS (SELECT 1 FROM content_blocks) OR EXISTS (SELECT 1 FROM tool_calls)`.execute(db);
  },
};
