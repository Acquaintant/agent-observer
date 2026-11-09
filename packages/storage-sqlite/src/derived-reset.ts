/**
 * Store identity and the derived-layer version (design.md §5.3 / §5.4 step 6).
 *
 * `app_state.store_id` is a random id written once when the store is created (it survives every
 * migration and derived reset). `app_state.derived_schema_version` is the layout version of the
 * derived tables: a migration that changes them incompatibly bumps `DERIVED_SCHEMA_VERSION`, and
 * the next writer to migrate drops all derived rows and resets every file checkpoint, so the
 * ingest worker re-imports everything through its normal paths — from the source file where it
 * still exists, from `raw_chunks` (the startup archive rebuild) where it does not. The archive
 * layer (`sources`, `files` identity, `blobs`, `raw_chunks`) and the learned account values are
 * kept.
 */
import { randomUUID } from 'node:crypto';
import { DerivedResetBlockedError, SchemaMismatchError } from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import type { Database } from './schema';
import { SEARCH_MASK_KEY } from './search';

type Db = Kysely<Database>;

/** Bump when a migration changes the derived tables in a way old rows cannot be kept. */
export const DERIVED_SCHEMA_VERSION = 1;
export const DERIVED_VERSION_KEY = 'derived_schema_version';
export const STORE_ID_KEY = 'store_id';

/** Child tables first (the order only matters for readers of the code: FKs are off). */
const DERIVED_TABLES = [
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
  'search_bodies',
  'change_log',
] as const;

/** app_state keys that describe derived rows (dropped with them). */
const DERIVED_STATE_KEYS = ['search_backfill', 'search_optimize', SEARCH_MASK_KEY] as const;

async function getState(db: Db, key: string): Promise<string | undefined> {
  const r = await db
    .selectFrom('app_state')
    .select('value')
    .where('key', '=', key)
    .executeTakeFirst();
  return r?.value;
}

async function setState(db: Db, key: string, value: string): Promise<void> {
  await db
    .insertInto('app_state')
    .values({ key, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

export interface DerivedState {
  storeId: string | undefined;
  /** Absent in stores created before the key existed: those are at version 1. */
  version: number;
}

export async function derivedState(db: Db): Promise<DerivedState> {
  const v = await getState(db, DERIVED_VERSION_KEY);
  return { storeId: await getState(db, STORE_ID_KEY), version: v === undefined ? 1 : Number(v) };
}

/** Readers never write: a derived layer that is not current must be reset by a writer first. */
export function assertDerivedCurrent(s: DerivedState): void {
  if (s.version > DERIVED_SCHEMA_VERSION) {
    throw new SchemaMismatchError(
      `derived schema version ${s.version} is newer than supported (${DERIVED_SCHEMA_VERSION})`,
      s.version,
      DERIVED_SCHEMA_VERSION,
    );
  }
}

/**
 * Writer side of `migrate()`: writes `store_id` once, and drops the derived layer when its
 * version is older than this build's. One transaction: a crash leaves either the old rows (and
 * the old version, so the next start resets again) or the empty layer at the new version.
 * With `mode: 'auto'` the reset is refused (`DerivedResetBlockedError`, nothing changed) when
 * `loss()` names sessions it would lose; `force` resets anyway. Returns true when it reset.
 */
export async function ensureDerivedCurrent(
  db: Db,
  loss: () => Promise<readonly string[]>,
  mode: 'auto' | 'force' = 'auto',
): Promise<boolean> {
  const s = await derivedState(db);
  assertDerivedCurrent(s);
  if (s.storeId === undefined || (await getState(db, DERIVED_VERSION_KEY)) === undefined) {
    await writeTxNoFk(db, async (c) => {
      if (s.storeId === undefined) await setState(c, STORE_ID_KEY, randomUUID());
      await setState(c, DERIVED_VERSION_KEY, String(s.version));
    });
  }
  if (s.version === DERIVED_SCHEMA_VERSION) return false;
  if (mode === 'auto') {
    const lost = await loss();
    if (lost.length > 0) throw new DerivedResetBlockedError(lost);
  }
  await resetDerived(db);
  return true;
}

/**
 * Drops every derived row and resets the file checkpoints for a full re-import (see the module
 * comment), then records the current `DERIVED_SCHEMA_VERSION`. Missing Codex files have no raw
 * archive, so their sessions are gone after a reset (design.md §5.4 step 6).
 */
export async function resetDerived(db: Db): Promise<void> {
  await writeTxNoFk(db, async (c) => {
    for (const t of DERIVED_TABLES) await sql`DELETE FROM ${sql.table(t)}`.execute(c);
    // Raw API bodies are archive rows (kept, like blobs and raw_chunks): only their links to
    // the steps and compactions that are now gone are cleared; `commitBatch` restores them as
    // the sessions are re-imported (design.md §4.4, §5.4 step 6).
    await sql`UPDATE raw_bodies SET link_session_id = NULL, step_seq = NULL, compaction_seq = NULL
      WHERE link_session_id IS NOT NULL`.execute(c);
    await sql`INSERT INTO search_docs(search_docs) VALUES ('delete-all')`.execute(c);
    await c.deleteFrom('app_state').where('key', 'in', DERIVED_STATE_KEYS).execute();
    // Connected or reconnecting clients resync: the next change gets seq+2, and every cursor up
    // to and including the old maximum is older than the trimmed mark.
    const seq = await sql<{
      seq: number;
    }>`SELECT seq FROM sqlite_sequence WHERE name = 'change_log'`.execute(c);
    const last = Number(seq.rows[0]?.seq ?? 0);
    if (last > 0) {
      await sql`UPDATE sqlite_sequence SET seq = ${last + 1} WHERE name = 'change_log'`.execute(c);
      await setState(c, 'change_log_trimmed_through', String(last + 1));
    }
    await c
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
      .where('status', '!=', 'superseded')
      .execute();
    await setState(c, DERIVED_VERSION_KEY, String(DERIVED_SCHEMA_VERSION));
  });
}

/**
 * A write transaction with foreign-key enforcement off: whole-table deletes then take SQLite's
 * truncate path instead of checking every child row (the pragma is a no-op inside a transaction,
 * so it is switched around it on the single write connection).
 */
async function writeTxNoFk(db: Db, fn: (conn: Db) => Promise<void>): Promise<void> {
  await db.connection().execute(async (conn) => {
    await sql`PRAGMA foreign_keys = OFF`.execute(conn);
    try {
      await sql`BEGIN IMMEDIATE`.execute(conn);
      try {
        await fn(conn);
        await sql`COMMIT`.execute(conn);
      } catch (e) {
        await sql`ROLLBACK`.execute(conn);
        throw e;
      }
    } finally {
      await sql`PRAGMA foreign_keys = ON`.execute(conn);
    }
  });
}
