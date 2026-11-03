/** Archive layer + metadata (docs/schema.sql): untouched when the derived layer is rebuilt. */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const STRICT = sql`STRICT`;

export const archive: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await db.schema
      .createTable('schema_migrations')
      .addColumn('version', 'integer', (c) => c.primaryKey())
      .addColumn('name', 'text', (c) => c.notNull())
      .addColumn('applied_at', 'integer', (c) => c.notNull())
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createTable('app_state')
      .addColumn('key', 'text', (c) => c.primaryKey())
      .addColumn('value', 'text', (c) => c.notNull())
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createTable('sources')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('kind', 'text', (c) => c.notNull().check(sql`kind IN ('claude-code', 'codex')`))
      .addColumn('root_path', 'text', (c) => c.notNull().unique())
      .addColumn('archive_policy', 'text', (c) =>
        c.notNull().check(sql`archive_policy IN ('raw', 'blobs')`),
      )
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createTable('files')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('source_id', 'integer', (c) => c.notNull().references('sources.id'))
      .addColumn('path', 'text', (c) => c.notNull().unique())
      .addColumn('role', 'text', (c) =>
        c.notNull().check(sql`role IN ('main', 'subagent', 'subagent_meta')`),
      )
      .addColumn('native_session_id', 'text')
      .addColumn('codec', 'text', (c) =>
        c.notNull().defaultTo('none').check(sql`codec IN ('none', 'zstd')`),
      )
      .addColumn('dev', 'integer')
      .addColumn('ino', 'integer')
      .addColumn('size', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('mtime_ms', 'integer')
      .addColumn('head_hash', 'blob')
      .addColumn('committed_offset', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('committed_line', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('resume_offset', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('resume_line', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('tail_fp', 'blob')
      .addColumn('adapter_version', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('status', 'text', (c) =>
        c
          .notNull()
          .defaultTo('active')
          .check(sql`status IN ('active', 'idle', 'missing', 'superseded', 'error')`),
      )
      .addColumn('superseded_by', 'integer', (c) => c.references('files.id'))
      .addColumn('missing_since', 'integer')
      .addColumn('last_error', 'text')
      .addColumn('last_ingest_at', 'integer')
      .modifyEnd(STRICT)
      .execute();
    await db.schema.createIndex('files_native').on('files').column('native_session_id').execute();
    await db.schema.createIndex('files_status').on('files').column('status').execute();
    await db.schema
      .createTable('blobs')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('hash', 'blob', (c) => c.notNull().unique())
      .addColumn('codec', 'integer', (c) => c.notNull())
      .addColumn('raw_len', 'integer', (c) => c.notNull())
      .addColumn('media_type', 'text', (c) => c.notNull().defaultTo('text/plain'))
      .addColumn('data', 'blob', (c) => c.notNull())
      .addColumn('created_at', 'integer', (c) => c.notNull())
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createTable('raw_chunks')
      .addColumn('file_id', 'integer', (c) => c.notNull().references('files.id'))
      .addColumn('start_offset', 'integer', (c) => c.notNull())
      .addColumn('end_offset', 'integer', (c) => c.notNull())
      .addColumn('start_line', 'integer', (c) => c.notNull())
      .addColumn('line_count', 'integer', (c) => c.notNull())
      .addColumn('codec', 'integer', (c) => c.notNull())
      .addColumn('data', 'blob', (c) => c.notNull())
      .addPrimaryKeyConstraint('raw_chunks_pk', ['file_id', 'start_offset'])
      .modifyEnd(STRICT)
      .execute();
  },
};
