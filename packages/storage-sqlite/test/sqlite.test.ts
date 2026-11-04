import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SchemaMismatchError } from '@agent-observer/storage';
import { runStorageContract } from '@agent-observer/storage/contract';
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
