/**
 * Raw API bodies of Claude Code (design.md §4.4, §5.3). Archive-layer tables: a derived reset
 * keeps them and only clears the links to steps / compactions.
 *
 * A request is not stored whole (each one repeats the system prompt, every tool definition and
 * the conversation so far): its system blocks, tools and messages are separate blobs
 * (`raw_body_parts`, content-addressed like every blob), so requests share what they repeat.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const rawBodies: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`CREATE TABLE raw_body_dirs(
      id               INTEGER PRIMARY KEY,
      path             TEXT    NOT NULL UNIQUE,
      dev              INTEGER,
      ino              INTEGER,
      size             INTEGER NOT NULL DEFAULT 0,
      mtime_ms         INTEGER,
      head_hash        BLOB,
      committed_offset INTEGER NOT NULL DEFAULT 0,
      committed_line   INTEGER NOT NULL DEFAULT 0,
      bad_lines        INTEGER NOT NULL DEFAULT 0,
      given_up_mtime INTEGER,
      sweep_mtime   INTEGER,
      sweep_after      INTEGER NOT NULL DEFAULT 0
    ) STRICT`.execute(db);
    await sql`CREATE TABLE raw_bodies(
      id               INTEGER PRIMARY KEY,
      dir_id           INTEGER NOT NULL REFERENCES raw_body_dirs(id),
      session_id       TEXT    NOT NULL,
      request_id       TEXT    NOT NULL,
      message_id       TEXT,
      message_uuid     TEXT,
      query_source     TEXT    NOT NULL,
      model            TEXT,
      at               INTEGER NOT NULL,
      age_at           INTEGER NOT NULL,
      index_line       INTEGER NOT NULL,
      request_file     TEXT,
      response_file    TEXT,
      status           TEXT    NOT NULL
                       CHECK (status IN ('ok', 'pending', 'request_missing', 'response_missing',
                                         'expired', 'pruned')),
      attempts         INTEGER NOT NULL DEFAULT 0,
      files_sig        TEXT,
      thread_type      TEXT,
      prev_message_id  TEXT,
      params           TEXT,
      extra            TEXT,
      cache_marks      TEXT,
      layout           TEXT,
      request_bytes    INTEGER,
      response_bytes   INTEGER,
      response_content_bytes INTEGER,
      response_blob_id INTEGER REFERENCES blobs(id),
      prompt_blob_id   INTEGER REFERENCES blobs(id),
      prompt_bytes     INTEGER,
      link_session_id  TEXT,
      step_seq         INTEGER,
      compaction_seq   INTEGER,
      summary_call     INTEGER,
      UNIQUE (dir_id, request_id)
    ) STRICT`.execute(db);
    await sql`CREATE INDEX raw_bodies_session ON raw_bodies(session_id, message_id)`.execute(db);
    await sql`CREATE INDEX raw_bodies_link ON raw_bodies(link_session_id, step_seq)
      WHERE link_session_id IS NOT NULL`.execute(db);
    // The expiry looks only at rows that still have content; the scan at those still waiting.
    await sql`CREATE INDEX raw_bodies_age ON raw_bodies(age_at)
      WHERE status NOT IN ('expired', 'pruned')`.execute(db);
    await sql`CREATE INDEX raw_bodies_waiting ON raw_bodies(dir_id)
      WHERE status IN ('pending', 'request_missing', 'response_missing')`.execute(db);
    await sql`CREATE INDEX raw_bodies_response_blob_id ON raw_bodies(response_blob_id)
      WHERE response_blob_id IS NOT NULL`.execute(db);
    await sql`CREATE INDEX raw_bodies_prompt_blob_id ON raw_bodies(prompt_blob_id)
      WHERE prompt_blob_id IS NOT NULL`.execute(db);
    await sql`CREATE TABLE raw_body_parts(
      body_id INTEGER NOT NULL REFERENCES raw_bodies(id) ON DELETE CASCADE,
      ord     INTEGER NOT NULL,
      kind    TEXT    NOT NULL CHECK (kind IN ('system', 'tool', 'message')),
      role    TEXT,
      name    TEXT,
      blob_id INTEGER NOT NULL REFERENCES blobs(id),
      bytes   INTEGER NOT NULL,
      PRIMARY KEY (body_id, ord)
    ) STRICT, WITHOUT ROWID`.execute(db);
    await sql`CREATE INDEX raw_body_parts_blob_id ON raw_body_parts(blob_id)`.execute(db);
    // Linking looks steps up by the API message id.
    await sql`CREATE INDEX steps_native_request_id ON steps(native_request_id)
      WHERE native_request_id IS NOT NULL`.execute(db);
  },
};
