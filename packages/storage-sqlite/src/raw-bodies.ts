/**
 * Raw API bodies of Claude Code (design.md §4.4, §5.3): the archive rows, their links to steps
 * and compactions, and the read side.
 *
 * `raw_bodies` has one row per captured call (unique by directory + request id). The request is
 * kept as pieces (`raw_body_parts` → blobs): one per system block, tool and message, so that
 * requests share everything they repeat; `params` holds the rest of the request as JSON. The
 * links (`link_session_id`, `step_seq`, `compaction_seq`) are derived: cleared by a derived
 * reset or a session rebuild, and found again as steps and compactions are written.
 */
import {
  type BlobRef,
  joinRawRequest,
  parseJsonExact,
  pickSummaryCall,
  type RawBody,
  type RawBodyPart,
  type RawBodyResponse,
  type RawCacheMark,
  type RawRequestLayout,
  rawResponseText,
} from '@agent-observer/model';
import {
  pairCompactBodies,
  type RawBodyBatch,
  type RawBodyDir,
  type RawBodyExpiry,
  type RawBodyPending,
  type RawBodyStats,
  type RawBodyStatus,
  type RawBodyTarget,
} from '@agent-observer/storage';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { BLOB_REFS, putBlob } from './blob-store';
import { bytesToHex, decode, hexToBytes } from './codec';
import type { Database } from './schema';
import { type DocContext, deletePromptDocs, indexPrompts } from './search';

type Db = Kysely<Database>;

/** A response larger than this is not read to tell which call gave the summary. */
const SUMMARY_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/** app_state key: the last expiry that dropped something (`{ at, bodies }`). */
export const RAW_BODIES_EXPIRY_KEY: string = 'raw_bodies_expiry';
/** Requests followed back through a thread to count what the model was sent. */
const THREAD_WALK_MAX = 5_000;
const PREVIEW_CHARS = 512;
const JSON_TYPE = 'application/json';

interface DirRow {
  id: number;
  path: string;
  dev: number | null;
  ino: number | null;
  size: number;
  mtime_ms: number | null;
  head_hash: Uint8Array | null;
  committed_offset: number;
  committed_line: number;
  bad_lines: number;
  given_up_mtime: number | null;
  sweep_mtime: number | null;
  sweep_after: number;
}

function dirOf(r: DirRow): RawBodyDir {
  return {
    dirId: r.id,
    path: r.path,
    dev: r.dev,
    ino: r.ino,
    size: r.size,
    mtimeMs: r.mtime_ms,
    headHash: bytesToHex(r.head_hash),
    committedOffset: r.committed_offset,
    committedLine: r.committed_line,
    badLines: r.bad_lines,
    givenUpDirMtime: r.given_up_mtime,
    sweepDirMtime: r.sweep_mtime,
    sweepAfter: r.sweep_after,
  };
}

export async function ensureRawBodyDir(db: Db, path: string): Promise<RawBodyDir> {
  await sql`INSERT INTO raw_body_dirs(path) VALUES (${path}) ON CONFLICT(path) DO NOTHING`.execute(
    db,
  );
  const r = await sql<DirRow>`SELECT * FROM raw_body_dirs WHERE path = ${path}`.execute(db);
  return dirOf(r.rows[0] as DirRow);
}

/** The root session id of a session id (`claude:<uuid>/agent-x` → `claude:<uuid>`). */
function rootOf(sessionId: string): string {
  const i = sessionId.indexOf('/');
  return i < 0 ? sessionId : sessionId.slice(0, i);
}

/**
 * Links the unlinked bodies of the given root sessions: to the step with the same API message
 * id (in the session or one of its subagents), and each `compact` body to the compaction whose
 * boundary follows it. Idempotent; returns nothing (callers count from the rows).
 */
