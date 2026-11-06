/**
 * Set-based maintenance of the derived layer: truncating a file's tail, recomputing aggregates
 * from the remaining rows, and dropping a session's rows (design.md §5.4, `truncateDerived` /
 * `rebuildSession` contracts in storage.ts).
 */
import { type Kysely, sql } from 'kysely';
import type { Database } from './schema';
import { type DocContext, deleteDocs, indexToolCalls } from './search';

type Db = Kysely<Database>;

/** Sessions whose rows came from `fileId`. */
export async function sessionsOfFile(db: Db, fileId: number): Promise<string[]> {
  const r = await sql<{ id: string }>`
    SELECT session_id AS id FROM session_files WHERE file_id = ${fileId}
    UNION SELECT DISTINCT session_id FROM turns WHERE raw_file_id = ${fileId}
    UNION SELECT DISTINCT session_id FROM content_blocks WHERE raw_file_id = ${fileId}`.execute(db);
  return r.rows.map((x) => x.id);
}

/** Deletes rows derived from `fileId` at or after `from`; aggregates are recomputed after. */
export async function truncateRows(
  db: Db,
  fileId: number,
  from: number,
  ctx: DocContext,
): Promise<string[]> {
  const sessions = await sessionsOfFile(db, fileId);
  if (sessions.length === 0) return sessions;
  const at = sql`raw_file_id = ${fileId} AND raw_offset >= ${from}`;
  const doomedBlocks = sql`SELECT id FROM content_blocks WHERE ${at}`;
  const doomedTurns = sql`SELECT id FROM turns WHERE ${at}`;
  // Search docs leave with their rows (design.md §5.3).
  await deleteDocs(db, 'content_blocks', at);
  await deleteDocs(db, 'tool_calls', at);
  const reset = await sql<{ id: number }>`SELECT id FROM tool_calls
    WHERE raw_file_id = ${fileId} AND raw_offset < ${from} AND result_raw_offset >= ${from}`.execute(
    db,
  );
  // Results that arrived in the truncated tail for calls made before it: back to pending.
  await sql`UPDATE tool_calls SET status = 'pending', output_preview = NULL, output_blob_id = NULL,
      output_bytes = NULL, output_block_id = NULL, exit_code = NULL, ended_at = NULL,
      extra_preview = NULL, extra_blob_id = NULL, extra_bytes = NULL,
      duration_ms = NULL, result_raw_line = NULL, result_raw_offset = NULL, result_raw_len = NULL
    WHERE raw_file_id = ${fileId} AND raw_offset < ${from} AND result_raw_offset >= ${from}`.execute(
    db,
  );
  // Their docs lose the output preview.
  await indexToolCalls(
    db,
    reset.rows.map((r) => r.id),
    ctx,
  );
  await sql`UPDATE tool_calls SET output_block_id = NULL WHERE output_block_id IN (${doomedBlocks})`.execute(
    db,
  );
  await sql`UPDATE compactions SET summary_block_id = NULL WHERE summary_block_id IN (${doomedBlocks})`.execute(
    db,
  );
  await sql`UPDATE turns SET prompt_block_id = NULL WHERE prompt_block_id IN (${doomedBlocks})`.execute(
    db,
  );
  // Blocks written before a turn opened (prelude) belong to the next turn; keep them.
  await sql`UPDATE content_blocks SET turn_id = NULL
    WHERE raw_file_id = ${fileId} AND raw_offset < ${from} AND turn_id IN (${doomedTurns})`.execute(
    db,
  );
  // Items created in the tail (incl. a re-parsed compaction's `kept` items) go; items a doomed
  // compaction dropped become live again (the re-parsed compaction drops them again).
  await sql`DELETE FROM context_items WHERE block_id IN (${doomedBlocks})
              OR (raw_file_id = ${fileId} AND raw_offset >= ${from})`.execute(db);
  await sql`UPDATE context_items SET dropped_step_seq = NULL, dropped_by_compaction_id = NULL
    WHERE dropped_by_compaction_id IN (SELECT id FROM compactions WHERE ${at})`.execute(db);
  for (const t of ['hook_runs', 'tool_calls', 'compactions', 'content_blocks', 'steps', 'turns']) {
    await sql`DELETE FROM ${sql.table(t)} WHERE ${at}`.execute(db);
  }
  await sql`UPDATE compactions SET before_step_seq = NULL
    WHERE before_step_seq IS NOT NULL AND session_id IN (${sql.join(sessions)})
      AND NOT EXISTS (SELECT 1 FROM steps s
                      WHERE s.session_id = compactions.session_id AND s.seq = compactions.before_step_seq)`.execute(
    db,
  );
  return sessions;
}

