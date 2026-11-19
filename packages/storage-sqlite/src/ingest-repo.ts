/**
 * Write side (design.md §5.1, §5.4). Every write runs in `BEGIN IMMEDIATE` on the single write
 * connection; a batch's rows, session stats, revision, change_log and checkpoint commit together.
 */
import {
  type AgentKind,
  agentOf,
  type Change,
  type ChangeKind,
  fileRootSessionId,
  parseSessionId,
  type SessionId,
  type SessionStatus,
} from '@agent-observer/model';
import { isSourceFileSync } from '@agent-observer/source';
import {
  type ChangeSet,
  type FileCheckpoint,
  type FileCheckpointUpdate,
  type FileFilter,
  type FileRegistration,
  IMPORT_CHANGED_ERROR,
  type IngestBatch,
  type IngestRepository,
  NotFoundError,
  type PruneReport,
  type RawBodyBatch,
  type RawBodyDir,
  type RawBodyExpiry,
  type RawBodyPending,
  type RawBodyStatus,
  type RawChunk,
  REPLACED_PATH_PREFIX,
  type RetentionPolicy,
  type SessionChange,
  type SessionRowCounts,
  type SessionUpsert,
  SourceMissingError,
  StorageError,
} from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import { putBlob } from './blob-store';
import { decode, encode, hexToBytes } from './codec';
import { dropSessionRows, recomputeAggregates, truncateRows } from './derived-sql';
import { pruneStore } from './prune';
import { type FileRow, fileFromRow, rawCols, summaryFromRow } from './rows';
import type { Database } from './schema';
import {
  backfill,
  docContext,
  indexBlocks,
  indexEndedPending,
  indexToolCalls,
  maskValues,
  remask,
} from './search';

type Db = Kysely<Database>;

/** change_log keeps roughly this many entries (design.md §5.5). */
export const CHANGE_LOG_KEEP = 10_000;
export const TRIMMED_KEY = 'change_log_trimmed_through';

import { resetDerived } from './derived-reset';
/** app_state key: `reopenUnfinalized` ran for this store (its value: how many it reopened). */
export const FINAL_FLUSH_REPAIR_KEY: string = 'final_flush_repair';

/** app_state key holding the learned account values (JSON array; never served). */
import {
  commitRawBodies,
  countExpirableRawBodies,
  ensureRawBodyDir,
  expireRawBodies,
  linkRawBodies,
  listPendingRawBodies,
  rawBodyStatuses,
  unlinkRawBodies,
} from './raw-bodies';
import { PRIVATE_VALUES_KEY } from './search';

export { PRIVATE_VALUES_KEY };

function excluded(cols: readonly string[]) {
  return Object.fromEntries(cols.map((c) => [c, sql.ref(`excluded.${c}`)]));
}

function fileQuery(db: Db) {
  return db
    .selectFrom('files')
    .innerJoin('sources', 'sources.id', 'files.source_id')
    .selectAll('files')
    .select(['sources.kind', 'sources.root_path', 'sources.origin']);
}

/**
 * End of a raw archive that covers [0, end) without gaps and reaches `committed`, else null. The
 * archive's own extent counts, not committed_offset: a rebuild resets that to 0 (and an
 * interrupted one leaves a prefix), while the chunks still hold the whole file.
 */
function archiveEnd(
  chunks: readonly { start_offset: number; end_offset: number }[],
  committed: number,
): number | null {
  let end = 0;
  for (const c of chunks) {
    if (c.start_offset > end) return null; // gap
    end = Math.max(end, c.end_offset);
  }
  return end === 0 || end < committed ? null : end;
}

/** Runs `fn` in a write transaction on the single connection. */
export async function writeTx<T>(db: Db, fn: (conn: Db) => Promise<T>): Promise<T> {
  return db.connection().execute(async (conn) => {
    await sql`BEGIN IMMEDIATE`.execute(conn);
    try {
      const r = await fn(conn);
      await sql`COMMIT`.execute(conn);
      return r;
    } catch (e) {
      await sql`ROLLBACK`.execute(conn);
      throw e;
    }
  });
}

/** Per-transaction id lookups by business key. */
class Keys {
  readonly #db: Db;
  readonly blobs = new Map<string, number>();
  readonly #turns = new Map<string, number>();
  readonly #steps = new Map<string, number>();
  readonly #blocks = new Map<string, number>();
  readonly #headers = new Map<string, number | null>();

  constructor(db: Db) {
    this.#db = db;
  }

  setTurn(s: string, seq: number, id: number): void {
    this.#turns.set(`${s}\u0000${seq}`, id);
  }
  setStep(s: string, seq: number, id: number): void {
    this.#steps.set(`${s}\u0000${seq}`, id);
  }
  setBlock(s: string, seq: number, id: number): void {
    this.#blocks.set(`${s}\u0000${seq}`, id);
  }

  async #lookup(
    cache: Map<string, number>,
    table: 'turns' | 'steps' | 'content_blocks',
    s: string,
    seq: number | undefined,
  ): Promise<number | null> {
    if (seq === undefined) return null;
    const k = `${s}\u0000${seq}`;
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
    const r = await this.#db
      .selectFrom(table)
      .select('id')
      .where('session_id', '=', s)
      .where('seq', '=', seq)
      .executeTakeFirst();
    if (r) cache.set(k, r.id);
    return r?.id ?? null;
  }

  turn(s: string, seq: number | undefined) {
    return this.#lookup(this.#turns, 'turns', s, seq);
  }
  step(s: string, seq: number | undefined) {
    return this.#lookup(this.#steps, 'steps', s, seq);
  }
  block(s: string, seq: number | undefined) {
    return this.#lookup(this.#blocks, 'content_blocks', s, seq);
  }

  async blob(hash: string | undefined): Promise<number | null> {
    if (hash === undefined) return null;
    const hit = this.blobs.get(hash);
    if (hit !== undefined) return hit;
    const r = await this.#db
      .selectFrom('blobs')
      .select('id')
      .where('hash', '=', hexToBytes(hash))
      .executeTakeFirst();
    if (!r) throw new StorageError(`batch references unknown blob ${hash}`);
    this.blobs.set(hash, r.id);
    return r.id;
  }

  async header(hash: string | undefined): Promise<number | null> {
    if (hash === undefined) return null;
    if (this.#headers.has(hash)) return this.#headers.get(hash) ?? null;
    const r = await this.#db
      .selectFrom('request_headers')
      .select('id')
      .where('hash', '=', hexToBytes(hash))
      .executeTakeFirst();
    this.#headers.set(hash, r?.id ?? null);
    return r?.id ?? null;
  }
}

const SESSION_COLS = [
  'agent',
  'native_id',
  'parent_session_id',
  'root_session_id',
  'parent_tool_call_id',
  'agent_type',
  'agent_name',
  'depth',
  'cwd',
  'git_branch',
  'title',
  'first_prompt',
  'model',
  'cli_version',
  'started_at',
  'last_event_at',
  'ended_at',
  'status',
  'adapter_version',
  'raw_file_id',
  'raw_line',
  'raw_offset',
  'raw_len',
] as const;

