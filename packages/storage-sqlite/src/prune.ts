/**
 * Retention (design.md §5.6). Session trees (a root session and its subagents) whose latest
 * event is older than the policy — or, while the database uses more than `maxDbBytes`, the
 * oldest remaining trees — lose their large content: blob references, search docs and the raw
 * archive of their files. Structure and stats stay; the sessions become `pruned`. Unreferenced
 * blobs are swept and free pages released with `incremental_vacuum`. Source files are never
 * touched. Each tree batch commits in its own transaction, so a crash leaves whole trees
 * either pruned or untouched.
 *
 * A dry run only reads (doctor runs it on the read-only connection): it lists the same trees,
 * with the bytes each references as the estimate of what pruning frees.
 */
import type { AgentKind, ChangeKind, SessionId } from '@agent-observer/model';
import type { PrunedTree, PruneReport, RetentionPolicy } from '@agent-observer/storage';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { BLOB_REFS, sweepUnreferencedBlobs } from './blob-store';
import { expireRawBodies, pruneRawBodies, rawBodyBlobRefs } from './raw-bodies';
import { summaryFromRow } from './rows';
import type { Database } from './schema';
import { deleteDocs, optimizeIndex, SEARCH_OPTIMIZE_KEY, TOOL_ROWID_BASE } from './search';

type Db = Kysely<Database>;
const DAY = 86_400_000;
/** Trees with an event this recent are never pruned for size. */
const SIZE_MIN_AGE_MS = DAY;
/** Trees pruned per transaction. */
const TREES_PER_TX = 25;

export interface PruneDeps {
  writeTx<T>(db: Db, fn: (conn: Db) => Promise<T>): Promise<T>;
  logChanges(
    db: Db,
    entries: { sessionId: string; kind: ChangeKind; payload: unknown }[],
    now: number,
  ): Promise<unknown>;
  trimChangeLog(db: Db): Promise<void>;
}

/** Blob reference columns of a session's own rows (request headers are shared). */
const SESSION_BLOB_REFS: readonly (readonly [string, string])[] = BLOB_REFS.filter(
  ([t]) => t !== 'request_headers' && !t.startsWith('raw_bod'),
);
/** Size pruning stops once a batch frees less than this share of `maxDbBytes`. */
const SIZE_MIN_GAIN = 0.01;

interface TreeRow {
  root: string;
  agent: string;
  last: number;
  live: number;
  open: number;
}

async function pragmaNumber(db: Db, name: string): Promise<number> {
  const r = await sql.raw<Record<string, number>>(`PRAGMA ${name}`).execute(db);
  const row = r.rows[0];
  return row ? Number(Object.values(row)[0] ?? 0) : 0;
}

/** Bytes in use: pages minus free pages. */
export async function usedBytes(db: Db): Promise<number> {
  const size = await pragmaNumber(db, 'page_size');
  return (
    ((await pragmaNumber(db, 'page_count')) - (await pragmaNumber(db, 'freelist_count'))) * size
  );
}

/** Trees that still have an unpruned session, oldest first. */
async function trees(db: Db): Promise<TreeRow[]> {
  const r = await sql<TreeRow>`
    SELECT s.root_session_id AS root,
           coalesce((SELECT agent FROM sessions WHERE id = s.root_session_id), min(s.agent)) AS agent,
           max(coalesce(s.last_event_at, s.started_at, 0)) AS last,
           sum(s.status IN ('live', 'idle')) AS live,
           sum(s.status != 'pruned') AS open
    FROM sessions s
    GROUP BY s.root_session_id
    HAVING open > 0
    ORDER BY last, root`.execute(db);
  return r.rows;
}

async function treeSessions(
  db: Db,
  roots: readonly string[],
  unprunedOnly = false,
): Promise<string[]> {
  if (roots.length === 0) return [];
  const r = await sql<{ id: string }>`SELECT id FROM sessions
    WHERE root_session_id IN (${sql.join([...roots])})
      ${unprunedOnly ? sql`AND status != 'pruned'` : sql``} ORDER BY id`.execute(db);
  return r.rows.map((x) => x.id);
}