export async function linkRawBodies(
  db: Db,
  sessionIds: Iterable<string>,
  ctx: DocContext,
): Promise<void> {
  const roots = [...new Set([...sessionIds].map(rootOf))];
  for (const root of roots) {
    const any = await sql<{ n: number }>`SELECT 1 AS n FROM raw_bodies
      WHERE session_id = ${root} AND status != 'pruned'
        AND (link_session_id IS NULL
             -- a compact call whose response came after it was linked: which call gave the
             -- summary is to be decided again
             OR (query_source = 'compact' AND summary_call IS NULL))
      LIMIT 1`.execute(db);
    if (any.rows.length === 0) continue;
    await sql`UPDATE raw_bodies SET (link_session_id, step_seq) = (
        SELECT s.session_id, s.seq FROM steps s
        WHERE s.native_request_id = raw_bodies.message_id
          AND (s.session_id = raw_bodies.session_id
               OR s.session_id LIKE raw_bodies.session_id || '/agent-%')
        ORDER BY s.session_id, s.seq LIMIT 1)
      WHERE session_id = ${root} AND link_session_id IS NULL AND message_id IS NOT NULL
        AND query_source != 'compact' AND status != 'pruned'`.execute(db);
    // Compaction calls: the transcript does not carry their request id, so they are paired by
    // time (`pairCompactBodies`: the last body at or before each boundary; a little after it
    // only for a compaction that has none).
    const bodies = await sql<{ id: number; at: number }>`SELECT id, at FROM raw_bodies
      WHERE session_id = ${root} AND query_source = 'compact' AND status != 'pruned'
      ORDER BY at, id`.execute(db);
    if (bodies.rows.length === 0) continue;
    const found = await sql<{ session_id: string; seq: number; at: number | null }>`
      SELECT session_id, seq, at FROM compactions
      WHERE session_id = ${root} OR session_id LIKE ${`${root}/agent-%`}
      ORDER BY at, seq`.execute(db);
    const comps = found.rows.filter((c): c is typeof c & { at: number } => c.at !== null);
    const pairs = pairCompactBodies(comps, bodies.rows);
    // Which call of a group produced the summary is decided once and kept (`summary_call`:
    // null until a body was looked at, and again when its response arrives later), so the
    // responses are not read at every link, and the answer outlives them (expiry) and the
    // links (a rebuild, a derived reset).
    const marks = await sql<{ id: number; summary: number | null; readable: number }>`
      SELECT id, summary_call AS summary,
             (status NOT IN ('expired', 'pruned') AND response_blob_id IS NOT NULL) AS readable
      FROM raw_bodies
      WHERE session_id = ${root} AND query_source = 'compact'`.execute(db);
    const mark = new Map(marks.rows.map((m) => [m.id, m]));
    await sql`UPDATE raw_bodies SET link_session_id = NULL, compaction_seq = NULL
      WHERE session_id = ${root} AND query_source = 'compact'`.execute(db);
    for (const [i, ids] of pairs) {
      const c = comps[i];
      if (!c) continue;
      const decided = ids.filter((id) => mark.get(id)?.summary === 1);
      const chosen = decided.length === 1 ? (decided[0] as number) : null;
      // The choice is made again only when there is none, or when a call of the group was
      // not weighed yet (its response came since) AND the chosen call's response can still be
      // read, so that the two can be compared. A chosen call whose content is gone (expired)
      // stays the summary call: a response that arrives later cannot be measured against it.
      const undecided = ids.some((id) => (mark.get(id)?.summary ?? null) === null);
      const keep = chosen !== null && (!undecided || mark.get(chosen)?.readable !== 1);
      const summary = keep ? chosen : await summaryCallOf(db, c.session_id, c.seq, ids);
      await sql`UPDATE raw_bodies SET link_session_id = ${c.session_id}, compaction_seq = ${c.seq},
          summary_call = (id = ${summary})
        WHERE id IN (${sql.join(ids)})`.execute(db);
    }
    // The prompt of a compaction's summary call is searchable while it is linked (design.md
    // §4.4, §5.3).
    await indexPrompts(
      db,
      bodies.rows.map((b) => b.id),
      ctx,
    );
  }
}

/**
 * Which of a compaction's calls produced its summary (`pickSummaryCall`): the one whose
 * response text is in the transcript's summary record. Reads the responses only when there
 * is more than one call.
 */
async function summaryCallOf(
  db: Db,
  sessionId: string,
  seq: number,
  ids: readonly number[],
): Promise<number> {
  if (ids.length === 1) return ids[0] as number;
  const s = await sql<{ text: string | null; codec: number | null; data: Uint8Array | null }>`
    SELECT b.text AS text, bl.codec AS codec, bl.data AS data
    FROM compactions k JOIN content_blocks b ON b.id = k.summary_block_id
    LEFT JOIN blobs bl ON bl.id = b.blob_id
    WHERE k.session_id = ${sessionId} AND k.seq = ${seq}`.execute(db);
  const row = s.rows[0];
  const summary = row
    ? row.data !== null && row.codec !== null
      ? new TextDecoder().decode(decode(row.codec, row.data))
      : row.text
    : null;
  const calls: { id: number; text: string | null }[] = [];
  for (const id of ids) {
    // A response too large to be a summary is not read at all.
    const r = await sql<{ codec: number; data: Uint8Array }>`SELECT bl.codec, bl.data
      FROM raw_bodies b JOIN blobs bl ON bl.id = b.response_blob_id
      WHERE b.id = ${id} AND b.response_bytes <= ${SUMMARY_RESPONSE_MAX_BYTES}`.execute(db);
    const blob = r.rows[0];
    let text: string | null = null;
    if (blob) {
      try {
        text = rawResponseText(JSON.parse(new TextDecoder().decode(decode(blob.codec, blob.data))));
      } catch {
        text = null;
      }
    }
    calls.push({ id, text });
  }
  return pickSummaryCall(calls, summary) ?? (ids.at(-1) as number);
}

/** Clears the links of a session's bodies (its rows are about to be rebuilt) or of all. */
export async function unlinkRawBodies(db: Db, sessionId?: string): Promise<void> {
  // Their compaction prompts leave the search index with the link.
  const docs = await sql<{ id: number }>`SELECT id FROM raw_bodies
    WHERE compaction_seq IS NOT NULL
      AND ${sessionId === undefined ? sql`link_session_id IS NOT NULL` : sql`link_session_id = ${sessionId}`}`.execute(
    db,
  );
  await deletePromptDocs(
    db,
    docs.rows.map((r) => r.id),
  );
  if (sessionId === undefined) {
    await sql`UPDATE raw_bodies SET link_session_id = NULL, step_seq = NULL, compaction_seq = NULL
      WHERE link_session_id IS NOT NULL`.execute(db);
    return;
  }
  await sql`UPDATE raw_bodies SET link_session_id = NULL, step_seq = NULL, compaction_seq = NULL
    WHERE link_session_id = ${sessionId}`.execute(db);
}