/**
 * Placeholder row for a session referenced before its own file was ingested. It has no source
 * of its own, so it reads `source_missing` (design.md §5.4 step 6) until that file's first batch
 * replaces the row; a parent whose file is gone, or a session a `--reset-derived` lost, keeps it.
 */
async function ensureStub(db: Db, id: string): Promise<void> {
  const parsed = parseSessionId(id);
  const root = parsed ? fileRootSessionId(id as SessionId) : id;
  await db
    .insertInto('sessions')
    .values({
      id,
      agent: parsed ? agentOf(id as SessionId) : 'claude-code',
      native_id:
        parsed?.agent === 'claude-code' && parsed.subagentId !== undefined
          ? `agent-${parsed.subagentId}`
          : (parsed?.nativeId ?? id),
      root_session_id: root,
      depth: root === id ? 0 : 1,
      status: 'source_missing',
      adapter_version: 0,
      turn_count: 0,
      step_count: 0,
      tool_call_count: 0,
      tool_error_count: 0,
      compaction_count: 0,
      subagent_count: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      peak_context_tokens: null,
      last_context_tokens: null,
      context_window: null,
      revision: 0,
      ...rawCols(undefined),
      parent_session_id: null,
      parent_tool_call_id: null,
      agent_type: null,
      agent_name: null,
      cwd: null,
      git_branch: null,
      title: null,
      first_prompt: null,
      model: null,
      cli_version: null,
      started_at: null,
      last_event_at: null,
      ended_at: null,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
}

async function upsertSession(db: Db, s: SessionUpsert): Promise<void> {
  const d = s.statsDelta ?? {};
  const u = d.usage;
  const row = {
    id: s.id,
    agent: s.agent,
    native_id: s.nativeId,
    parent_session_id: s.parent?.sessionId ?? null,
    root_session_id: s.rootSessionId,
    parent_tool_call_id: s.parent?.toolCallId ?? null,
    agent_type: s.agentType ?? null,
    agent_name: s.agentName ?? null,
    depth: s.depth,
    cwd: s.cwd,
    git_branch: s.gitBranch ?? null,
    title: s.title ?? null,
    first_prompt: s.firstPrompt ?? null,
    model: s.model ?? null,
    cli_version: s.cliVersion ?? null,
    started_at: s.startedAt,
    last_event_at: s.lastEventAt,
    ended_at: s.endedAt ?? null,
    status: s.status,
    adapter_version: s.adapterVersion,
    ...rawCols(s.raw),
    turn_count: d.turnCount ?? 0,
    step_count: d.stepCount ?? 0,
    tool_call_count: d.toolCallCount ?? 0,
    tool_error_count: d.toolErrorCount ?? 0,
    compaction_count: d.compactionCount ?? 0,
    subagent_count: d.subagentCount ?? 0,
    input_tokens: u?.input ?? 0,
    cache_read_tokens: u?.cacheRead ?? 0,
    cache_write_tokens: u?.cacheWrite ?? 0,
    output_tokens: u?.output ?? 0,
    reasoning_tokens: u?.reasoning ?? 0,
    peak_context_tokens: s.peakContextTokens ?? null,
    last_context_tokens: s.lastContextTokens ?? null,
    context_window: s.contextWindow ?? null,
    revision: 1,
  };
  const add = (c: string) => sql<number>`${sql.ref(c)} + ${sql.ref(`excluded.${c}`)}`;
  await db
    .insertInto('sessions')
    .values(row)
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        ...excluded(SESSION_COLS),
        turn_count: add('turn_count'),
        step_count: add('step_count'),
        tool_call_count: add('tool_call_count'),
        tool_error_count: add('tool_error_count'),
        compaction_count: add('compaction_count'),
        subagent_count: add('subagent_count'),
        input_tokens: add('input_tokens'),
        cache_read_tokens: add('cache_read_tokens'),
        cache_write_tokens: add('cache_write_tokens'),
        output_tokens: add('output_tokens'),
        reasoning_tokens: add('reasoning_tokens'),
        peak_context_tokens: sql`CASE
          WHEN excluded.peak_context_tokens IS NULL THEN peak_context_tokens
          WHEN peak_context_tokens IS NULL THEN excluded.peak_context_tokens
          ELSE max(peak_context_tokens, excluded.peak_context_tokens) END`,
        last_context_tokens: sql`coalesce(excluded.last_context_tokens, last_context_tokens)`,
        context_window: sql`coalesce(excluded.context_window, context_window)`,
      }),
    )
    .execute();
}

/**
 * Codex sub-threads are sessions of their own (`codex:<uuid>`), so their root and depth cannot
 * be read from the id (ids.ts `fileRootSessionId`): they follow the `parent_session_id` chain.
 * Recomputes `root_session_id` / `depth` for `ids` and every descendant (cycles are cut at a
 * depth of 64). Returns the sessions whose root or depth changed.
 */
async function fixCodexRoots(db: Db, ids: Iterable<string>): Promise<string[]> {
  const changed: string[] = [];
  for (const id of new Set(ids)) {
    if (!id.startsWith('codex:')) continue;
    const top = await sql<{ id: string; d: number }>`
      WITH RECURSIVE up(id, parent, d) AS (
        SELECT id, parent_session_id, 0 FROM sessions WHERE id = ${id}
        UNION ALL
        SELECT s.id, s.parent_session_id, up.d + 1 FROM sessions s JOIN up ON s.id = up.parent
        WHERE up.d < 64 AND s.id != ${id})
      SELECT id, d FROM up ORDER BY d DESC LIMIT 1`.execute(db);
    const root = top.rows[0];
    if (!root) continue;
    const rows = await sql<{ id: string; d: number }>`
      WITH RECURSIVE down(id, d) AS (
        SELECT ${id}, ${root.d}
        UNION
        SELECT s.id, down.d + 1 FROM sessions s JOIN down ON s.parent_session_id = down.id
        WHERE down.d < 64)
      SELECT down.id AS id, min(down.d) AS d FROM down JOIN sessions s ON s.id = down.id
      WHERE s.root_session_id != ${root.id} OR s.depth != down.d
      GROUP BY down.id`.execute(db);
    for (const r of rows.rows) {
      await db
        .updateTable('sessions')
        .set({ root_session_id: root.id, depth: r.d })
        .where('id', '=', r.id)
        .execute();
      changed.push(r.id);
    }
  }
  return changed;
}

/** Session row without its revision, to tell whether an upsert changed anything. */
function sessionFingerprint(row: { revision: number }): string {
  const { revision: _r, ...rest } = row;
  return JSON.stringify(rest, (_k, v) =>
    v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v,
  );
}