/** Files whose every session is in `ids` (their raw archive goes with the tree). */
function ownedFiles(ids: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`SELECT file_id FROM session_files WHERE session_id IN (${ids})
    EXCEPT SELECT file_id FROM session_files WHERE session_id NOT IN (${ids})`;
}

function refsOf(ids: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql.join(
    SESSION_BLOB_REFS.map(
      ([t, c]) =>
        sql`SELECT ${sql.ref(c)} FROM ${sql.table(t)} WHERE session_id IN (${ids}) AND ${sql.ref(c)} IS NOT NULL`,
    ),
    sql` UNION `,
  );
}

/** Stored bytes of the blobs and raw chunks the sessions reference, and how many. */
async function footprint(
  db: Db,
  sessions: readonly string[],
): Promise<{ bytes: number; blobs: number; chunks: number; docs: number }> {
  if (sessions.length === 0) return { bytes: 0, blobs: 0, chunks: 0, docs: 0 };
  const ids = sql.join([...sessions]);
  const b = await sql<{ n: number; bytes: number | null }>`
    SELECT count(*) AS n, sum(length(data)) AS bytes FROM blobs
    WHERE id IN (${refsOf(ids)} UNION ${rawBodyBlobRefs(ids)})`.execute(db);
  const c = await sql<{ n: number; bytes: number | null }>`
    SELECT count(*) AS n, sum(length(data)) AS bytes FROM raw_chunks
    WHERE file_id IN (${ownedFiles(ids)})`.execute(db);
  // Docs that exist (a stored body), and their body bytes.
  const d = await sql<{ n: number; bytes: number | null }>`SELECT count(*) AS n,
      sum(length(body)) AS bytes FROM search_bodies
    WHERE rowid IN (SELECT id FROM content_blocks WHERE session_id IN (${ids}))
       OR rowid IN (SELECT id + ${TOOL_ROWID_BASE} FROM tool_calls WHERE session_id IN (${ids}))`.execute(
    db,
  );
  return {
    bytes:
      Number(b.rows[0]?.bytes ?? 0) + Number(c.rows[0]?.bytes ?? 0) + Number(d.rows[0]?.bytes ?? 0),
    blobs: Number(b.rows[0]?.n ?? 0),
    chunks: Number(c.rows[0]?.n ?? 0),
    docs: Number(d.rows[0]?.n ?? 0),
  };
}

function cutoffFor(policy: RetentionPolicy, agent: string, now: number): number {
  const days = policy.agents?.[agent as AgentKind]?.pruneAfterDays ?? policy.pruneAfterDays;
  return now - days * DAY;
}