/** Inside the caller's write transaction. */
export async function commitRawBodies(
  db: Db,
  batch: RawBodyBatch,
  now: number,
  ctx: DocContext,
): Promise<{ linked: number }> {
  // A blob is stored when a row that is written references it, not before: a body that stays
  // as it is (its content was dropped for good) leaves nothing behind in the blob store.
  const pending = new Map(batch.blobs.map((b) => [b.hash, b]));
  const blobIds = new Map<string, number>();
  const blobId = async (hash: string | undefined): Promise<number | null> => {
    if (hash === undefined) return null;
    const known = blobIds.get(hash);
    if (known !== undefined) return known;
    const mine = pending.get(hash);
    let id: number | undefined;
    if (mine) id = await putBlob(db, hexToBytes(mine.hash), mine.bytes, mine.mediaType, now);
    else {
      const r = await sql<{
        id: number;
      }>`SELECT id FROM blobs WHERE hash = ${hexToBytes(hash)}`.execute(db);
      id = r.rows[0]?.id;
    }
    if (id === undefined) throw new Error(`raw body references an unknown blob ${hash}`);
    blobIds.set(hash, id);
    return id;
  };
  const ids: number[] = [];
  for (const b of batch.bodies) {
    // A body whose content was dropped (past its age, or with its pruned session) stays so.
    const prior = await sql<{ id: number; status: string }>`SELECT id, status FROM raw_bodies
      WHERE dir_id = ${batch.dirId} AND request_id = ${b.requestId}`.execute(db);
    const was = prior.rows[0];
    // (`rebuild --raw-bodies` may bring an expired body back: its files are still there.)
    if (was && (was.status === 'pruned' || (was.status === 'expired' && !batch.restore))) {
      ids.push(was.id);
      continue;
    }
    // An expired body has no content to point at (whatever the row still names).
    const gone = b.status === 'expired';
    const response = gone ? null : await blobId(b.responseHash);
    const prompt = await blobId(b.promptHash);
    await sql`INSERT INTO raw_bodies(
        dir_id, session_id, request_id, message_id, message_uuid, query_source, model, at, age_at,
        index_line, request_file, response_file, status, attempts, files_sig, thread_type,
        prev_message_id, params, extra, cache_marks, layout, request_bytes, response_bytes,
        response_content_bytes, response_blob_id, prompt_blob_id, prompt_bytes)
      VALUES (${batch.dirId}, ${b.sessionId}, ${b.requestId}, ${b.messageId ?? null},
        ${b.messageUuid ?? null}, ${b.querySource}, ${b.model ?? null}, ${b.at}, ${b.ageAt},
        ${b.indexLine}, ${b.requestFile ?? null}, ${b.responseFile ?? null}, ${b.status},
        ${b.attempts}, ${b.filesSig ?? null}, ${b.thread?.type ?? null},
        ${b.thread?.previousMessageId ?? null}, ${gone ? null : (b.params ?? null)},
        ${b.extra ?? null}, ${gone ? null : (b.cacheMarks ?? null)},
        ${gone ? null : (b.layout ?? null)}, ${b.requestBytes ?? null},
        ${b.responseBytes ?? null}, ${b.responseContentBytes ?? null}, ${response}, ${prompt},
        ${b.promptBytes ?? null})
      ON CONFLICT(dir_id, request_id) DO UPDATE SET
        session_id = excluded.session_id, message_id = excluded.message_id,
        message_uuid = excluded.message_uuid, query_source = excluded.query_source,
        model = excluded.model, index_line = excluded.index_line,
        request_file = excluded.request_file, response_file = excluded.response_file,
        attempts = excluded.attempts, files_sig = excluded.files_sig,
        -- A line without a timestamp keeps the time it was first seen; a call counts from the
        -- earliest time known for it.
        at = CASE WHEN ${b.atMissing ? 1 : 0} = 1 THEN raw_bodies.at ELSE excluded.at END,
        age_at = min(raw_bodies.age_at, excluded.age_at),
        -- What is stored is not given up for a later, poorer look at the same call (the files
        -- were cleaned, or the call is past the retention now).
        status = CASE WHEN raw_bodies.status = 'ok' AND excluded.status != 'expired'
                      THEN 'ok' ELSE excluded.status END,
        -- (An expired row is only ever replaced by a restore, which brings content.)
        thread_type = coalesce(excluded.thread_type, raw_bodies.thread_type),
        prev_message_id = coalesce(excluded.prev_message_id, raw_bodies.prev_message_id),
        params = CASE WHEN excluded.status = 'expired' THEN NULL
                 ELSE coalesce(excluded.params, raw_bodies.params) END,
        extra = coalesce(excluded.extra, raw_bodies.extra),
        cache_marks = CASE WHEN excluded.status = 'expired' THEN NULL
                      WHEN excluded.params IS NOT NULL THEN excluded.cache_marks
                      ELSE raw_bodies.cache_marks END,
        layout = CASE WHEN excluded.status = 'expired' THEN NULL
                 ELSE coalesce(excluded.layout, raw_bodies.layout) END,
        request_bytes = coalesce(excluded.request_bytes, raw_bodies.request_bytes),
        response_bytes = coalesce(excluded.response_bytes, raw_bodies.response_bytes),
        response_content_bytes =
          coalesce(excluded.response_content_bytes, raw_bodies.response_content_bytes),
        -- A response that was not there before may change which call is the summary call.
        summary_call = CASE WHEN raw_bodies.response_blob_id IS NULL
                             AND excluded.response_blob_id IS NOT NULL
                       THEN NULL ELSE raw_bodies.summary_call END,
        response_blob_id = CASE WHEN excluded.status = 'expired' THEN NULL
                           ELSE coalesce(excluded.response_blob_id, raw_bodies.response_blob_id) END,
        prompt_blob_id = coalesce(excluded.prompt_blob_id, raw_bodies.prompt_blob_id),
        prompt_bytes = coalesce(excluded.prompt_bytes, raw_bodies.prompt_bytes)`.execute(db);
    const row = await sql<{ id: number }>`SELECT id FROM raw_bodies
      WHERE dir_id = ${batch.dirId} AND request_id = ${b.requestId}`.execute(db);
    const id = (row.rows[0] as { id: number }).id;
    ids.push(id);
    if (b.status === 'expired') {
      await sql`DELETE FROM raw_body_parts WHERE body_id = ${id}`.execute(db);
    } else if (b.parts) {
      await sql`DELETE FROM raw_body_parts WHERE body_id = ${id}`.execute(db);
      for (const [ord, p] of b.parts.entries()) {
        await sql`INSERT INTO raw_body_parts(body_id, ord, kind, role, name, blob_id, bytes)
          VALUES (${id}, ${ord}, ${p.kind}, ${p.role ?? null}, ${p.name ?? null},
            ${await blobId(p.hash)}, ${p.bytes})`.execute(db);
      }
    }
  }
  const c = batch.checkpoint;
  if (c || batch.badLines) {
    await sql`UPDATE raw_body_dirs SET
        dev = ${c?.dev === undefined ? sql`dev` : c.dev},
        ino = ${c?.ino === undefined ? sql`ino` : c.ino},
        size = ${c?.size === undefined ? sql`size` : c.size},
        mtime_ms = ${c?.mtimeMs === undefined ? sql`mtime_ms` : c.mtimeMs},
        head_hash = ${c?.headHash === undefined ? sql`head_hash` : c.headHash === null ? null : hexToBytes(c.headHash)},
        committed_offset = ${c?.committedOffset === undefined ? sql`committed_offset` : c.committedOffset},
        committed_line = ${c?.committedLine === undefined ? sql`committed_line` : c.committedLine},
        given_up_mtime = ${c?.givenUpDirMtime === undefined ? sql`given_up_mtime` : c.givenUpDirMtime},
        sweep_mtime = ${c?.sweepDirMtime === undefined ? sql`sweep_mtime` : c.sweepDirMtime},
        sweep_after = ${c?.sweepAfter === undefined ? sql`sweep_after` : c.sweepAfter},
        bad_lines = bad_lines + ${batch.badLines ?? 0}
      WHERE id = ${batch.dirId}`.execute(db);
  }
  await linkRawBodies(
    db,
    batch.bodies.map((b) => b.sessionId),
    ctx,
  );
  if (ids.length === 0) return { linked: 0 };
  // A prompt that arrived for a body already linked (its file came late) is indexed here.
  await indexPrompts(db, ids, ctx);
  const linked = await sql<{ n: number }>`SELECT count(*) AS n FROM raw_bodies
    WHERE id IN (${sql.join(ids)}) AND link_session_id IS NOT NULL`.execute(db);
  return { linked: Number(linked.rows[0]?.n ?? 0) };
}

