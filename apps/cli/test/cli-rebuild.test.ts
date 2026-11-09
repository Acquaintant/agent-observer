/**
 * Full rebuild must never lose data the per-session path keeps (design.md §5.4 step 6), the
 * once paths remask (design.md §5.3), and `rebuild --reset-derived` says what it loses first.
 * Temp homes with fixture copies only.
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStorage } from '@agent-observer/server';
import { afterEach, describe, expect, it } from 'vitest';
import { type CliIo, run } from '../src/cli';

const repo = resolve(import.meta.dirname, '../../..');
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface Home {
  home: string;
  db: string;
  codexFiles: string[];
  writeConfig(extra?: Record<string, unknown>): void;
  cli(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }>;
  q<T = Record<string, unknown>>(sql: string, ...p: (string | number)[]): T[];
}

function makeHome(): Home {
  const home = mkdtempSync(join(tmpdir(), 'ao-cli-rb-'));
  homes.push(home);
  const projects = join(home, '.claude', 'projects');
  for (const [fixture, project] of [
    ['compaction-full', 'project-1'],
    ['subagent', 'project-2'],
  ] as const)
    cpSync(join(repo, 'fixtures/claude-code', fixture, project), join(projects, project), {
      recursive: true,
    });
  const sessions = join(home, '.codex', 'sessions');
  cpSync(join(repo, 'fixtures/codex/subagent-compaction/sessions'), sessions, { recursive: true });
  const codexFiles = (readdirSync(sessions, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(sessions, f))
    .sort();
  mkdirSync(join(home, '.agent-observer'));
  const db = join(home, '.agent-observer', 'observer.db');
  const config = join(home, '.agent-observer', 'config.json');
  const writeConfig = (extra: Record<string, unknown> = {}) =>
    writeFileSync(
      config,
      JSON.stringify({
        storage: { path: db },
        sources: { 'claude-code': { roots: [projects] }, codex: { roots: [sessions] } },
        privacy: { claudeJsonPath: join(home, '.claude.json') },
        ...extra,
      }),
    );
  writeConfig();
  return {
    home,
    db,
    codexFiles,
    writeConfig,
    async cli(...argv) {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l), home };
      return { code: await run([...argv, '--config', config], io), out, err };
    },
    q(sql, ...p) {
      const d = new DatabaseSync(db, { readOnly: true });
      try {
        return d.prepare(sql).all(...p) as never;
      } finally {
        d.close();
      }
    },
  };
}

const stepsBy = (h: Home) =>
  Object.fromEntries(
    h
      .q<{ agent: string; n: number }>(
        'SELECT s.agent, count(t.id) AS n FROM sessions s LEFT JOIN steps t ON t.session_id = s.id GROUP BY s.agent',
      )
      .map((r) => [r.agent, Number(r.n)]),
  );

describe('rebuild keeps what cannot be re-imported', () => {
  it('a Codex source deleted while still active: its session is skipped, not emptied', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const before = stepsBy(h);
    expect(before.codex).toBeGreaterThan(0);
    const victim = h.codexFiles[0] as string;
    const sid = h.q<{ session_id: string }>(
      'SELECT sf.session_id FROM session_files sf JOIN files f ON f.id = sf.file_id WHERE f.path = ?',
      victim,
    )[0]?.session_id as string;
    const victimSteps = () =>
      Number(h.q<{ n: number }>('SELECT count(*) AS n FROM steps WHERE session_id = ?', sid)[0]?.n);
    const kept = victimSteps();
    expect(kept).toBeGreaterThan(0);
    rmSync(victim);
    const r = await h.cli('rebuild');
    expect(r.code === 0 || r.out[0]?.includes('skipped')).toBe(true);
    expect(victimSteps()).toBe(kept);
    expect(stepsBy(h)).toEqual(before);
  });

  it('a disabled source: its sessions survive a full rebuild', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const before = stepsBy(h);
    const codexSessions = h.q("SELECT id FROM sessions WHERE agent = 'codex'").length;
    h.writeConfig({
      sources: {
        'claude-code': { roots: [join(h.home, '.claude', 'projects')] },
        codex: { enabled: false },
      },
    });
    const r = await h.cli('rebuild');
    expect(r.code).toBe(0);
    expect(h.q("SELECT id FROM sessions WHERE agent = 'codex'")).toHaveLength(codexSessions);
    expect(stepsBy(h)).toEqual(before);
  });

  it('with every source present and enabled, the reset path gives the same rows', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const before = stepsBy(h);
    const r = await h.cli('rebuild');
    expect(r.out[0]).toMatch(/skipped 0/);
    expect(stepsBy(h)).toEqual(before);
  });
});

describe('rebuild --reset-derived', () => {
  it('prints how many sessions it will lose, then resets', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const victim = h.codexFiles[0] as string;
    const sid = h.q<{ session_id: string }>(
      'SELECT sf.session_id FROM session_files sf JOIN files f ON f.id = sf.file_id WHERE f.path = ?',
      victim,
    )[0]?.session_id as string;
    rmSync(victim);
    const r = await h.cli('rebuild', '--reset-derived');
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(
      /^resetting the derived layer: 1 session\(s\) will be lost .*: codex:/,
    );
    expect(r.out[0]).toContain(sid);
    expect(h.q('SELECT id FROM steps WHERE session_id = ?', sid)).toEqual([]);
    // a row left for it (a surviving subagent links to it) reads as source_missing
    const rows = h.q<{ status: string }>('SELECT status FROM sessions WHERE id = ?', sid);
    expect(rows.map((row) => row.status)).toEqual(['source_missing']);
    // the other sessions are re-imported
    expect(h.q('SELECT id FROM steps').length).toBeGreaterThan(0);
  });

  it('killed right after the reset commits: the lost session still reads source_missing', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const victim = h.codexFiles[0] as string;
    const sid = h.q<{ session_id: string }>(
      'SELECT sf.session_id FROM session_files sf JOIN files f ON f.id = sf.file_id WHERE f.path = ?',
      victim,
    )[0]?.session_id as string;
    rmSync(victim);
    // The crash window: the reset transaction committed, then the process died (kill -9)
    // before its own scan ran; nothing after the commit got to run.
    const s = await openStorage({ dbPath: h.db });
    await s.migrate();
    await s.ingest.resetDerived();
    await s.close();
    expect(h.q('SELECT id FROM sessions')).toEqual([]);
    // The next start is an ordinary ingest: the row the surviving subagent recreates for the
    // lost session is born source_missing.
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const rows = h.q<{ status: string }>('SELECT status FROM sessions WHERE id = ?', sid);
    expect(rows.map((row) => row.status)).toEqual(['source_missing']);
    expect(h.q('SELECT id FROM steps WHERE session_id = ?', sid)).toEqual([]);
  });

  it('a placeholder an older build left `ended` is repaired by migration 12', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const victim = h.codexFiles[0] as string;
    const sid = h.q<{ session_id: string }>(
      'SELECT sf.session_id FROM session_files sf JOIN files f ON f.id = sf.file_id WHERE f.path = ?',
      victim,
    )[0]?.session_id as string;
    rmSync(victim);
    expect((await h.cli('rebuild', '--reset-derived')).code).toBe(0);
    // what 3f9c32a left after a crash in the window: the placeholder reads ended
    const d = new DatabaseSync(h.db);
    d.prepare("UPDATE sessions SET status = 'ended' WHERE id = ?").run(sid);
    d.exec(
      'DROP TABLE raw_body_parts; DROP TABLE raw_bodies; DROP TABLE raw_body_dirs; DROP INDEX steps_native_request_id; ALTER TABLE sources DROP COLUMN origin; DELETE FROM schema_migrations WHERE version >= 12',
    );
    d.close();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    const rows = h.q<{ status: string }>('SELECT status FROM sessions WHERE id = ?', sid);
    expect(rows.map((row) => row.status)).toEqual(['source_missing']);
    // imported sessions are untouched by the repair
    expect(h.q("SELECT id FROM sessions WHERE status = 'source_missing' AND id != ?", sid)).toEqual(
      [],
    );
  });
});

describe('a pending derived reset that would lose sessions', () => {
  it('blocks ingest, doctor reports it once, --reset-derived proceeds', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    rmSync(h.codexFiles[0] as string);
    const d = new DatabaseSync(h.db);
    d.prepare("UPDATE app_state SET value = '0' WHERE key = 'derived_schema_version'").run();
    d.close();
    const steps = h.q('SELECT id FROM steps').length;
    const ing = await h.cli('ingest', '--once');
    expect(ing.code).toBe(1);
    expect(ing.err.join('\n')).toMatch(/would lose 1 session\(s\).*--reset-derived/);
    expect(h.q('SELECT id FROM steps').length).toBe(steps);
    const doc = await h.cli('doctor');
    const lines = doc.out.filter((l) => /reset/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^fail\s+derived layer: .*lose 1 session/);
    expect(doc.out.some((l) => /^fail\s+database/.test(l))).toBe(false);
    const r = await h.cli('rebuild', '--reset-derived');
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(/1 session\(s\) will be lost/);
    expect((await h.cli('ingest', '--once')).code).toBe(0);
  });
});

describe('ingest --once remasks', () => {
  it('docs indexed before a value was added no longer match it after the next ingest --once', async () => {
    const h = makeHome();
    expect((await h.cli('ingest', '--once')).code).toBe(0);
    // A word from an indexed prompt / reply stands in for an account value.
    const text = h
      .q<{ text: string }>(
        "SELECT b.text FROM content_blocks b JOIN search_bodies g ON g.rowid = b.id WHERE b.kind = 'text' AND length(b.text) > 40 ORDER BY b.id LIMIT 50",
      )
      .map((r) => r.text)
      .join(' ');
    const value = (text.match(/[A-Za-z]{8,}/g) ?? [])[0] as string;
    expect(value).toBeDefined();
    const matches = () => {
      const grams = [...value.toLowerCase()]
        .map((_, i, a) => a.slice(i, i + 3).join(''))
        .filter((g) => g.length === 3);
      const expr = [...new Set(grams)].map((g) => `"${g}"`).join(' AND ');
      return Number(
        h.q<{ n: number }>(
          'SELECT count(*) AS n FROM search_docs WHERE search_docs MATCH ?',
          expr,
        )[0]?.n,
      );
    };
    expect(matches()).toBeGreaterThan(0);
    h.writeConfig({
      privacy: { claudeJsonPath: join(h.home, '.claude.json'), extraValues: [value] },
    });
    const r = await h.cli('ingest', '--once');
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(/"unchanged":/);
    expect(matches()).toBe(0);
  });
});