/** Prunes the trees in one transaction; returns removed counts. */
async function pruneTrees(
  db: Db,
  roots: readonly string[],
  deps: PruneDeps,
  now: number,
): Promise<{ sessions: SessionId[]; blobs: number; chunks: number; docs: number }> {
  return deps.writeTx(db, async (tx) => {
    const sessions = await treeSessions(tx, roots);
    if (sessions.length === 0) return { sessions: [], blobs: 0, chunks: 0, docs: 0 };
    const ids = sql.join(sessions);
    // The docs actually deleted (not the rows that could have had one).
    const docs =
      (await deleteDocs(tx, 'content_blocks', sql`session_id IN (${ids})`)) +
      (await deleteDocs(tx, 'tool_calls', sql`session_id IN (${ids})`));
    // The raw API bodies of these sessions go with their content (design.md §5.6): pieces,
    // responses, compaction prompts and their search docs; the rows stay, as `pruned`.
    await pruneRawBodies(tx, sessions);
    if (docs > 0) {
      // Cleared by the merge at the end of the prune, or at the next start (`backfill`).
      await sql`INSERT OR REPLACE INTO app_state(key, value) VALUES (${SEARCH_OPTIMIZE_KEY}, '1')`.execute(
        tx,
      );
    }
    await sql`UPDATE content_blocks SET blob_id = NULL
      WHERE session_id IN (${ids}) AND blob_id IS NOT NULL`.execute(tx);
    await sql`UPDATE tool_calls SET input_blob_id = NULL, output_blob_id = NULL, extra_blob_id = NULL
      WHERE session_id IN (${ids})
        AND (input_blob_id IS NOT NULL OR output_blob_id IS NOT NULL OR extra_blob_id IS NOT NULL)`.execute(
      tx,
    );
    await sql`UPDATE hook_runs SET stdout_blob_id = NULL, stderr_blob_id = NULL
      WHERE session_id IN (${ids})
        AND (stdout_blob_id IS NOT NULL OR stderr_blob_id IS NOT NULL)`.execute(tx);
    const chunks = await sql`DELETE FROM raw_chunks WHERE file_id IN (${ownedFiles(ids)})`.execute(
      tx,
    );
    const changed = (
      await sql<{ id: string }>`UPDATE sessions SET status = 'pruned', revision = revision + 1
        WHERE id IN (${ids}) AND status != 'pruned' RETURNING id`.execute(tx)
    ).rows.map((r) => r.id);
    const entries = [];
    for (const id of changed) {
      const row = await tx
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
    await deps.logChanges(tx, entries, now);
    await deps.trimChangeLog(tx);
    const blobs = await sweepUnreferencedBlobs(tx);
    return {
      sessions: changed as SessionId[],
      blobs,
      chunks: Number(chunks.numAffectedRows ?? 0),
      docs,
    };
  });
}

export async function pruneStore(
  db: Db,
  policy: RetentionPolicy,
  clock: () => number,
  deps: PruneDeps,
): Promise<PruneReport> {
  const now = policy.now ?? clock();
  const dryRun = policy.dryRun === true;
  const bytesBefore = await usedBytes(db);
  // A tree without any timestamp counts as current (never as ancient): it is not pruned by age
  // and comes last for size.
  const all = (await trees(db))
    .map((t) => (t.last > 0 ? { ...t, undated: false } : { ...t, last: now, undated: true }))
    .sort((x, y) => x.last - y.last || (x.root < y.root ? -1 : 1));
  const picked: PrunedTree[] = [];
  const pickedRoots = new Set<string>();
  // Index bytes per search doc (the FTS5 segments in search_docs_data over the doc count), so
  // estimates include the index share of a tree; computed once, on the first pick.
  let perDoc: number | null = null;
  const docBytes = async (): Promise<number> => {
    if (perDoc === null) {
      const r = await sql<{ bytes: number | null; docs: number }>`SELECT
          (SELECT sum(length(block)) FROM search_docs_data) AS bytes,
          (SELECT count(*) FROM search_bodies) AS docs`.execute(db);
      const row = r.rows[0];
      perDoc = row && row.docs > 0 ? Number(row.bytes ?? 0) / row.docs : 0;
    }
    return perDoc;
  };
  const pick = async (t: TreeRow & { undated: boolean }, reason: PrunedTree['reason']) => {
    // node:sqlite is synchronous: a dry run (the UI's retention notice) yields to the event loop
    // between trees so requests are served meanwhile.
    if (dryRun) await new Promise<void>((r) => setImmediate(r));
    const f = await footprint(db, await treeSessions(db, [t.root]));
    f.bytes += Math.round(f.docs * (await docBytes()));
    pickedRoots.add(t.root);
    const tree: PrunedTree = {
      rootSessionId: t.root as SessionId,
      sessions: 0,
      lastEventAt: t.undated ? null : t.last,
      reason,
      bytes: f.bytes,
    };
    picked.push(tree);
    return { tree, f };
  };
  const report: PruneReport = {
    dryRun,
    prunedSessions: [],
    trees: picked,
    blobsRemoved: 0,
    rawChunksRemoved: 0,
    searchDocsRemoved: 0,
    rawBodiesExpired: 0,
    bytesBefore,
    bytesAfter: bytesBefore,
    bytesReleased: 0,
  };
  const apply = async (batch: PrunedTree[]) => {
    for (let i = 0; i < batch.length; i += TREES_PER_TX) {
      const part = batch.slice(i, i + TREES_PER_TX);
      const r = await pruneTrees(
        db,
        part.map((t) => t.rootSessionId),
        deps,
        now,
      );
      report.prunedSessions.push(...r.sessions);
      report.blobsRemoved += r.blobs;
      report.rawChunksRemoved += r.chunks;
      report.searchDocsRemoved += r.docs;
    }
  };
  const countSessions = async (batch: PrunedTree[]) => {
    for (const t of batch) t.sessions = (await treeSessions(db, [t.rootSessionId])).length;
  };

  // 0. Raw API bodies past their own (shorter) retention lose their content; the row, its
  // counts and the compaction prompt stay (design.md §5.6).
  // It also runs by itself at the end of every scan (`IngestRepository.expireRawBodies`).
  if (policy.rawBodiesMaxAgeDays !== undefined && policy.rawBodiesMaxAgeDays > 0) {
    const cutoff = now - policy.rawBodiesMaxAgeDays * DAY;
    const r = dryRun
      ? await expireRawBodies(db, cutoff, now, true)
      : await deps.writeTx(db, (tx) => expireRawBodies(tx, cutoff, now, false));
    report.rawBodiesExpired = r.expired;
    report.blobsRemoved += r.blobsRemoved;
  }

  // 1. Age.
  const byAge: PrunedTree[] = [];
  let estimate = 0;
  for (const t of all) {
    if (t.live > 0 || t.last >= cutoffFor(policy, t.agent, now)) continue;
    const { tree, f } = await pick(t, 'age');
    byAge.push(tree);
    estimate += f.bytes;
    if (dryRun) {
      report.blobsRemoved += f.blobs;
      report.rawChunksRemoved += f.chunks;
      report.searchDocsRemoved += f.docs;
    }
  }
  await countSessions(byAge);
  if (!dryRun) await apply(byAge);

  // 2. Size: oldest remaining trees until the database fits.
  let used = dryRun ? bytesBefore - estimate : await usedBytes(db);
  const rest = all.filter(
    (t) => !pickedRoots.has(t.root) && t.live === 0 && t.last < now - SIZE_MIN_AGE_MS,
  );
  // A batch that frees almost nothing means the rest is structure (kept forever): stop rather
  // than wipe every older tree for no gain.
  const minGain = policy.maxDbBytes * SIZE_MIN_GAIN;
  let idx = 0;
  while (used > policy.maxDbBytes && idx < rest.length) {
    const batch: PrunedTree[] = [];
    let need = used - policy.maxDbBytes;
    let batchBytes = 0;
    while (need > 0 && idx < rest.length && batch.length < TREES_PER_TX) {
      const { tree, f } = await pick(rest[idx++] as (typeof rest)[number], 'size');
      batchBytes += f.bytes;
      batch.push(tree);
      need -= f.bytes;
      if (dryRun) {
        report.blobsRemoved += f.blobs;
        report.rawChunksRemoved += f.chunks;
        report.searchDocsRemoved += f.docs;
        used -= f.bytes;
      }
    }
    await countSessions(batch);
    if (!dryRun) {
      await apply(batch);
      const was = used;
      used = await usedBytes(db);
      if (was - used < minGain) break;
    } else if (batchBytes < minGain) break;
  }

  if (dryRun) {
    report.prunedSessions = (
      await treeSessions(
        db,
        picked.map((t) => t.rootSessionId),
        true,
      )
    ).map((x) => x as SessionId);
    report.bytesAfter = Math.max(0, used);
    return report;
  }
  // One merge of the search index drops the tombstones of the removed docs (deletes do not
  // rewrite segments themselves: `deletemerge = 0`, migration 0009).
  if (report.searchDocsRemoved > 0) await deps.writeTx(db, optimizeIndex);
  report.bytesAfter = await usedBytes(db);
  if (picked.length > 0) {
    const size = await pragmaNumber(db, 'page_size');
    const pages = await pragmaNumber(db, 'page_count');
    // A no-op unless the database was created with auto_vacuum = INCREMENTAL (design.md §5.2).
    await sql`PRAGMA incremental_vacuum`.execute(db);
    report.bytesReleased = Math.max(0, (pages - (await pragmaNumber(db, 'page_count'))) * size);
  }
  return report;
}