/** Recomputes turn and session aggregates from the rows that remain. */
export async function recomputeAggregates(db: Db, sessions: string[]): Promise<void> {
  if (sessions.length === 0) return;
  const ids = sql.join(sessions);
  await sql`UPDATE turns SET
      step_count = (SELECT count(*) FROM steps s WHERE s.turn_id = turns.id),
      tool_call_count = (SELECT count(*) FROM tool_calls t WHERE t.turn_id = turns.id),
      input_tokens = (SELECT coalesce(sum(s.input_tokens), 0) FROM steps s WHERE s.turn_id = turns.id),
      output_tokens = (SELECT coalesce(sum(s.output_tokens), 0) FROM steps s WHERE s.turn_id = turns.id)
    WHERE session_id IN (${ids})`.execute(db);
  await sql`UPDATE sessions SET
      turn_count = (SELECT count(*) FROM turns x WHERE x.session_id = sessions.id),
      step_count = (SELECT count(*) FROM steps x WHERE x.session_id = sessions.id),
      tool_call_count = (SELECT count(*) FROM tool_calls x WHERE x.session_id = sessions.id),
      tool_error_count = (SELECT count(*) FROM tool_calls x
                          WHERE x.session_id = sessions.id AND x.status = 'error'),
      compaction_count = (SELECT count(*) FROM compactions x WHERE x.session_id = sessions.id),
      subagent_count = (SELECT count(*) FROM tool_calls x
                        WHERE x.session_id = sessions.id AND x.kind = 'subagent'),
      input_tokens = (SELECT coalesce(sum(x.input_tokens), 0) FROM steps x WHERE x.session_id = sessions.id),
      output_tokens = (SELECT coalesce(sum(x.output_tokens), 0) FROM steps x WHERE x.session_id = sessions.id),
      cache_read_tokens = (SELECT coalesce(sum(x.cache_read_tokens), 0) FROM steps x
                           WHERE x.session_id = sessions.id),
      cache_write_tokens = (SELECT coalesce(sum(x.cache_write_tokens), 0) FROM steps x
                            WHERE x.session_id = sessions.id),
      reasoning_tokens = (SELECT coalesce(sum(x.reasoning_tokens), 0) FROM steps x
                          WHERE x.session_id = sessions.id),
      peak_context_tokens = (SELECT max(x.context_tokens) FROM steps x WHERE x.session_id = sessions.id),
      last_context_tokens = (SELECT x.context_tokens FROM steps x
                             WHERE x.session_id = sessions.id AND x.context_tokens IS NOT NULL
                             ORDER BY x.seq DESC LIMIT 1)
    WHERE id IN (${ids})`.execute(db);
}

/** Drops every derived row of a session and zeroes its aggregates. */
export async function dropSessionRows(db: Db, sessionId: string): Promise<void> {
  await deleteDocs(db, 'content_blocks', sql`session_id = ${sessionId}`);
  await deleteDocs(db, 'tool_calls', sql`session_id = ${sessionId}`);
  await sql`DELETE FROM context_items WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM hook_runs WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM tool_calls WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM compactions WHERE session_id = ${sessionId}`.execute(db);
  await sql`UPDATE turns SET prompt_block_id = NULL WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM content_blocks WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM steps WHERE session_id = ${sessionId}`.execute(db);
  await sql`DELETE FROM turns WHERE session_id = ${sessionId}`.execute(db);
  await sql`UPDATE sessions SET turn_count = 0, step_count = 0, tool_call_count = 0,
      tool_error_count = 0, compaction_count = 0, subagent_count = 0, input_tokens = 0,
      output_tokens = 0, cache_read_tokens = 0, cache_write_tokens = 0, reasoning_tokens = 0,
      peak_context_tokens = NULL, last_context_tokens = NULL
    WHERE id = ${sessionId}`.execute(db);
}
