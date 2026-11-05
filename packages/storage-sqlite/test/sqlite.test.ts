import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SchemaMismatchError } from '@agent-observer/storage';
import {
  DEFAULT_CONTRACT_DATA_DIR,
  dump,
  replay,
  runStorageContract,
} from '@agent-observer/storage/contract';
import {
  APPLICATION_ID,
  createSqliteStorage,
  SCHEMA_VERSION,
} from '@agent-observer/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-sqlite-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function pragma(path: string, name: string): unknown {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
    return Object.values(row)[0];
  } finally {
    db.close();
  }
}

// The contract against an on-disk database too (WAL, real file).
runStorageContract('sqlite (file)', async () =>
  createSqliteStorage({ path: join(tmp(), 'observer.db') }),
);

describe('sqlite storage', () => {
  it('creates the database with mode 0600, application_id, WAL and incremental vacuum', async () => {
    const path = join(tmp(), 'sub', 'observer.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await s.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(Number(pragma(path, 'application_id'))).toBe(APPLICATION_ID);
    expect(pragma(path, 'journal_mode')).toBe('wal');
    expect(Number(pragma(path, 'auto_vacuum'))).toBe(2);
    expect(Number(pragma(path, 'page_size'))).toBe(8192);
    const db = new DatabaseSync(path, { readOnly: true });
    const v = db.prepare('SELECT max(version) AS v FROM schema_migrations').get() as { v: number };
    const fts = db.prepare("SELECT name FROM sqlite_schema WHERE name = 'search_docs'").get();
    db.close();
    expect(v.v).toBe(SCHEMA_VERSION);
    expect(fts).toBeDefined();
  });

  it('upgrades a v4 database to the current schema, keeping its rows', async () => {
    const path = join(tmp(), 'v4.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await s.close();
    // Turn it back into what M1 (schema v4) left behind.
    const db = new DatabaseSync(path);
    db.exec(`DROP INDEX ctx_dropped; DROP INDEX ctx_raw;
      ALTER TABLE context_items DROP COLUMN raw_file_id;
      ALTER TABLE context_items DROP COLUMN raw_line;
      ALTER TABLE context_items DROP COLUMN raw_offset;
      ALTER TABLE context_items DROP COLUMN raw_len;
      ALTER TABLE tool_calls DROP COLUMN extra_preview;
      DROP INDEX tool_calls_extra_blob_id;
      ALTER TABLE tool_calls DROP COLUMN extra_blob_id;
      ALTER TABLE tool_calls DROP COLUMN extra_bytes;
      DELETE FROM schema_migrations WHERE version > 4;
      INSERT INTO sessions(id, agent, native_id, root_session_id, adapter_version)
        VALUES ('claude:00000000-0000-4000-8000-000000000001', 'claude-code', 'n', 'claude:00000000-0000-4000-8000-000000000001', 1);
      INSERT INTO context_items(session_id, seq, epoch, kind, added_step_seq)
        VALUES ('claude:00000000-0000-4000-8000-000000000001', 0, 0, 'message', 0);`);
    db.close();
    const up = await createSqliteStorage({ path });
    await up.migrate();
    await up.close();
    const check = new DatabaseSync(path, { readOnly: true });
    const v = check.prepare('SELECT max(version) AS v FROM schema_migrations').get() as {
      v: number;
    };
    expect(v.v).toBe(SCHEMA_VERSION);
    const cols = (
      check.prepare('PRAGMA table_info(context_items)').all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['raw_file_id', 'raw_offset']));
    expect(check.prepare('SELECT count(*) AS n FROM context_items').get()).toEqual({ n: 1 });
    check.close();
  });

  it('upgrades a v5 database (M2) to the current schema, keeping its tool calls', async () => {
    const path = join(tmp(), 'v5.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await s.close();
    const db = new DatabaseSync(path);
    db.exec(`ALTER TABLE tool_calls DROP COLUMN extra_preview;
      DROP INDEX tool_calls_extra_blob_id;
      ALTER TABLE tool_calls DROP COLUMN extra_blob_id;
      ALTER TABLE tool_calls DROP COLUMN extra_bytes;
      DELETE FROM schema_migrations WHERE version > 5;
      INSERT INTO sessions(id, agent, native_id, root_session_id, adapter_version)
        VALUES ('codex:00000000-0000-4000-8000-000000000001', 'codex', 'n', 'codex:00000000-0000-4000-8000-000000000001', 1);
      INSERT INTO turns(session_id, seq, trigger, status) VALUES ('codex:00000000-0000-4000-8000-000000000001', 0, 'human', 'completed');
      INSERT INTO steps(session_id, turn_id, seq, seq_in_turn, context_epoch, usage_source)
        VALUES ('codex:00000000-0000-4000-8000-000000000001', 1, 0, 0, 0, 'reported');
      INSERT INTO tool_calls(session_id, turn_id, step_id, seq, native_call_id, name, status)
        VALUES ('codex:00000000-0000-4000-8000-000000000001', 1, 1, 0, 'call_1', 'exec', 'ok');`);
    db.close();
    const up = await createSqliteStorage({ path });
    await up.migrate();
    await up.close();
    const check = new DatabaseSync(path, { readOnly: true });
    const v = check.prepare('SELECT max(version) AS v FROM schema_migrations').get() as {
      v: number;
    };
    expect(v.v).toBe(SCHEMA_VERSION);
    const cols = (check.prepare('PRAGMA table_info(tool_calls)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(expect.arrayContaining(['extra_preview', 'extra_blob_id', 'extra_bytes']));
    expect(check.prepare('SELECT name, extra_preview FROM tool_calls').get()).toEqual({
      name: 'exec',
      extra_preview: null,
    });
    check.close();
  });

  it('upgrades a v6 database (M3): the search index is backfilled in slices to the same docs', async () => {
    const path = join(tmp(), 'v6.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    for (const name of ['claude-code-subagent', 'codex-subagent-compaction'] as const) {
      await replay(s, DEFAULT_CONTRACT_DATA_DIR, name);
    }
    const ids = (await s.query.listSessions({ rootsOnly: false }, { limit: 500 })).map((x) => x.id);
    const fresh = await dump(s, ids);
    await s.close();
    // What M3 (schema 6) left behind: the same rows, no search docs, no blob reference indexes.
    const db = new DatabaseSync(path);
    const idx = (d: DatabaseSync) =>
      (
        d
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_blob_id'")
          .all() as { name: string }[]
      ).map((r) => r.name);
    const blobIndexes = idx(db);
    expect(blobIndexes).toHaveLength(7);
    for (const n of blobIndexes) db.exec(`DROP INDEX ${n}`);
    db.exec(`DELETE FROM search_docs; DELETE FROM schema_migrations WHERE version > 6;
      DELETE FROM app_state WHERE key = 'search_backfill';`);
    db.close();
    const up = await createSqliteStorage({ path });
    await up.migrate();
    const check = new DatabaseSync(path, { readOnly: true });
    expect(idx(check).sort()).toEqual([...blobIndexes].sort());
    check.close();
    const reader = await createSqliteStorage({ path, readOnly: true });
    await reader.migrate();
    expect(await reader.query.searchSessions('Bash', {}, { limit: 5 })).toEqual([]);
    let slices = 0;
    for (;;) {
      const r = await up.ingest.backfillSearchIndex(7);
      slices++;
      if (r.done) break;
      expect(r.indexed).toBeGreaterThan(0);
      expect(slices).toBeLessThan(10_000);
    }
    expect(slices).toBeGreaterThan(2);
    expect(await up.ingest.backfillSearchIndex(7)).toEqual({ indexed: 0, done: true });
    expect(await dump(reader, ids)).toEqual(fresh);
    await reader.close();
    await up.close();
  });

  it('prune releases the freed pages to the file system (incremental_vacuum runs to completion)', async () => {
    const path = join(tmp(), 'prune.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    for (const name of ['claude-code-subagent', 'codex-subagent-compaction'] as const) {
      await replay(s, DEFAULT_CONTRACT_DATA_DIR, name);
    }
    const r = await s.ingest.prune({
      pruneAfterDays: 1,
      maxDbBytes: 2 ** 40,
      now: Date.now() + 10 * 365 * 86_400_000,
    });
    expect(r.prunedSessions.length).toBeGreaterThan(0);
    expect(r.bytesReleased).toBeGreaterThan(0);
    await s.close();
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 });
    db.close();
  });

  it('re-committing unchanged rows writes nothing to the search index; pending calls get no doc', async () => {
    const path = join(tmp(), 'sigs.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    const state = () => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return {
          segments: db.prepare('SELECT count(*) AS n, max(id) AS top FROM search_docs_data').get(),
          bodies: db
            .prepare(
              'SELECT count(*) AS n, sum(length(body)) AS len, sum(sig) AS sig FROM search_bodies',
            )
            .get(),
          pendingWithDoc: db
            .prepare(
              `SELECT count(*) AS n FROM tool_calls c JOIN search_bodies g
                 ON g.rowid = c.id + 1099511627776 WHERE c.status = 'pending'`,
            )
            .get(),
        };
      } finally {
        db.close();
      }
    };
    const before = state();
    expect((before.bodies as { n: number }).n).toBeGreaterThan(0);
    expect(before.pendingWithDoc).toEqual({ n: 0 });
    // The same batches again: every row is upserted with the same values.
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    expect(state()).toEqual(before);
    await s.close();
  });

  it('checks index candidates on their bodies (no false trigram hits, final sigma folded)', async () => {
    const path = join(tmp(), 'bodycheck.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    await s.close();
    // Give one indexed block a stored body whose trigrams cover a longer word it lacks.
    const db = new DatabaseSync(path);
    const { rowid } = db
      .prepare('SELECT rowid FROM search_bodies WHERE rowid < 1099511627776 LIMIT 1')
      .get() as { rowid: number };
    const body = 'kvwj wjmz λογος';
    db.prepare('DELETE FROM search_docs WHERE rowid = ?').run(rowid);
    db.prepare('INSERT INTO search_docs(rowid, body) VALUES (?, ?)').run(rowid, body);
    db.prepare('UPDATE search_bodies SET body = ? WHERE rowid = ?').run(body, rowid);
    db.close();
    const s2 = await createSqliteStorage({ path });
    const q = s2.query;
    // kvw, vwj, wjm are all in the index, but "kvwjm" is not in the body.
    expect(await q.searchSessions('kvwjm', {}, { limit: 10 })).toEqual([]);
    expect((await q.searchSessions('kvwj', {}, { limit: 10 })).length).toBe(1);
    expect((await q.searchSessions('wjmz kvwj', {}, { limit: 10 })).length).toBe(1);
    // Upper-case final sigma (Σ) lower-cases to σ; the body's ς matches it.
    expect((await q.searchSessions('ΛΟΓΟΣ', {}, { limit: 10 })).length).toBe(1);
    await s2.close();
  });

  it('size pruning stops when a batch of trees frees under 1% of the cap', async () => {
    const path = join(tmp(), 'stop.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    await s.close();
    // 60 old, empty session trees: pruning them frees (almost) nothing.
    const db = new DatabaseSync(path);
    const tpl = db.prepare('SELECT * FROM sessions LIMIT 1').get() as Record<string, unknown>;
    const cols = Object.keys(tpl);
    const ins = db.prepare(
      `INSERT INTO sessions(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    );
    for (let i = 0; i < 60; i++) {
      const id = `claude:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const row = {
        ...tpl,
        id,
        native_id: id.slice(7),
        root_session_id: id,
        parent_session_id: null,
        depth: 0,
        status: 'ended',
        started_at: 1_000 + i,
        last_event_at: 1_000 + i,
      } as Record<string, unknown>;
      ins.run(...(cols.map((c) => row[c] ?? null) as never[]));
    }
    db.close();
    const s2 = await createSqliteStorage({ path });
    const policy = { pruneAfterDays: 1_000_000, maxDbBytes: 64 * 1024, now: Date.now() };
    const dry = await s2.ingest.prune({ ...policy, dryRun: true });
    // The first batch (25 trees) frees under 1% of the cap: the size rule stops there.
    expect(dry.trees.length).toBe(25);
    expect(dry.trees.every((t) => t.reason === 'size')).toBe(true);
    const real = await s2.ingest.prune(policy);
    expect(real.trees.length).toBe(25);
    expect(real.bytesAfter).toBeGreaterThan(policy.maxDbBytes);
    await s2.close();
  });

  it('a prune interrupted before the index merge is merged when a writer next opens the store', async () => {
    const path = join(tmp(), 'optimize.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    await s.close();
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO app_state(key, value) VALUES ('search_optimize', '1')").run();
    db.close();
    // Any writer opening the store (serve, `ingest --once`, `prune`) migrates first.
    const s2 = await createSqliteStorage({ path });
    await s2.migrate();
    await s2.close();
    const db2 = new DatabaseSync(path, { readOnly: true });
    expect(
      db2.prepare("SELECT count(*) AS n FROM app_state WHERE key = 'search_optimize'").get(),
    ).toEqual({ n: 0 });
    // optimize leaves a single segment.
    expect(
      (
        db2
          .prepare("SELECT count(*) AS n FROM search_docs_idx WHERE segid > 0 AND term = ''")
          .get() as { n: number }
      ).n,
    ).toBeLessThanOrEqual(1);
    db2.close();
  });

  it('a call still pending when its session ends gets a doc', async () => {
    const path = join(tmp(), 'pending.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await replay(s, DEFAULT_CONTRACT_DATA_DIR, 'claude-code-subagent');
    await s.close();
    const db = new DatabaseSync(path);
    const c = db
      .prepare(
        `SELECT c.id, c.session_id AS sid, c.native_call_id AS ref, c.name FROM tool_calls c
           WHERE length(c.name) >= 3 LIMIT 1`,
      )
      .get() as { id: number; sid: string; ref: string; name: string };
    const B = 2 ** 40;
    // A call without a result in a live session: no doc.
    db.prepare("UPDATE tool_calls SET status = 'pending' WHERE id = ?").run(c.id);
    db.prepare("UPDATE sessions SET status = 'live' WHERE id = ?").run(c.sid);
    db.prepare('DELETE FROM search_docs WHERE rowid = ?').run(c.id + B);
    db.prepare('DELETE FROM search_bodies WHERE rowid = ?').run(c.id + B);
    db.close();
    const s2 = await createSqliteStorage({ path });
    const found = async () =>
      (await s2.query.searchSessions(c.name, { kind: 'tool_call' }, { limit: 500 })).some(
        (h) => h.ref === c.ref,
      );
    expect(await found()).toBe(false);
    await s2.ingest.setSessionStatus([c.sid as never], 'ended');
    expect(await found()).toBe(true);
    await s2.close();
  });

  it('refuses a database created by another application without modifying it', async () => {
    const path = join(tmp(), 'foreign.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)');
    db.close();
    const before = readFileSync(path);
    await expect(createSqliteStorage({ path })).rejects.toBeInstanceOf(SchemaMismatchError);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(Number(pragma(path, 'application_id'))).toBe(0);
  });

  it('refuses a database whose schema is newer than supported, without modifying it', async () => {
    const path = join(tmp(), 'newer.db');
    const s = await createSqliteStorage({ path });
    await s.migrate();
    await s.close();
    const db = new DatabaseSync(path);
    db.exec(
      `INSERT INTO schema_migrations(version, name, applied_at) VALUES (${SCHEMA_VERSION + 1}, 'future', 0)`,
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const before = readFileSync(path);
    const err = await createSqliteStorage({ path }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaMismatchError);
    expect((err as SchemaMismatchError).found).toBe(SCHEMA_VERSION + 1);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('opens a read-only connection next to the writer and sees committed data', async () => {
    const path = join(tmp(), 'observer.db');
    const w = await createSqliteStorage({ path });
    await w.migrate();
    const r = await createSqliteStorage({ path, readOnly: true });
    await r.migrate();
    const ref = await w.blobs.put(new TextEncoder().encode('x'.repeat(5000)), 'text/plain');
    expect(new TextDecoder().decode(await r.blobs.get(ref))).toBe('x'.repeat(5000));
    await expect(r.blobs.put(new Uint8Array([1]), 'x')).rejects.toThrow();
    await r.close();
    await w.close();
  });

  it('read-only open of a missing database fails instead of creating it', async () => {
    const path = join(tmp(), 'missing.db');
    await expect(createSqliteStorage({ path, readOnly: true })).rejects.toThrow();
  });
});