const WAITING = {
  pending: sql`status = 'pending'`,
  missing: sql`status IN ('request_missing', 'response_missing')`,
  restorable: sql`status IN ('request_missing', 'response_missing', 'expired')`,
} as const;

export async function listPendingRawBodies(
  db: Db,
  dirId: number,
  opts: { which?: keyof typeof WAITING; afterRowId?: number; limit?: number } = {},
): Promise<RawBodyPending[]> {
  const r = await sql<{
    id: number;
    request_id: string;
    session_id: string;
    message_id: string | null;
    message_uuid: string | null;
    query_source: string;
    model: string | null;
    at: number;
    age_at: number;
    index_line: number;
    request_file: string | null;
    response_file: string | null;
    status: RawBodyPending['status'];
    attempts: number;
    files_sig: string | null;
  }>`SELECT id, request_id, session_id, message_id, message_uuid, query_source, model, at, age_at,
      index_line, request_file, response_file, status, attempts, files_sig
    FROM raw_bodies
    WHERE dir_id = ${dirId} AND ${WAITING[opts.which ?? 'pending']}
      AND id > ${opts.afterRowId ?? 0}
    ORDER BY id LIMIT ${opts.limit ?? -1}`.execute(db);
  return r.rows.map((x) => ({
    rowId: x.id,
    requestId: x.request_id,
    sessionId: x.session_id as RawBodyPending['sessionId'],
    querySource: x.query_source,
    at: x.at,
    ageAt: x.age_at,
    indexLine: x.index_line,
    status: x.status,
    attempts: x.attempts,
    ...(x.files_sig !== null ? { filesSig: x.files_sig } : {}),
    ...(x.message_id !== null ? { messageId: x.message_id } : {}),
    ...(x.message_uuid !== null ? { messageUuid: x.message_uuid } : {}),
    ...(x.model !== null ? { model: x.model } : {}),
    ...(x.request_file !== null ? { requestFile: x.request_file } : {}),
    ...(x.response_file !== null ? { responseFile: x.response_file } : {}),
  }));
}

const CHUNK = 500;

