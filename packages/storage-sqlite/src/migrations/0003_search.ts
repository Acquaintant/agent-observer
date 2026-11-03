/**
 * Full-text search (docs/schema.sql): contentless FTS5 with the trigram tokenizer (CJK and code
 * fragments). rowid = content_blocks.id, or tool_calls.id + 2^40. Created in M1; populated by
 * ingest from M4 (design.md §8).
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const search: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`CREATE VIRTUAL TABLE search_docs USING fts5(
      body, session_id UNINDEXED, kind UNINDEXED, ref_id UNINDEXED, at UNINDEXED,
      content = '', contentless_delete = 1, tokenize = 'trigram'
    )`.execute(db);
  },
};