async function writeRows(
  db: Db,
  b: IngestBatch,
  now: number,
  mask: readonly string[],
): Promise<void> {
  const keys = new Keys(db);
  for (const blob of b.blobs) {
    keys.blobs.set(
      blob.hash,
      await putBlob(db, hexToBytes(blob.hash), blob.bytes, blob.mediaType, now),
    );
  }
  for (const c of b.rawChunks) await insertRawChunk(db, c);

  const own = new Set(b.sessions.map((s) => s.id as string));
  const referenced = new Set<string>();
  for (const s of b.sessions) if (s.parent) referenced.add(s.parent.sessionId);
  for (const l of b.sessionLinks) referenced.add(l.parentSessionId).add(l.childSessionId);
  for (const t of b.toolCalls) if (t.subagentSessionId) referenced.add(t.subagentSessionId);
  for (const id of referenced) if (!own.has(id)) await ensureStub(db, id);
  for (const s of b.sessions) await upsertSession(db, s);

  for (const sf of b.sessionFiles) {
    await db
      .insertInto('session_files')
      .values({ session_id: sf.sessionId, file_id: sf.fileId, ord: sf.ord })
      .onConflict((oc) => oc.columns(['session_id', 'file_id']).doUpdateSet({ ord: sf.ord }))
      .execute();
  }
  for (const l of b.sessionLinks) {
    await db
      .insertInto('session_links')
      .values({
        parent_session_id: l.parentSessionId,
        child_session_id: l.childSessionId,
        kind: l.kind,
        via_tool_call_id: l.viaToolCallId ?? null,
        meta: l.meta === undefined ? null : JSON.stringify(l.meta),
      })
      .onConflict((oc) =>
        oc.columns(['parent_session_id', 'child_session_id', 'kind']).doUpdateSet({
          via_tool_call_id: sql`coalesce(excluded.via_tool_call_id, via_tool_call_id)`,
          meta: sql`coalesce(excluded.meta, meta)`,
        }),
      )
      .execute();
  }
  for (const h of b.requestHeaders) {
    await db
      .insertInto('request_headers')
      .values({
        hash: hexToBytes(h.hash),
        system_blob_id: await keys.blob(h.system?.hash),
        tools_blob_id: await keys.blob(h.tools?.hash),
        tool_count: h.toolNames.length,
        tool_names: JSON.stringify(h.toolNames),
        model: h.model,
        params: JSON.stringify(h.params),
        system_tokens_est: h.systemTokensEst ?? null,
        tools_tokens_est: h.toolsTokensEst ?? null,
        first_seen_at: h.firstSeenAt,
      })
      .onConflict((oc) => oc.column('hash').doNothing())
      .execute();
  }

  for (const t of b.turns) {
    const r = await db
      .insertInto('turns')
      .values({
        session_id: t.sessionId,
        seq: t.seq,
        native_id: t.nativeId ?? null,
        trigger: t.trigger,
        started_at: t.startedAt,
        ended_at: t.endedAt ?? null,
        duration_ms: t.durationMs ?? null,
        status: t.status,
        prompt_block_id: null,
        prompt_preview: t.promptPreview,
        step_count: t.stepCount,
        tool_call_count: t.toolCallCount,
        input_tokens: t.usage.input,
        output_tokens: t.usage.output,
        ...rawCols(t.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'native_id',
              'trigger',
              'started_at',
              'ended_at',
              'duration_ms',
              'status',
              'prompt_preview',
              'step_count',
              'tool_call_count',
              'input_tokens',
              'output_tokens',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    keys.setTurn(t.sessionId, t.seq, r.id);
  }

  for (const s of b.steps) {
    const turnId = await keys.turn(s.sessionId, s.turnSeq);
    if (turnId === null)
      throw new StorageError(`step ${s.sessionId}#${s.seq}: unknown turn ${s.turnSeq}`);
    const r = await db
      .insertInto('steps')
      .values({
        session_id: s.sessionId,
        turn_id: turnId,
        seq: s.seq,
        seq_in_turn: s.seqInTurn,
        native_request_id:
          s.nativeRequestId === undefined
            ? null
            : await uniqueRequestId(db, s.sessionId, s.seq, s.nativeRequestId),
        model: s.model,
        effort: s.effort ?? null,
        request_header_id: await keys.header(s.requestHeaderHash),
        context_epoch: s.contextEpoch,
        started_at: s.startedAt,
        ended_at: s.endedAt ?? null,
        ttft_ms: s.ttftMs ?? null,
        stop_reason: s.stopReason ?? null,
        error: s.error ?? null,
        input_tokens: s.usage.input,
        cache_read_tokens: s.usage.cacheRead,
        cache_write_tokens: s.usage.cacheWrite,
        output_tokens: s.usage.output,
        reasoning_tokens: s.usage.reasoning,
        context_tokens: s.contextTokens,
        usage_source: s.usageSource,
        ...rawCols(s.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'turn_id',
              'seq_in_turn',
              'native_request_id',
              'model',
              'effort',
              'request_header_id',
              'context_epoch',
              'started_at',
              'ended_at',
              'ttft_ms',
              'stop_reason',
              'error',
              'input_tokens',
              'cache_read_tokens',
              'cache_write_tokens',
              'output_tokens',
              'reasoning_tokens',
              'context_tokens',
              'usage_source',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    keys.setStep(s.sessionId, s.seq, r.id);
  }

  const blockIds: number[] = [];
  for (const c of b.contentBlocks) {
    const r = await db
      .insertInto('content_blocks')
      .values({
        session_id: c.sessionId,
        turn_id: await keys.turn(c.sessionId, c.turnSeq),
        step_id: await keys.step(c.sessionId, c.stepSeq),
        seq: c.seq,
        role: c.role,
        kind: c.kind,
        text: c.content.text,
        blob_id: await keys.blob(c.content.blob?.hash),
        byte_len: c.content.byteLen,
        tokens_est: c.tokensEst ?? null,
        flags: c.flags,
        ...rawCols(c.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'turn_id',
              'step_id',
              'role',
              'kind',
              'text',
              'blob_id',
              'byte_len',
              'tokens_est',
              'flags',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    keys.setBlock(c.sessionId, c.seq, r.id);
    blockIds.push(r.id);
  }
  for (const t of b.turns) {
    if (t.promptBlockSeq === undefined) continue;
    await db
      .updateTable('turns')
      .set({ prompt_block_id: await keys.block(t.sessionId, t.promptBlockSeq) })
      .where('session_id', '=', t.sessionId)
      .where('seq', '=', t.seq)
      .execute();
  }

  const toolIds: number[] = [];
  for (const t of b.toolCalls) {
    const turnId = await keys.turn(t.sessionId, t.turnSeq);
    const stepId = await keys.step(t.sessionId, t.stepSeq);
    if (turnId === null || stepId === null) {
      throw new StorageError(`tool call ${t.nativeCallId}: unknown turn/step`);
    }
    await db
      .insertInto('tool_calls')
      .values({
        session_id: t.sessionId,
        turn_id: turnId,
        step_id: stepId,
        seq: t.seq,
        native_call_id: t.nativeCallId,
        name: t.name,
        kind: t.kind,
        input_json:
          t.inputBlob || t.input === null || t.input === undefined ? null : JSON.stringify(t.input),
        input_blob_id: await keys.blob(t.inputBlob?.hash),
        input_summary: t.inputSummary ?? null,
        output_preview: t.output?.text ?? null,
        output_blob_id: await keys.blob(t.output?.blob?.hash),
        output_bytes: t.output?.byteLen ?? null,
        output_block_id: await keys.block(t.sessionId, t.outputBlockSeq),
        status: t.status,
        exit_code: t.exitCode ?? null,
        started_at: t.startedAt ?? null,
        ended_at: t.endedAt ?? null,
        duration_ms: t.durationMs ?? null,
        subagent_session_id: t.subagentSessionId ?? null,
        extra_preview: t.extra?.text ?? null,
        extra_blob_id: await keys.blob(t.extra?.blob?.hash),
        extra_bytes: t.extra?.byteLen ?? null,
        ...rawCols(t.raw),
        result_raw_line: t.resultRaw?.line ?? null,
        result_raw_offset: t.resultRaw?.offset ?? null,
        result_raw_len: t.resultRaw?.len ?? null,
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'native_call_id'])
          .doUpdateSet(
            excluded([
              'turn_id',
              'step_id',
              'seq',
              'name',
              'kind',
              'input_json',
              'input_blob_id',
              'input_summary',
              'output_preview',
              'output_blob_id',
              'output_bytes',
              'output_block_id',
              'status',
              'exit_code',
              'started_at',
              'ended_at',
              'duration_ms',
              'subagent_session_id',
              'extra_preview',
              'extra_blob_id',
              'extra_bytes',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
              'result_raw_line',
              'result_raw_offset',
              'result_raw_len',
            ]),
          ),
      )
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => toolIds.push(r.id));
  }

  for (const h of b.hookRuns) {
    await db
      .insertInto('hook_runs')
      .values({
        session_id: h.sessionId,
        seq: h.seq,
        turn_id: await keys.turn(h.sessionId, h.turnSeq),
        step_id: await keys.step(h.sessionId, h.stepSeq),
        tool_call_id: h.toolCallId ?? null,
        event: h.event,
        hook_command: h.command ?? null,
        decision: h.decision ?? null,
        exit_code: h.exitCode ?? null,
        duration_ms: h.durationMs ?? null,
        stdout_blob_id: await keys.blob(h.stdout?.hash),
        stderr_blob_id: await keys.blob(h.stderr?.hash),
        preview: h.preview ?? null,
        at: h.at ?? null,
        ...rawCols(h.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'turn_id',
              'step_id',
              'tool_call_id',
              'event',
              'hook_command',
              'decision',
              'exit_code',
              'duration_ms',
              'stdout_blob_id',
              'stderr_blob_id',
              'preview',
              'at',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .execute();
  }

  for (const c of b.compactions) {
    await db
      .insertInto('compactions')
      .values({
        session_id: c.sessionId,
        seq: c.seq,
        trigger: c.trigger,
        at: c.at,
        duration_ms: c.durationMs ?? null,
        after_step_seq: c.afterStepSeq ?? null,
        before_step_seq: c.beforeStepSeq ?? null,
        epoch_before: c.epochBefore,
        epoch_after: c.epochAfter,
        pre_tokens: c.preTokens ?? null,
        post_tokens: c.postTokens ?? null,
        shadow_from_item_seq: c.shadowed?.fromItemSeq ?? null,
        shadow_to_item_seq: c.shadowed?.toItemSeq ?? null,
        summary_block_id: await keys.block(c.sessionId, c.summaryBlockSeq),
        kept_refs: JSON.stringify(c.keptRefs),
        call_input_tokens: c.callUsage?.input ?? null,
        call_output_tokens: c.callUsage?.output ?? null,
        call_cache_read_tokens: c.callUsage?.cacheRead ?? null,
        call_cache_write_tokens: c.callUsage?.cacheWrite ?? null,
        call_reasoning_tokens: c.callUsage?.reasoning ?? null,
        missing_fields: JSON.stringify(c.missing),
        ...rawCols(c.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'trigger',
              'at',
              'duration_ms',
              'after_step_seq',
              'before_step_seq',
              'epoch_before',
              'epoch_after',
              'pre_tokens',
              'post_tokens',
              'shadow_from_item_seq',
              'shadow_to_item_seq',
              'summary_block_id',
              'kept_refs',
              'call_input_tokens',
              'call_output_tokens',
              'call_cache_read_tokens',
              'call_cache_write_tokens',
              'call_reasoning_tokens',
              'missing_fields',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .execute();
  }

  // Compaction row ids, looked up once per (session, seq) in this batch.
  const compactionIds = new Map<string, number | null>();
  const compactionIdOf = async (sessionId: string, seq: number): Promise<number | null> => {
    const k = `${sessionId}#${seq}`;
    if (!compactionIds.has(k)) {
      const r = await db
        .selectFrom('compactions')
        .select('id')
        .where('session_id', '=', sessionId)
        .where('seq', '=', seq)
        .executeTakeFirst();
      compactionIds.set(k, r?.id ?? null);
    }
    return compactionIds.get(k) ?? null;
  };
  for (const i of b.contextItems) {
    const compactionId =
      i.droppedByCompactionSeq === undefined
        ? null
        : await compactionIdOf(i.sessionId, i.droppedByCompactionSeq);
    await db
      .insertInto('context_items')
      .values({
        session_id: i.sessionId,
        seq: i.seq,
        epoch: i.epoch,
        block_id: await keys.block(i.sessionId, i.blockSeq),
        tool_call_id: i.toolCallId ?? null,
        kind: i.kind,
        tokens_est: i.tokensEst ?? null,
        added_step_seq: i.addedStepSeq,
        dropped_step_seq: i.droppedStepSeq ?? null,
        dropped_by_compaction_id: compactionId,
        ...rawCols(i.raw),
      })
      .onConflict((oc) =>
        oc
          .columns(['session_id', 'seq'])
          .doUpdateSet(
            excluded([
              'epoch',
              'block_id',
              'tool_call_id',
              'kind',
              'tokens_est',
              'added_step_seq',
              'dropped_step_seq',
              'dropped_by_compaction_id',
              'raw_file_id',
              'raw_line',
              'raw_offset',
              'raw_len',
            ]),
          ),
      )
      .execute();
  }

  // Search docs of the rows just written, in the same transaction (design.md §5.3).
  const batchBytes = new Map<number, Uint8Array>();
  for (const blob of b.blobs) {
    const id = keys.blobs.get(blob.hash);
    if (id !== undefined) batchBytes.set(id, blob.bytes);
  }
  const ctx = docContext(db, mask, batchBytes);
  await indexBlocks(db, blockIds, ctx);
  await indexToolCalls(db, toolIds, ctx);
  // A session that ends with calls still pending: they get their docs now.
  await indexEndedPending(
    db,
    b.sessions
      .filter((x) => x.status === 'ended' || x.status === 'source_missing')
      .map((x) => x.id),
    ctx,
  );
}

/** Raw chunks grow to this size by merging small live appends (design.md §5.4 step 4). */
const RAW_CHUNK_TARGET = 512 * 1024;

/**
 * Archives `c`, skipping bytes below the file's archived end (re-imports after a rebuild must
 * not duplicate the archive) and merging it into a small last chunk that it directly follows.
 */
/**
 * A request id another step of the session already has (a rollout that repeats a
 * `response_id` in a later turn) gets `#2`, `#3`, … so the unique index holds instead of the
 * whole file failing. Deterministic: steps are written in `seq` order, also on a re-parse.
 */
async function uniqueRequestId(
  db: Db,
  sessionId: string,
  seq: number,
  id: string,
): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? id : `${id}#${n}`;
    const taken = await db
      .selectFrom('steps')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('native_request_id', '=', candidate)
      .where('seq', '!=', seq)
      .executeTakeFirst();
    if (!taken) return candidate;
  }
}

async function insertRawChunk(db: Db, c: RawChunk): Promise<void> {
  const last = await db
    .selectFrom('raw_chunks')
    .selectAll()
    .where('file_id', '=', c.fileId)
    .orderBy('start_offset', 'desc')
    .limit(1)
    .executeTakeFirst();
  let chunk = c;
  if (last && chunk.startOffset < last.end_offset) {
    if (chunk.endOffset <= last.end_offset) return;
    const skip = last.end_offset - chunk.startOffset;
    const tail = chunk.data.subarray(skip);
    let lines = 0;
    for (const b of tail) if (b === 0x0a) lines++;
    chunk = {
      ...chunk,
      startOffset: last.end_offset,
      startLine: last.start_line + last.line_count,
      lineCount: lines,
      data: tail,
    };
  }
  if (
    last &&
    chunk.startOffset === last.end_offset &&
    chunk.endOffset - last.start_offset <= RAW_CHUNK_TARGET
  ) {
    const prev = decode(last.codec, last.data);
    const merged = new Uint8Array(prev.length + chunk.data.length);
    merged.set(prev, 0);
    merged.set(chunk.data, prev.length);
    const { codec, data } = encode(merged);
    await db
      .updateTable('raw_chunks')
      .set({
        end_offset: chunk.endOffset,
        line_count: last.line_count + chunk.lineCount,
        codec,
        data,
      })
      .where('file_id', '=', c.fileId)
      .where('start_offset', '=', last.start_offset)
      .execute();
    return;
  }
  const { codec, data } = encode(chunk.data);
  await db
    .insertInto('raw_chunks')
    .values({
      file_id: chunk.fileId,
      start_offset: chunk.startOffset,
      end_offset: chunk.endOffset,
      start_line: chunk.startLine,
      line_count: chunk.lineCount,
      codec,
      data,
    })
    .onConflict((oc) =>
      oc
        .columns(['file_id', 'start_offset'])
        .doUpdateSet(excluded(['end_offset', 'start_line', 'line_count', 'codec', 'data'])),
    )
    .execute();
}

async function updateCheckpoint(db: Db, f: FileCheckpointUpdate): Promise<void> {
  const set: Record<string, unknown> = {};
  const map: [keyof FileCheckpointUpdate, string][] = [
    ['nativeSessionId', 'native_session_id'],
    ['dev', 'dev'],
    ['ino', 'ino'],
    ['size', 'size'],
    ['mtimeMs', 'mtime_ms'],
    ['ctimeMs', 'ctime_ms'],
    ['committedOffset', 'committed_offset'],
    ['committedLine', 'committed_line'],
    ['resumeOffset', 'resume_offset'],
    ['resumeLine', 'resume_line'],
    ['adapterVersion', 'adapter_version'],
    ['status', 'status'],
    ['lastError', 'last_error'],
    ['lastIngestAt', 'last_ingest_at'],
  ];
  for (const [k, col] of map) if (f[k] !== undefined) set[col] = f[k];
  if (f.headHash !== undefined) set.head_hash = f.headHash === null ? null : hexToBytes(f.headHash);
  if (f.tailFp !== undefined) set.tail_fp = f.tailFp === null ? null : hexToBytes(f.tailFp);
  if (f.status !== undefined && f.status !== 'missing') set.missing_since = null;
  if (Object.keys(set).length === 0) return;
  const r = await db.updateTable('files').set(set).where('id', '=', f.fileId).executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) throw new NotFoundError('file', String(f.fileId));
}

/** Appends change_log entries and returns them with their seqs. */
async function logChanges(
  db: Db,
  entries: { sessionId: string; kind: ChangeKind; payload: unknown }[],
  now: number,
): Promise<Change[]> {
  const out: Change[] = [];
  const revs = new Map<string, number>();
  for (const e of entries) {
    let rev = revs.get(e.sessionId);
    if (rev === undefined) {
      rev =
        (
          await db
            .selectFrom('sessions')
            .select('revision')
            .where('id', '=', e.sessionId)
            .executeTakeFirst()
        )?.revision ?? 0;
      revs.set(e.sessionId, rev);
    }
    const r = await db
      .insertInto('change_log')
      .values({
        session_id: e.sessionId,
        revision: rev,
        kind: e.kind,
        payload: JSON.stringify(e.payload),
        at: now,
      })
      .returning('seq')
      .executeTakeFirstOrThrow();
    out.push({
      seq: r.seq,
      sessionId: e.sessionId as SessionId,
      revision: rev,
      kind: e.kind,
      payload: e.payload,
      at: now,
    });
  }
  return out;
}

async function mergePrivateValues(db: Db, values: string[]): Promise<void> {
  const row = await db
    .selectFrom('app_state')
    .select('value')
    .where('key', '=', PRIVATE_VALUES_KEY)
    .executeTakeFirst();
  const have = new Set<string>(row ? (JSON.parse(row.value) as string[]) : []);
  const before = have.size;
  for (const v of values) have.add(v);
  if (have.size === before) return;
  const value = JSON.stringify([...have].sort());
  await db
    .insertInto('app_state')
    .values({ key: PRIVATE_VALUES_KEY, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

async function trimChangeLog(db: Db): Promise<void> {
  const r = await sql<{ m: number | null }>`SELECT max(seq) AS m FROM change_log`.execute(db);
  const max = Number(r.rows[0]?.m ?? 0);
  const cut = max - CHANGE_LOG_KEEP;
  if (cut <= 0) return;
  const old = await sql<{
    n: number;
  }>`SELECT count(*) AS n FROM change_log WHERE seq <= ${cut}`.execute(db);
  if (Number(old.rows[0]?.n ?? 0) === 0) return;
  await sql`DELETE FROM change_log WHERE seq <= ${cut}`.execute(db);
  await db
    .insertInto('app_state')
    .values({ key: TRIMMED_KEY, value: String(cut) })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value: String(cut) }))
    .execute();
}

async function changeSet(
  db: Db,
  sessionIds: Iterable<string>,
  changes: Change[],
): Promise<ChangeSet> {
  const sessions: SessionChange[] = [];
  for (const id of new Set(sessionIds)) {
    const row = await db.selectFrom('sessions').selectAll().where('id', '=', id).executeTakeFirst();
    if (row)
      sessions.push({
        sessionId: id as SessionId,
        revision: row.revision,
        summary: summaryFromRow(row),
      });
  }
  const m = await sql<{ m: number | null }>`SELECT max(seq) AS m FROM change_log`.execute(db);
  return { sessions, changes, lastChangeSeq: Number(m.rows[0]?.m ?? 0) };
}

export class SqliteIngestRepository implements IngestRepository {
  readonly #db: Db;
  readonly #now: () => number;
  /** The server's account values (design.md §6): in memory only, never written. */
  #extra: readonly string[] = [];
  /** Remask progress per probe (`remask`); restarts from scratch after a crash. */
  readonly #remaskCursors = new Map<string, number>();

  setExtraPrivateValues(values: readonly string[]): void {
    this.#extra = [...values];
  }

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  async getFileCheckpoint(path: string): Promise<FileCheckpoint | null> {
    const r = await fileQuery(this.#db).where('files.path', '=', path).executeTakeFirst();
    return r ? fileFromRow(r as FileRow) : null;
  }

  async listFiles(filter: FileFilter = {}): Promise<FileCheckpoint[]> {
    let q = fileQuery(this.#db);
    if (filter.agent) q = q.where('sources.kind', '=', filter.agent);
    if (filter.status && filter.status.length > 0) q = q.where('files.status', 'in', filter.status);
    if (filter.nativeSessionId !== undefined)
      q = q.where('files.native_session_id', '=', filter.nativeSessionId);
    if (filter.adapterVersionBelow !== undefined) {
      q = q.where('files.adapter_version', '<', filter.adapterVersionBelow);
    }
    if (filter.imported !== undefined)
      q = q.where('sources.origin', '=', filter.imported ? 'import' : 'root');
    const rows = await q.orderBy('files.id').execute();
    return rows.map((r) => fileFromRow(r as FileRow));
  }

  async ensureFile(file: FileRegistration): Promise<FileCheckpoint> {
    const existing = await this.getFileCheckpoint(file.path);
    if (existing) return existing;
    await writeTx(this.#db, async (db) => {
      await db
        .insertInto('sources')
        .values({
          kind: file.agent,
          root_path: file.rootPath,
          archive_policy: file.agent === 'claude-code' ? 'raw' : 'blobs',
          origin: file.imported ? 'import' : 'root',
        })
        .onConflict((oc) => oc.column('root_path').doNothing())
        .execute();
      const src = await db
        .selectFrom('sources')
        .select('id')
        .where('root_path', '=', file.rootPath)
        .executeTakeFirstOrThrow();
      await db
        .insertInto('files')
        .values({
          source_id: src.id,
          path: file.path,
          role: file.role,
          codec: file.codec,
          native_session_id: file.nativeSessionId ?? null,
          dev: null,
          ino: null,
          mtime_ms: null,
          ctime_ms: null,
          head_hash: null,
          tail_fp: null,
          superseded_by: null,
          missing_since: null,
          last_error: null,
          last_ingest_at: null,
        })
        .onConflict((oc) => oc.column('path').doNothing())
        .execute();
    });
    const cp = await this.getFileCheckpoint(file.path);
    if (!cp) throw new StorageError(`could not register ${file.path}`);
    return cp;
  }

  commitBatch(batch: IngestBatch): Promise<ChangeSet> {
    const now = this.#now();
    return writeTx(this.#db, async (db) => {
      const touched = new Set<string>();
      // Docs are written masked with every known account value, this batch's too (§5.3, §6).
      const mask = await maskValues(db, this.#extra, batch.privateValues ?? []);
      if (batch.truncateFrom !== undefined) {
        const s = await truncateRows(
          db,
          batch.file.fileId,
          batch.truncateFrom,
          docContext(db, mask),
        );
        await recomputeAggregates(db, s);
      }
      const before = new Map<string, string>();
      for (const s of batch.sessions) {
        const row = await db
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', s.id)
          .executeTakeFirst();
        if (row) before.set(s.id, sessionFingerprint(row));
      }
      await writeRows(db, batch, now, mask);
      // Bodies that arrived before these steps / compactions find them now (design.md §4.4).
      await linkRawBodies(
        db,
        batch.sessions.map((x) => x.id as string),
        docContext(db, mask),
      );
      const own = new Set(batch.sessions.map((x) => x.id as string));
      const rerooted = await fixCodexRoots(db, [
        ...own,
        ...batch.sessionLinks.map((l) => l.childSessionId as string),
      ]);
      // Descendants that moved to another root (their parent was ingested later) changed too.
      for (const id of rerooted) {
        if (own.has(id)) continue;
        await db
          .updateTable('sessions')
          .set({ revision: sql`revision + 1` })
          .where('id', '=', id)
          .execute();
        touched.add(id);
      }
      // Bump the revision / log only sessions whose rows actually changed: a checkpoint-only
      // batch (half a line appended, mtime touched) is not a change (design.md §5.4).
      const withRows = new Set<string>();
      for (const k of [
        'turns',
        'steps',
        'contentBlocks',
        'toolCalls',
        'hookRuns',
        'compactions',
        'contextItems',
      ] as const) {
        for (const r of batch[k] as { sessionId: string }[]) withRows.add(r.sessionId);
      }
      for (const s of batch.sessions) {
        const prev = before.get(s.id);
        if (prev === undefined) {
          touched.add(s.id); // new row, revision 1
          continue;
        }
        const row = await db
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', s.id)
          .executeTakeFirstOrThrow();
        if (
          batch.truncateFrom !== undefined ||
          withRows.has(s.id) ||
          prev !== sessionFingerprint(row)
        ) {
          await db
            .updateTable('sessions')
            .set({ revision: sql`revision + 1` })
            .where('id', '=', s.id)
            .execute();
          touched.add(s.id);
        }
      }
      const entries: { sessionId: string; kind: ChangeKind; payload: unknown }[] = [];
      for (const t of batch.turns) {
        entries.push({
          sessionId: t.sessionId,
          kind: 'turn',
          payload: {
            seq: t.seq,
            status: t.status,
            stepCount: t.stepCount,
            toolCallCount: t.toolCallCount,
          },
        });
      }
      for (const c of batch.compactions) {
        entries.push({ sessionId: c.sessionId, kind: 'compaction', payload: { seq: c.seq } });
      }
      const head: typeof entries = [];
      for (const id of touched) {
        const row = await db
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        head.push({ sessionId: id, kind: 'session_upsert', payload: summaryFromRow(row) });
      }
      await updateCheckpoint(db, batch.file);
      if (batch.privateValues && batch.privateValues.length > 0) {
        await mergePrivateValues(db, batch.privateValues);
      }
      const changes = await logChanges(db, [...head, ...entries], now);
      await trimChangeLog(db);
      return changeSet(db, touched, changes);
    });
  }

  truncateDerived(fileId: number, fromOffset: number): Promise<void> {
    return writeTx(this.#db, async (db) => {
      const mask = await maskValues(db, this.#extra);
      const s = await truncateRows(db, fileId, fromOffset, docContext(db, mask));
      await recomputeAggregates(db, s);
    });
  }

  async readRawArchive(fileId: number): Promise<Uint8Array | null> {
    const f = await this.#db
      .selectFrom('files')
      .select('committed_offset')
      .where('id', '=', fileId)
      .executeTakeFirst();
    if (!f) return null;
    const chunks = await this.#db
      .selectFrom('raw_chunks')
      .select(['start_offset', 'end_offset', 'codec', 'data'])
      .where('file_id', '=', fileId)
      .orderBy('start_offset')
      .execute();
    const end = archiveEnd(chunks, f.committed_offset);
    if (end === null) return null;
    const out = new Uint8Array(end);
    let at = 0;
    for (const c of chunks) {
      if (c.end_offset <= at) continue;
      const data = decode(c.codec, c.data);
      const from = at - c.start_offset;
      out.set(data.subarray(from, from + (c.end_offset - at)), at);
      at = c.end_offset;
    }
    return out;
  }

  resetDerived(): Promise<void> {
    return resetDerived(this.#db);
  }

  async derivedResetLoss(): Promise<SessionId[]> {
    const files = await this.#db
      .selectFrom('files')
      .innerJoin('sources', 'sources.id', 'files.source_id')
      .select([
        'files.id',
        'files.path',
        'files.status',
        'files.committed_offset',
        'sources.kind',
        'sources.origin',
      ])
      .where('files.status', '!=', 'superseded')
      .execute();
    const lost: number[] = [];
    for (const f of files) {
      // "Gone" as ingest sees it: no regular file at the path any more (source/open.ts).
      const gone = f.status === 'missing' || !isSourceFileSync(f.path, f.origin === 'import');
      if (!gone) continue;
      // Only Claude sources keep a raw archive; it must cover the file (offsets only, the
      // same rule as readRawArchive, without decoding the chunks).
      if (f.kind === 'claude-code') {
        const chunks = await this.#db
          .selectFrom('raw_chunks')
          .select(['start_offset', 'end_offset'])
          .where('file_id', '=', f.id)
          .orderBy('start_offset')
          .execute();
        if (archiveEnd(chunks, f.committed_offset) !== null) continue;
      }
      lost.push(f.id);
    }
    if (lost.length === 0) return [];
    const rows = await this.#db
      .selectFrom('session_files')
      .select('session_id')
      .distinct()
      .where('file_id', 'in', lost)
      .orderBy('session_id')
      .execute();
    return rows.map((r) => r.session_id as SessionId);
  }

  rebuildSession(
    sessionId: SessionId,
    opts: { discardRawOf?: number; fromArchive?: boolean } = {},
  ): Promise<void> {
    const now = this.#now();
    return writeTx(this.#db, async (db) => {
      const missing = await db
        .selectFrom('files')
        .select('path')
        .where('status', '=', 'missing')
        .where(
          'id',
          'in',
          db.selectFrom('session_files').select('file_id').where('session_id', '=', sessionId),
        )
        .execute();
      if (missing.length > 0 && !opts.fromArchive) {
        throw new SourceMissingError(
          sessionId,
          missing.map((m) => m.path),
        );
      }
      await dropSessionRows(db, sessionId);
      // Its raw bodies stay (archive); they find the re-imported steps again (design.md §4.4).
      await unlinkRawBodies(db, sessionId);
      if (opts.discardRawOf !== undefined) {
        await db.deleteFrom('raw_chunks').where('file_id', '=', opts.discardRawOf).execute();
      }
      await db
        .updateTable('sessions')
        .set({ revision: sql`revision + 1` })
        .where('id', '=', sessionId)
        .execute();
      await db
        .updateTable('files')
        .set({
          size: 0,
          mtime_ms: null,
          ctime_ms: null,
          head_hash: null,
          tail_fp: null,
          committed_offset: 0,
          committed_line: 0,
          resume_offset: 0,
          resume_line: 0,
          adapter_version: 0,
          // Missing files are re-imported from the raw archive and stay missing.
          status: sql`CASE WHEN status = 'missing' THEN 'missing' ELSE 'active' END`,
          last_error: null,
        })
        .where(
          'id',
          'in',
          db.selectFrom('session_files').select('file_id').where('session_id', '=', sessionId),
        )
        .execute();
      const exists = await db
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', sessionId)
        .executeTakeFirst();
      if (exists) await logChanges(db, [{ sessionId, kind: 'rebuild', payload: {} }], now);
    });
  }

  markFileMissing(fileId: number): Promise<void> {
    return this.#markMissing(fileId, false);
  }

  markFileReplaced(fileId: number): Promise<void> {
    return this.#markMissing(fileId, true);
  }

  #markMissing(fileId: number, replaced: boolean): Promise<void> {
    const now = this.#now();
    return writeTx(this.#db, async (db) => {
      const r = await db
        .updateTable('files')
        .set({
          status: 'missing',
          missing_since: sql`coalesce(missing_since, ${now})`,
          // The path is free for the file that replaced this one; `replaced:` is not a path.
          ...(replaced ? { path: sql<string>`${REPLACED_PATH_PREFIX} || id || ':' || path` } : {}),
        })
        .where('id', '=', fileId)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) throw new NotFoundError('file', String(fileId));
      const ids = (
        await db
          .selectFrom('session_files')
          .select('session_id')
          .where('file_id', '=', fileId)
          .execute()
      ).map((x) => x.session_id);
      if (ids.length === 0) return;
      await db
        .updateTable('sessions')
        .set({ status: 'source_missing', revision: sql`revision + 1` })
        .where('id', 'in', ids)
        .where('status', '!=', 'pruned')
        .execute();
      const entries = [];
      for (const id of ids) {
        const row = await db
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        entries.push({
          sessionId: id,
          kind: 'session_upsert' as const,
          payload: summaryFromRow(row),
        });
      }
      await logChanges(db, entries, now);
    });
  }

  setSessionStatus(sessionIds: SessionId[], status: SessionStatus): Promise<ChangeSet> {
    const now = this.#now();
    return writeTx(this.#db, async (db) => {
      if (sessionIds.length === 0) return changeSet(db, [], []);
      let q = db
        .selectFrom('sessions')
        .select('id')
        .where('id', 'in', sessionIds)
        .where('status', '!=', status)
        // Pruned stays pruned: only new writes (a resume) or a rebuild leave it (§5.6).
        .where('status', '!=', 'pruned');
      // Liveness is not set on rows still being (re)imported; `source_missing` is always true
      // of a session whose sources are gone, including a placeholder row a subagent created.
      if (status !== 'source_missing') q = q.where('adapter_version', '>', 0);
      const changed = (await q.execute()).map((r) => r.id);
      if (changed.length === 0) return changeSet(db, [], []);
      await db
        .updateTable('sessions')
        .set({ status, revision: sql`revision + 1` })
        .where('id', 'in', changed)
        .execute();
      if (status === 'ended' || status === 'source_missing') {
        await indexEndedPending(db, changed, docContext(db, await maskValues(db, this.#extra)));
      }
      const entries = [];
      for (const id of changed) {
        const row = await db
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        entries.push({
          sessionId: id,
          kind: 'session_upsert' as const,
          payload: summaryFromRow(row),
        });
      }
      const changes = await logChanges(db, entries, now);
      await trimChangeLog(db);
      return changeSet(db, changed, changes);
    });
  }

  async sessionRowCounts(sessionId: SessionId): Promise<SessionRowCounts | null> {
    const r = await sql<{
      status: SessionStatus;
      turns: number;
      steps: number;
      blocks: number;
      tools: number;
      compactions: number;
    }>`SELECT s.status AS status,
        (SELECT count(*) FROM turns WHERE session_id = s.id) AS turns,
        (SELECT count(*) FROM steps WHERE session_id = s.id) AS steps,
        (SELECT count(*) FROM content_blocks WHERE session_id = s.id) AS blocks,
        (SELECT count(*) FROM tool_calls WHERE session_id = s.id) AS tools,
        (SELECT count(*) FROM compactions WHERE session_id = s.id) AS compactions
      FROM sessions s WHERE s.id = ${sessionId}`.execute(this.#db);
    const x = r.rows[0];
    return x
      ? {
          status: x.status,
          turns: Number(x.turns),
          steps: Number(x.steps),
          contentBlocks: Number(x.blocks),
          toolCalls: Number(x.tools),
          compactions: Number(x.compactions),
        }
      : null;
  }

  reopenUnfinalized(agents: readonly AgentKind[]): Promise<number> {
    return writeTx(this.#db, async (db) => {
      const done = await db
        .selectFrom('app_state')
        .select('key')
        .where('key', '=', FINAL_FLUSH_REPAIR_KEY)
        .executeTakeFirst();
      if (done) return 0;
      let n = 0;
      if (agents.length > 0) {
        // Not the files of pruned sessions: reading them again would write their content back.
        const r = await sql`UPDATE files SET mtime_ms = NULL
          WHERE (status = 'active' OR (status = 'missing' AND last_error IS NOT ${IMPORT_CHANGED_ERROR}
              AND path NOT LIKE ${REPLACED_PATH_PREFIX} || '%')) AND committed_offset > 0
            AND resume_offset < committed_offset AND mtime_ms IS NOT NULL
            AND source_id IN (SELECT id FROM sources WHERE kind IN (${sql.join([...agents])}))
            AND (NOT EXISTS (SELECT 1 FROM session_files sf WHERE sf.file_id = files.id)
                 OR EXISTS (SELECT 1 FROM session_files sf JOIN sessions s ON s.id = sf.session_id
                            WHERE sf.file_id = files.id AND s.status != 'pruned'))`.execute(db);
        n = Number(r.numAffectedRows ?? 0);
      }
      await db
        .insertInto('app_state')
        .values({ key: FINAL_FLUSH_REPAIR_KEY, value: String(n) })
        .execute();
      return n;
    });
  }

  markFileSuperseded(oldFileId: number, newFileId: number): Promise<void> {
    return writeTx(this.#db, async (db) => {
      const old = await db
        .selectFrom('files')
        .selectAll()
        .where('id', '=', oldFileId)
        .executeTakeFirst();
      if (!old) throw new NotFoundError('file', String(oldFileId));
      const r = await db
        .updateTable('files')
        .set({
          native_session_id: sql`coalesce(native_session_id, ${old.native_session_id})`,
          size: old.size,
          // The new file's own stat was never recorded against this checkpoint.
          mtime_ms: null,
          ctime_ms: null,
          head_hash: old.head_hash,
          committed_offset: old.committed_offset,
          committed_line: old.committed_line,
          resume_offset: old.resume_offset,
          resume_line: old.resume_line,
          tail_fp: old.tail_fp,
          adapter_version: old.adapter_version,
          status: 'active',
          missing_since: null,
        })
        .where('id', '=', newFileId)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) throw new NotFoundError('file', String(newFileId));
      await db
        .updateTable('files')
        .set({ status: 'superseded', superseded_by: newFileId })
        .where('id', '=', oldFileId)
        .execute();
      await sql`INSERT INTO session_files(session_id, file_id, ord)
        SELECT session_id, ${newFileId}, ord FROM session_files WHERE file_id = ${oldFileId}
        ON CONFLICT DO NOTHING`.execute(db);
      // The new file holds the same bytes at the same (decompressed) offsets: derived rows now
      // point at it, so `getRaw` reads the surviving copy and a later truncate of the new file
      // finds them. The old file leaves the session (a rebuild must not reactivate it).
      for (const t of [
        'sessions',
        'turns',
        'steps',
        'content_blocks',
        'tool_calls',
        'hook_runs',
        'compactions',
        'context_items',
      ] as const) {
        await sql`UPDATE ${sql.table(t)} SET raw_file_id = ${newFileId}
          WHERE raw_file_id = ${oldFileId}`.execute(db);
      }
      await db.deleteFrom('session_files').where('file_id', '=', oldFileId).execute();
      // The raw archive (Claude sources only) follows the checkpoint: it holds the bytes the
      // new file's committed prefix stands for, so a later rebuild from the archive finds them.
      await db.deleteFrom('raw_chunks').where('file_id', '=', newFileId).execute();
      await db
        .updateTable('raw_chunks')
        .set({ file_id: newFileId })
        .where('file_id', '=', oldFileId)
        .execute();
    });
  }

  putRawChunk(chunk: RawChunk): Promise<void> {
    return writeTx(this.#db, (db) => insertRawChunk(db, chunk));
  }

  prune(policy: RetentionPolicy): Promise<PruneReport> {
    return pruneStore(this.#db, policy, this.#now, { writeTx, logChanges, trimChangeLog });
  }

  ensureRawBodyDir(path: string): Promise<RawBodyDir> {
    return writeTx(this.#db, (db) => ensureRawBodyDir(db, path));
  }

  commitRawBodies(batch: RawBodyBatch): Promise<{ linked: number }> {
    const now = this.#now();
    return writeTx(this.#db, async (db) => {
      // The account values these bodies carry are learned first, so the prompt docs written
      // with them are masked like every other doc.
      if (batch.privateValues && batch.privateValues.length > 0) {
        await mergePrivateValues(db, batch.privateValues);
      }
      const mask = await maskValues(db, this.#extra, batch.privateValues ?? []);
      return commitRawBodies(db, batch, now, docContext(db, mask));
    });
  }

  listPendingRawBodies(
    dirId: number,
    opts?: { which?: 'pending' | 'missing' | 'restorable'; afterRowId?: number; limit?: number },
  ): Promise<RawBodyPending[]> {
    return listPendingRawBodies(this.#db, dirId, opts);
  }

  rawBodyStatuses(
    dirId: number,
    requestIds: readonly string[],
  ): Promise<Map<string, RawBodyStatus>> {
    return rawBodyStatuses(this.#db, dirId, requestIds);
  }

  async expireRawBodies(opts: {
    maxAgeDays: number;
    now?: number;
    dryRun?: boolean;
  }): Promise<RawBodyExpiry> {
    // 0 (or less): kept forever.
    if (!(opts.maxAgeDays > 0)) return { expired: 0, blobsRemoved: 0 };
    const now = opts.now ?? this.#now();
    const cutoff = now - opts.maxAgeDays * 86_400_000;
    // The usual case, asked at the end of every scan: nothing is past its age, nothing is written.
    if ((await countExpirableRawBodies(this.#db, cutoff)) === 0)
      return { expired: 0, blobsRemoved: 0 };
    if (opts.dryRun) return expireRawBodies(this.#db, cutoff, now, true);
    return writeTx(this.#db, (db) => expireRawBodies(db, cutoff, now, false));
  }

  backfillSearchIndex(maxRows: number): Promise<{ indexed: number; done: boolean }> {
    return writeTx(this.#db, async (db) => {
      const mask = await maskValues(db, this.#extra);
      const r = await backfill(db, maxRows, mask);
      if (!r.done) return r;
      // Then docs written before the account-value set last changed (design.md §5.3).
      const m = await remask(db, mask, this.#remaskCursors, maxRows);
      return { indexed: r.indexed + m.indexed, done: m.done };
    });
  }
}