/** The status of the bodies of `dirId` with these request ids (those that exist). */
export async function rawBodyStatuses(
  db: Db,
  dirId: number,
  requestIds: readonly string[],
): Promise<Map<string, RawBodyStatus>> {
  const out = new Map<string, RawBodyStatus>();
  for (let i = 0; i < requestIds.length; i += CHUNK) {
    const r = await sql<{ request_id: string; status: RawBodyStatus }>`
      SELECT request_id, status FROM raw_bodies
      WHERE dir_id = ${dirId} AND request_id IN (${sql.join(requestIds.slice(i, i + CHUNK))})`.execute(
      db,
    );
    for (const x of r.rows) out.set(x.request_id, x.status);
  }
  return out;
}

/** Deletes those of the blobs `ids` that no row references any more; returns how many. */
async function sweepBlobs(db: Db, ids: readonly number[]): Promise<number> {
  const free = sql.join(
    BLOB_REFS.map(
      ([t, c]) => sql`NOT EXISTS (SELECT 1 FROM ${sql.table(t)} WHERE ${sql.ref(c)} = blobs.id)`,
    ),
    sql` AND `,
  );
  let n = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql`DELETE FROM blobs
      WHERE id IN (${sql.join(ids.slice(i, i + CHUNK))}) AND ${free}`.execute(db);
    n += Number(r.numAffectedRows ?? 0);
  }
  return n;
}

/**
 * Drops the content of the bodies matching `where` (SQL over `raw_bodies`, no alias; it must
 * stop matching once the row has `status`): their pieces, response, parameters. The rows and
 * their counts stay. `expired` keeps the compaction prompt (what was derived from the body);
 * `pruned` (the session's content is going) drops it too, with the links and the search doc.
 * `sweep`: also delete the blobs this leaves unreferenced (only those: no full sweep).
 * `dryRun` only counts, the blobs included.
 */
export async function dropRawBodyContent(
  db: Db,
  where: RawBuilder<unknown>,
  opts: { status: 'expired' | 'pruned'; dryRun?: boolean; sweep?: boolean },
): Promise<RawBodyExpiry> {
  const n = await sql<{ n: number }>`SELECT count(*) AS n FROM raw_bodies WHERE ${where}`.execute(
    db,
  );
  const expired = Number(n.rows[0]?.n ?? 0);
  if (expired === 0) return { expired: 0, blobsRemoved: 0 };
  const dying = sql`SELECT id FROM raw_bodies WHERE ${where}`;
  const prompt = opts.status === 'pruned';
  const candidates = sql`SELECT blob_id AS id FROM raw_body_parts WHERE body_id IN (${dying})
    UNION SELECT response_blob_id FROM raw_bodies
      WHERE (${where}) AND response_blob_id IS NOT NULL
    ${
      prompt
        ? sql`UNION SELECT prompt_blob_id FROM raw_bodies
              WHERE (${where}) AND prompt_blob_id IS NOT NULL`
        : sql``
    }`;
  if (opts.dryRun) {
    // Blobs only these bodies reference: no other body's piece, response or prompt, no row
    // of any other table.
    const others = BLOB_REFS.filter(([t]) => !t.startsWith('raw_bod')).map(
      ([t, c]) => sql`NOT EXISTS (SELECT 1 FROM ${sql.table(t)} WHERE ${sql.ref(c)} = c.id)`,
    );
    const r = await sql<{ n: number }>`SELECT count(*) AS n FROM (${candidates}) c
      WHERE ${sql.join(others, sql` AND `)}
        AND NOT EXISTS (SELECT 1 FROM raw_body_parts p
                        WHERE p.blob_id = c.id AND p.body_id NOT IN (${dying}))
        AND NOT EXISTS (SELECT 1 FROM raw_bodies r
                        WHERE r.response_blob_id = c.id AND r.id NOT IN (${dying}))
        AND NOT EXISTS (SELECT 1 FROM raw_bodies r WHERE r.prompt_blob_id = c.id
                        ${prompt ? sql`AND r.id NOT IN (${dying})` : sql``})`.execute(db);
    return { expired, blobsRemoved: Number(r.rows[0]?.n ?? 0) };
  }
  const blobs = opts.sweep
    ? (await sql<{ id: number }>`${candidates}`.execute(db)).rows.map((r) => r.id)
    : [];
  if (prompt) {
    const docs = await sql<{ id: number }>`SELECT id FROM raw_bodies
      WHERE (${where}) AND compaction_seq IS NOT NULL`.execute(db);
    await deletePromptDocs(
      db,
      docs.rows.map((r) => r.id),
    );
  }
  await sql`DELETE FROM raw_body_parts WHERE body_id IN (${dying})`.execute(db);
  await sql`UPDATE raw_bodies SET status = ${opts.status}, response_blob_id = NULL, params = NULL,
      cache_marks = NULL, layout = NULL
      ${
        prompt
          ? sql`, prompt_blob_id = NULL, prompt_bytes = NULL, link_session_id = NULL,
                step_seq = NULL, compaction_seq = NULL, summary_call = NULL`
          : sql``
      }
    WHERE ${where}`.execute(db);
  return { expired, blobsRemoved: opts.sweep ? await sweepBlobs(db, blobs) : 0 };
}

/** Bodies that still have content and count from before `cutoff`. */
const pastAge = (cutoff: number): RawBuilder<unknown> =>
  sql`age_at < ${cutoff} AND status NOT IN ('expired', 'pruned')`;

