/** Derived layer (docs/schema.sql): rebuildable from source files and raw_chunks. */
import { type CreateTableBuilder, type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const STRICT = sql`STRICT`;
const STRICT_NO_ROWID = sql`STRICT, WITHOUT ROWID`;

// biome-ignore lint/suspicious/noExplicitAny: schema builders are untyped during migrations
type T = CreateTableBuilder<any, any>;

const rawCols = (t: T): T =>
  t
    .addColumn('raw_file_id', 'integer')
    .addColumn('raw_line', 'integer')
    .addColumn('raw_offset', 'integer')
    .addColumn('raw_len', 'integer');

export const DERIVED_TABLES = [
  'change_log',
  'context_items',
  'compactions',
  'hook_runs',
  'tool_calls',
  'content_blocks',
  'steps',
  'turns',
  'request_headers',
  'session_links',
  'session_files',
  'sessions',
] as const;

export const derived: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await db.schema
      .createTable('sessions')
      .addColumn('id', 'text', (c) => c.primaryKey())
      .addColumn('agent', 'text', (c) => c.notNull().check(sql`agent IN ('claude-code', 'codex')`))
      .addColumn('native_id', 'text', (c) => c.notNull())
      .addColumn('parent_session_id', 'text', (c) =>
        c.references('sessions.id').onDelete('set null'),
      )
      .addColumn('root_session_id', 'text', (c) => c.notNull())
      .addColumn('parent_tool_call_id', 'text')
      .addColumn('agent_type', 'text')
      .addColumn('agent_name', 'text')
      .addColumn('depth', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('cwd', 'text')
      .addColumn('git_branch', 'text')
      .addColumn('title', 'text')
      .addColumn('first_prompt', 'text')
      .addColumn('model', 'text')
      .addColumn('cli_version', 'text')
      .addColumn('started_at', 'integer')
      .addColumn('last_event_at', 'integer')
      .addColumn('ended_at', 'integer')
      .addColumn('status', 'text', (c) =>
        c
          .notNull()
          .defaultTo('live')
          .check(sql`status IN ('live', 'idle', 'ended', 'source_missing', 'pruned')`),
      )
      .addColumn('turn_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('step_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('tool_call_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('tool_error_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('compaction_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('subagent_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('input_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('cache_read_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('cache_write_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('output_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('reasoning_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('peak_context_tokens', 'integer')
      .addColumn('last_context_tokens', 'integer')
      .addColumn('context_window', 'integer')
      .addColumn('revision', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('adapter_version', 'integer', (c) => c.notNull())
      .$call(rawCols)
      .modifyEnd(STRICT)
      .execute();
    await sql`CREATE INDEX sessions_recent ON sessions(last_event_at DESC) WHERE parent_session_id IS NULL`.execute(
      db,
    );
    await db.schema
      .createIndex('sessions_root')
      .on('sessions')
      .columns(['root_session_id', 'started_at'])
      .execute();
    await db.schema
      .createIndex('sessions_parent')
      .on('sessions')
      .column('parent_session_id')
      .execute();
    await sql`CREATE INDEX sessions_cwd ON sessions(cwd, last_event_at DESC)`.execute(db);

    await db.schema
      .createTable('session_files')
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('file_id', 'integer', (c) => c.notNull().references('files.id'))
      .addColumn('ord', 'integer', (c) => c.notNull())
      .addPrimaryKeyConstraint('session_files_pk', ['session_id', 'file_id'])
      .modifyEnd(STRICT_NO_ROWID)
      .execute();

    await db.schema
      .createTable('session_links')
      .addColumn('parent_session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('child_session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('kind', 'text', (c) =>
        c.notNull().check(sql`kind IN ('subagent', 'spawn', 'resume', 'fork')`),
      )
      .addColumn('via_tool_call_id', 'text')
      .addColumn('meta', 'text')
      .addPrimaryKeyConstraint('session_links_pk', [
        'parent_session_id',
        'child_session_id',
        'kind',
      ])
      .modifyEnd(STRICT_NO_ROWID)
      .execute();
    await db.schema
      .createIndex('session_links_child')
      .on('session_links')
      .column('child_session_id')
      .execute();

    await db.schema
      .createTable('request_headers')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('hash', 'blob', (c) => c.notNull().unique())
      .addColumn('system_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('tools_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('tool_count', 'integer')
      .addColumn('tool_names', 'text')
      .addColumn('model', 'text')
      .addColumn('params', 'text')
      .addColumn('system_tokens_est', 'integer')
      .addColumn('tools_tokens_est', 'integer')
      .addColumn('first_seen_at', 'integer', (c) => c.notNull())
      .modifyEnd(STRICT)
      .execute();

    await db.schema
      .createTable('turns')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('native_id', 'text')
      .addColumn('trigger', 'text')
      .addColumn('started_at', 'integer')
      .addColumn('ended_at', 'integer')
      .addColumn('duration_ms', 'integer')
      .addColumn('status', 'text', (c) =>
        c.notNull().check(sql`status IN ('open', 'completed', 'interrupted', 'error')`),
      )
      .addColumn('prompt_block_id', 'integer')
      .addColumn('prompt_preview', 'text')
      .addColumn('step_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('tool_call_count', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('input_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('output_tokens', 'integer', (c) => c.notNull().defaultTo(0))
      .$call(rawCols)
      .addUniqueConstraint('turns_session_seq', ['session_id', 'seq'])
      .modifyEnd(STRICT)
      .execute();

    await db.schema
      .createTable('steps')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('turn_id', 'integer', (c) =>
        c.notNull().references('turns.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('seq_in_turn', 'integer', (c) => c.notNull())
      .addColumn('native_request_id', 'text')
      .addColumn('model', 'text')
      .addColumn('effort', 'text')
      .addColumn('request_header_id', 'integer', (c) => c.references('request_headers.id'))
      .addColumn('context_epoch', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('started_at', 'integer')
      .addColumn('ended_at', 'integer')
      .addColumn('ttft_ms', 'integer')
      .addColumn('stop_reason', 'text')
      .addColumn('error', 'text')
      .addColumn('input_tokens', 'integer')
      .addColumn('cache_read_tokens', 'integer')
      .addColumn('cache_write_tokens', 'integer')
      .addColumn('output_tokens', 'integer')
      .addColumn('reasoning_tokens', 'integer')
      .addColumn('context_tokens', 'integer')
      .addColumn('usage_source', 'text')
      .$call(rawCols)
      .addUniqueConstraint('steps_session_seq', ['session_id', 'seq'])
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createIndex('steps_curve')
      .on('steps')
      .columns(['session_id', 'seq', 'context_tokens', 'output_tokens', 'context_epoch'])
      .execute();
    await db.schema
      .createIndex('steps_turn')
      .on('steps')
      .columns(['turn_id', 'seq_in_turn'])
      .execute();
    await db.schema.createIndex('steps_header').on('steps').column('request_header_id').execute();
    await sql`CREATE UNIQUE INDEX steps_native ON steps(session_id, native_request_id) WHERE native_request_id IS NOT NULL`.execute(
      db,
    );

    await db.schema
      .createTable('content_blocks')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('turn_id', 'integer', (c) => c.references('turns.id').onDelete('cascade'))
      .addColumn('step_id', 'integer', (c) => c.references('steps.id').onDelete('cascade'))
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('role', 'text', (c) =>
        c.notNull().check(sql`role IN ('system', 'user', 'assistant', 'tool', 'developer')`),
      )
      .addColumn('kind', 'text', (c) => c.notNull())
      .addColumn('text', 'text')
      .addColumn('blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('byte_len', 'integer', (c) => c.notNull().defaultTo(0))
      .addColumn('tokens_est', 'integer')
      .addColumn('flags', 'integer', (c) => c.notNull().defaultTo(0))
      .$call(rawCols)
      .addUniqueConstraint('content_blocks_session_seq', ['session_id', 'seq'])
      .modifyEnd(STRICT)
      .execute();
    await db.schema.createIndex('blocks_step').on('content_blocks').column('step_id').execute();
    await db.schema
      .createIndex('blocks_turn')
      .on('content_blocks')
      .columns(['turn_id', 'seq'])
      .execute();
    await sql`CREATE INDEX blocks_blob ON content_blocks(blob_id) WHERE blob_id IS NOT NULL`.execute(
      db,
    );

    await db.schema
      .createTable('tool_calls')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('turn_id', 'integer', (c) =>
        c.notNull().references('turns.id').onDelete('cascade'),
      )
      .addColumn('step_id', 'integer', (c) =>
        c.notNull().references('steps.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('native_call_id', 'text', (c) => c.notNull())
      .addColumn('name', 'text', (c) => c.notNull())
      .addColumn('kind', 'text')
      .addColumn('input_json', 'text')
      .addColumn('input_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('input_summary', 'text')
      .addColumn('output_preview', 'text')
      .addColumn('output_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('output_bytes', 'integer')
      .addColumn('output_block_id', 'integer', (c) => c.references('content_blocks.id'))
      .addColumn('status', 'text', (c) =>
        c.notNull().check(sql`status IN ('pending', 'ok', 'error', 'denied', 'interrupted')`),
      )
      .addColumn('exit_code', 'integer')
      .addColumn('started_at', 'integer')
      .addColumn('ended_at', 'integer')
      .addColumn('duration_ms', 'integer')
      .addColumn('subagent_session_id', 'text', (c) =>
        c.references('sessions.id').onDelete('set null'),
      )
      .$call(rawCols)
      .addColumn('result_raw_line', 'integer')
      .addColumn('result_raw_offset', 'integer')
      .addColumn('result_raw_len', 'integer')
      .addUniqueConstraint('tool_calls_native', ['session_id', 'native_call_id'])
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createIndex('tool_calls_step')
      .on('tool_calls')
      .columns(['step_id', 'seq'])
      .execute();
    await db.schema
      .createIndex('tool_calls_turn')
      .on('tool_calls')
      .columns(['turn_id', 'seq'])
      .execute();
    await db.schema
      .createIndex('tool_calls_name')
      .on('tool_calls')
      .columns(['name', 'status'])
      .execute();
    await sql`CREATE INDEX tool_calls_sub ON tool_calls(subagent_session_id) WHERE subagent_session_id IS NOT NULL`.execute(
      db,
    );
    await sql`CREATE INDEX tool_calls_pending ON tool_calls(session_id) WHERE status = 'pending'`.execute(
      db,
    );
    await sql`CREATE UNIQUE INDEX tool_calls_session_seq ON tool_calls(session_id, seq)`.execute(
      db,
    );

    await db.schema
      .createTable('hook_runs')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('turn_id', 'integer', (c) => c.references('turns.id').onDelete('cascade'))
      .addColumn('step_id', 'integer')
      .addColumn('tool_call_id', 'text')
      .addColumn('event', 'text', (c) => c.notNull())
      .addColumn('hook_command', 'text')
      .addColumn('decision', 'text')
      .addColumn('exit_code', 'integer')
      .addColumn('duration_ms', 'integer')
      .addColumn('stdout_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('stderr_blob_id', 'integer', (c) => c.references('blobs.id'))
      .addColumn('preview', 'text')
      .addColumn('at', 'integer')
      .$call(rawCols)
      .addUniqueConstraint('hook_runs_session_seq', ['session_id', 'seq'])
      .modifyEnd(STRICT)
      .execute();
    await db.schema
      .createIndex('hook_runs_session')
      .on('hook_runs')
      .columns(['session_id', 'at'])
      .execute();
    await db.schema
      .createIndex('hook_runs_turn')
      .on('hook_runs')
      .columns(['turn_id', 'seq'])
      .execute();
    await sql`CREATE INDEX hook_runs_tool ON hook_runs(tool_call_id) WHERE tool_call_id IS NOT NULL`.execute(
      db,
    );

    await db.schema
      .createTable('compactions')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('trigger', 'text')
      .addColumn('at', 'integer')
      .addColumn('duration_ms', 'integer')
      .addColumn('after_step_seq', 'integer')
      .addColumn('before_step_seq', 'integer')
      .addColumn('epoch_before', 'integer', (c) => c.notNull())
      .addColumn('epoch_after', 'integer', (c) => c.notNull())
      .addColumn('pre_tokens', 'integer')
      .addColumn('post_tokens', 'integer')
      .addColumn('shadow_from_item_seq', 'integer')
      .addColumn('shadow_to_item_seq', 'integer')
      .addColumn('summary_block_id', 'integer', (c) => c.references('content_blocks.id'))
      .addColumn('kept_refs', 'text')
      .addColumn('call_input_tokens', 'integer')
      .addColumn('call_output_tokens', 'integer')
      .addColumn('call_cache_read_tokens', 'integer')
      .addColumn('call_cache_write_tokens', 'integer')
      .addColumn('call_reasoning_tokens', 'integer')
      .addColumn('missing_fields', 'text')
      .$call(rawCols)
      .addUniqueConstraint('compactions_session_seq', ['session_id', 'seq'])
      .modifyEnd(STRICT)
      .execute();

    await db.schema
      .createTable('context_items')
      .addColumn('session_id', 'text', (c) =>
        c.notNull().references('sessions.id').onDelete('cascade'),
      )
      .addColumn('seq', 'integer', (c) => c.notNull())
      .addColumn('epoch', 'integer', (c) => c.notNull())
      .addColumn('block_id', 'integer', (c) => c.references('content_blocks.id'))
      .addColumn('tool_call_id', 'text')
      .addColumn('kind', 'text', (c) => c.notNull())
      .addColumn('tokens_est', 'integer')
      .addColumn('added_step_seq', 'integer', (c) => c.notNull())
      .addColumn('dropped_step_seq', 'integer')
      .addColumn('dropped_by_compaction_id', 'integer', (c) => c.references('compactions.id'))
      .addPrimaryKeyConstraint('context_items_pk', ['session_id', 'seq'])
      .modifyEnd(STRICT_NO_ROWID)
      .execute();
    await db.schema
      .createIndex('ctx_epoch')
      .on('context_items')
      .columns(['session_id', 'epoch', 'seq'])
      .execute();

    await sql`CREATE TABLE change_log(
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT    NOT NULL,
      revision   INTEGER NOT NULL,
      kind       TEXT    NOT NULL,
      payload    TEXT    NOT NULL,
      at         INTEGER NOT NULL
    ) STRICT`.execute(db);
  },
};