/** How many bodies an expiry at `cutoff` would drop (an index lookup: asked at every scan). */
export async function countExpirableRawBodies(db: Db, cutoff: number): Promise<number> {
  const r = await sql<{ n: number }>`SELECT count(*) AS n FROM raw_bodies
    WHERE ${pastAge(cutoff)}`.execute(db);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Drops the content of bodies that count from before `cutoff` and the blobs only they
 * referenced (design.md §5.6); what dropped something is remembered for `doctor` and the
 * setup page. `dryRun` only counts. Inside the caller's write transaction otherwise.
 */
export async function expireRawBodies(
  db: Db,
  cutoff: number,
  now: number,
  dryRun: boolean,
): Promise<RawBodyExpiry> {
  const r = await dropRawBodyContent(db, pastAge(cutoff), {
    status: 'expired',
    dryRun,
    sweep: true,
  });
  if (!dryRun && r.expired > 0) {
    const value = JSON.stringify({ at: now, bodies: r.expired });
    await sql`INSERT INTO app_state(key, value) VALUES (${RAW_BODIES_EXPIRY_KEY}, ${value})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`.execute(db);
  }
  return r;
}

/**
 * The bodies of sessions that are being pruned go with the sessions' content (design.md
 * §5.6). The caller sweeps the blobs.
 */
export async function pruneRawBodies(db: Db, sessionIds: readonly string[]): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const ids = sql.join([...sessionIds]);
  const r = await dropRawBodyContent(
    db,
    sql`(session_id IN (${ids}) OR link_session_id IN (${ids})) AND status != 'pruned'`,
    { status: 'pruned' },
  );
  return r.expired;
}

/** The blobs the bodies of these sessions reference (for the size estimate of a prune). */
export function rawBodyBlobRefs(ids: RawBuilder<unknown>): RawBuilder<unknown> {
  const mine = sql`SELECT id FROM raw_bodies
    WHERE session_id IN (${ids}) OR link_session_id IN (${ids})`;
  return sql`SELECT blob_id FROM raw_body_parts WHERE body_id IN (${mine})
    UNION SELECT response_blob_id FROM raw_bodies
      WHERE id IN (${mine}) AND response_blob_id IS NOT NULL
    UNION SELECT prompt_blob_id FROM raw_bodies
      WHERE id IN (${mine}) AND prompt_blob_id IS NOT NULL`;
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

interface BodyRow {
  id: number;
  session_id: string;
  request_id: string;
  message_id: string | null;
  query_source: string;
  model: string | null;
  at: number;
  status: string;
  thread_type: string | null;
  prev_message_id: string | null;
  params: string | null;
  cache_marks: string | null;
  layout: string | null;
  request_bytes: number | null;
  response_bytes: number | null;
  response_content_bytes: number | null;
  summary_call: number | null;
  compaction_seq: number | null;
  response_hash: Uint8Array | null;
  prompt_hash: Uint8Array | null;
  prompt_bytes: number | null;
}

const BODY_COLUMNS = sql`b.id, b.session_id, b.request_id, b.message_id, b.query_source, b.model,
  b.at, b.status, b.thread_type, b.prev_message_id, b.params, b.cache_marks, b.layout, b.request_bytes, b.response_bytes,
  b.response_content_bytes, b.summary_call, b.compaction_seq,
  (SELECT hash FROM blobs WHERE id = b.response_blob_id) AS response_hash,
  (SELECT hash FROM blobs WHERE id = b.prompt_blob_id) AS prompt_hash, b.prompt_bytes`;

async function findBody(db: Db, t: RawBodyTarget): Promise<BodyRow | null> {
  const r =
    'stepSeq' in t
      ? await sql<BodyRow>`SELECT ${BODY_COLUMNS} FROM raw_bodies b
          WHERE b.link_session_id = ${t.sessionId} AND b.step_seq = ${t.stepSeq}
          ORDER BY b.at DESC LIMIT 1`.execute(db)
      : // A compaction's call that produced its summary, or the one asked for.
        await sql<BodyRow>`SELECT ${BODY_COLUMNS} FROM raw_bodies b
          WHERE b.link_session_id = ${t.sessionId} AND b.compaction_seq = ${t.compactionSeq}
            ${t.requestId === undefined ? sql`` : sql`AND b.request_id = ${t.requestId}`}
          ORDER BY b.summary_call DESC, b.at DESC LIMIT 1`.execute(db);
  return r.rows[0] ?? null;
}

interface PartRow {
  kind: RawBodyPart['kind'];
  role: string | null;
  name: string | null;
  bytes: number;
  hash: Uint8Array;
}

async function partsOf(db: Db, bodyId: number): Promise<PartRow[]> {
  const r = await sql<PartRow>`SELECT p.kind, p.role, p.name, p.bytes, bl.hash
    FROM raw_body_parts p JOIN blobs bl ON bl.id = p.blob_id
    WHERE p.body_id = ${bodyId} ORDER BY p.ord`.execute(db);
  return r.rows;
}

async function blobText(db: Db, hash: Uint8Array): Promise<string | null> {
  const r = await sql<{ codec: number; data: Uint8Array }>`SELECT codec, data FROM blobs
    WHERE hash = ${hash}`.execute(db);
  const row = r.rows[0];
  return row ? new TextDecoder().decode(decode(row.codec, row.data)) : null;
}

/**
 * What the model was sent for body `b`, from the bodies themselves: its own messages, and for
 * a `continue` request those of the requests before it in the thread plus one response each.
 */
async function exactContext(db: Db, b: BodyRow, parts: PartRow[]): Promise<RawBody['exact']> {
  const sum = (ps: PartRow[], kind: string) =>
    ps.filter((p) => p.kind === kind).reduce((n, p) => n + p.bytes, 0);
  let messages = parts.filter((p) => p.kind === 'message').length;
  let messageBytes = sum(parts, 'message');
  let priorResponseBytes = 0;
  let systemBytes = sum(parts, 'system');
  let tools = parts.filter((p) => p.kind === 'tool').length;
  let toolBytes = sum(parts, 'tool');
  let complete = true;
  let cur = b;
  for (let i = 0; cur.thread_type === 'continue'; i++) {
    if (cur.prev_message_id === null || i >= THREAD_WALK_MAX) {
      complete = false;
      break;
    }
    const r = await sql<BodyRow>`SELECT ${BODY_COLUMNS} FROM raw_bodies b
      WHERE b.session_id = ${cur.session_id} AND b.message_id = ${cur.prev_message_id}
      LIMIT 1`.execute(db);
    const prev = r.rows[0];
    if (
      !prev ||
      prev.status === 'expired' ||
      prev.status === 'pruned' ||
      prev.request_bytes === null
    ) {
      complete = false;
      break;
    }
    const ps = await partsOf(db, prev.id);
    // The request before, and the response it got (one assistant message).
    // Of the response only its content blocks are in the thread (not the envelope, not the
    // usage); a response that has none to measure (not the shape known) counts whole.
    const answer = prev.response_content_bytes ?? prev.response_bytes ?? 0;
    messages += ps.filter((p) => p.kind === 'message').length + 1;
    messageBytes += sum(ps, 'message') + answer;
    priorResponseBytes += answer;
    // A `continue` request repeats neither the system prompt nor the tools: they are the
    // thread's, i.e. those of the request that created it.
    if (ps.some((p) => p.kind === 'tool')) {
      tools = ps.filter((p) => p.kind === 'tool').length;
      toolBytes = sum(ps, 'tool');
    }
    systemBytes += sum(ps, 'system');
    cur = prev;
  }
  return {
    messages,
    messageBytes,
    priorResponseBytes,
    systemBytes,
    tools,
    toolBytes,
    complete,
  };
}

export async function getRawBody(db: Db, t: RawBodyTarget): Promise<RawBodyResponse> {
  const b = await findBody(db, t);
  if (!b) {
    // The bodies of a pruned session went with its content. That is still the reason when
    // the session was imported again since: its steps are back, the bodies are not (they are
    // found by what they were captured for: the step's message id, the session's compact calls).
    const s = await sql<{ status: string }>`SELECT status FROM sessions
      WHERE id = ${t.sessionId}`.execute(db);
    if (s.rows[0]?.status === 'pruned') return { body: null, absent: 'pruned' };
    const root = rootOf(t.sessionId);
    const gone =
      'stepSeq' in t
        ? await sql`SELECT 1 FROM steps st
            JOIN raw_bodies b ON b.session_id = ${root} AND b.message_id = st.native_request_id
            WHERE st.session_id = ${t.sessionId} AND st.seq = ${t.stepSeq}
              AND b.status = 'pruned' LIMIT 1`.execute(db)
        : await sql`SELECT 1 FROM raw_bodies b
            WHERE b.session_id = ${root} AND b.query_source = 'compact' AND b.status = 'pruned'
            LIMIT 1`.execute(db);
    return { body: null, absent: gone.rows.length > 0 ? 'pruned' : 'not_captured' };
  }
  const body = await bodyOf(db, b);
  return { body, ...(body.absent ? { absent: body.absent } : {}) };
}

/** Every captured call of a compaction, in time order (design.md §4.4). */
export async function getCompactionRawCalls(
  db: Db,
  sessionId: string,
  compactionSeq: number,
): Promise<RawBody[]> {
  const r = await sql<BodyRow>`SELECT ${BODY_COLUMNS} FROM raw_bodies b
    WHERE b.link_session_id = ${sessionId} AND b.compaction_seq = ${compactionSeq}
    ORDER BY b.at, b.id`.execute(db);
  const out: RawBody[] = [];
  for (const row of r.rows) out.push(await bodyOf(db, row));
  return out;
}

async function bodyOf(db: Db, b: BodyRow): Promise<RawBody> {
  const ref = (h: Uint8Array | null, size: number | null, mediaType: string): BlobRef | null =>
    h ? { hash: bytesToHex(h) as string, size: size ?? 0, mediaType } : null;
  const body: RawBody = {
    requestId: b.request_id,
    querySource: b.query_source,
    at: b.at,
    ...(b.message_id !== null ? { messageId: b.message_id } : {}),
    ...(b.model !== null ? { model: b.model } : {}),
    ...(b.thread_type !== null
      ? {
          thread: {
            type: b.thread_type,
            ...(b.prev_message_id !== null ? { previousMessageId: b.prev_message_id } : {}),
          },
        }
      : {}),
    ...(b.compaction_seq !== null ? { summaryCall: b.summary_call === 1 } : {}),
  };
  const prompt = ref(b.prompt_hash, b.prompt_bytes, 'text/plain');
  if (prompt && b.prompt_hash) {
    const text = (await blobText(db, b.prompt_hash)) ?? '';
    body.prompt = {
      bytes: b.prompt_bytes ?? 0,
      blob: prompt,
      preview: text.slice(0, PREVIEW_CHARS),
    };
  }
  if (b.status === 'expired' || b.status === 'pruned') return { ...body, absent: b.status };
  // A request may have no piece at all (`messages: []`): what says it was read is its size.
  if (b.request_bytes !== null) {
    const parts = await partsOf(db, b.id);
    let params: unknown = {};
    try {
      params = b.params === null ? {} : parseJsonExact(b.params);
    } catch {
      params = {};
    }
    body.request = {
      bytes: b.request_bytes,
      params,
      parts: parts.map((p) => ({
        kind: p.kind,
        bytes: p.bytes,
        blob: { hash: bytesToHex(p.hash) as string, size: p.bytes, mediaType: JSON_TYPE },
        ...(p.role !== null ? { role: p.role } : {}),
        ...(p.name !== null ? { name: p.name } : {}),
      })),
    };
    const exact = await exactContext(db, b, parts);
    if (exact) body.exact = exact;
  }
  const response = ref(b.response_hash, b.response_bytes, JSON_TYPE);
  if (response && b.response_bytes !== null)
    body.response = { bytes: b.response_bytes, blob: response };
  // A file the index named is not there: still waited for, or given up.
  if (!body.request || !body.response)
    body.absent = b.status === 'pending' ? 'pending' : 'file_removed';
  return body;
}

export async function getRawBodyJson(
  db: Db,
  t: RawBodyTarget,
  which: 'request' | 'response',
): Promise<unknown | null> {
  const b = await findBody(db, t);
  if (!b || b.status === 'expired' || b.status === 'pruned') return null;
  // Numbers JavaScript cannot hold keep their text (`parseJsonExact`), all the way out.
  const parse = (text: string | null): unknown => {
    if (text === null) return null;
    try {
      return parseJsonExact(text);
    } catch {
      return text;
    }
  };
  if (which === 'response') {
    return b.response_hash ? parse(await blobText(db, b.response_hash)) : null;
  }
  if (b.request_bytes === null) return null;
  const parts = await partsOf(db, b.id);
  const values: { kind: RawBodyPart['kind']; value: unknown }[] = [];
  for (const p of parts) values.push({ kind: p.kind, value: parse(await blobText(db, p.hash)) });
  const params = parse(b.params);
  const layout = parse(b.layout) as RawRequestLayout | null;
  const marks = parse(b.cache_marks);
  // The cache markers were taken out of the pieces (they move with every request): back in,
  // and every key where the request had it.
  return joinRawRequest({
    params:
      params !== null && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {},
    layout:
      layout !== null && Array.isArray(layout.keys) && Array.isArray(layout.pieces) ? layout : null,
    parts: values,
    cacheMarks: Array.isArray(marks) ? (marks as RawCacheMark[]) : [],
  });
}

export async function getRawBodyStats(db: Db): Promise<RawBodyStats> {
  const dirs = await sql<{ lines: number | null; bad: number | null }>`
    SELECT sum(committed_line) AS lines, sum(bad_lines) AS bad FROM raw_body_dirs`.execute(db);
  const c = await sql<{
    linked: number | null;
    unlinked: number | null;
    expired: number | null;
    pruned: number | null;
    missing: number | null;
    pending: number | null;
    first: number | null;
    last: number | null;
  }>`SELECT
      sum(status IN ('ok') AND link_session_id IS NOT NULL) AS linked,
      sum(status IN ('ok') AND link_session_id IS NULL) AS unlinked,
      sum(status = 'expired') AS expired,
      sum(status = 'pruned') AS pruned,
      sum(status IN ('request_missing', 'response_missing')) AS missing,
      sum(status = 'pending') AS pending,
      min(age_at) AS first,
      max(age_at) AS last
    FROM raw_bodies`.execute(db);
  const stored = await sql<{ n: number | null }>`SELECT sum(length(data)) AS n FROM blobs
    WHERE id IN (SELECT blob_id FROM raw_body_parts
                 UNION SELECT response_blob_id FROM raw_bodies WHERE response_blob_id IS NOT NULL
                 UNION SELECT prompt_blob_id FROM raw_bodies WHERE prompt_blob_id IS NOT NULL)`.execute(
    db,
  );
  const names = await sql<{ f: string }>`SELECT request_file AS f FROM raw_bodies
      WHERE request_file IS NOT NULL
    UNION SELECT response_file FROM raw_bodies WHERE response_file IS NOT NULL`.execute(db);
  const e = await sql<{ value: string }>`SELECT value FROM app_state
    WHERE key = ${RAW_BODIES_EXPIRY_KEY}`.execute(db);
  let lastExpiry: RawBodyStats['lastExpiry'] = null;
  try {
    const v = e.rows[0]
      ? (JSON.parse(e.rows[0].value) as { at?: unknown; bodies?: unknown })
      : null;
    if (v && typeof v.at === 'number' && typeof v.bodies === 'number')
      lastExpiry = { at: v.at, bodies: v.bodies };
  } catch {
    lastExpiry = null;
  }
  const x = c.rows[0];
  return {
    indexLines: Number(dirs.rows[0]?.lines ?? 0),
    badLines: Number(dirs.rows[0]?.bad ?? 0),
    linked: Number(x?.linked ?? 0),
    unlinked: Number(x?.unlinked ?? 0),
    expired: Number(x?.expired ?? 0),
    pruned: Number(x?.pruned ?? 0),
    missing: Number(x?.missing ?? 0),
    pending: Number(x?.pending ?? 0),
    firstAt: x?.first ?? null,
    lastAt: x?.last ?? null,
    lastExpiry,
    storedBytes: Number(stored.rows[0]?.n ?? 0),
    fileNames: names.rows.map((r) => r.f),
  };
}
