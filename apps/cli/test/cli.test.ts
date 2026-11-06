/**
 * The CLI commands in-process against a temp home (fixtures copied in; never ~/.claude,
 * ~/.codex or ~/.claude.json): `ingest --once`, `rebuild`, `prune --dry-run`, `doctor`.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CliIo, run } from '../src/cli';

const repo = resolve(import.meta.dirname, '../../..');
let home: string;
let config: string;
let db: string;

async function cli(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l), home };
  const code = await run([...argv, '--config', config], io);
  return { code, out, err };
}

function count(sql: string): number {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    return Number((d.prepare(sql).get() as { n: number }).n);
  } finally {
    d.close();
  }
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ao-cli-'));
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
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ cleanupPeriodDays: 30 }));
  mkdirSync(join(home, '.agent-observer'));
  db = join(home, '.agent-observer', 'observer.db');
  config = join(home, '.agent-observer', 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      storage: { path: db },
      sources: { 'claude-code': { roots: [projects] }, codex: { roots: [sessions] } },
      privacy: { claudeJsonPath: join(home, '.claude.json') },
      // Fixtures are older than a day: the dry run has something to report.
      retention: { pruneAfterDays: 1 },
    }),
  );
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('agent-observer CLI', () => {
  let sessions = 0;

  it('ingest --once imports the fixtures, and a second run changes nothing', async () => {
    const a = await cli('ingest', '--once');
    expect(a.err).toEqual([]);
    expect(a.code).toBe(0);
    const m = a.out[0]?.match(/^(\d+) files, (\d+) sessions in \d+ ms: (.*)$/);
    expect(m).not.toBeNull();
    expect(JSON.parse(m?.[3] ?? '{}')).toEqual({ ingested: Number(m?.[1]) });
    sessions = count('SELECT count(*) AS n FROM sessions');
    expect(sessions).toBeGreaterThanOrEqual(3);
    const revisions = count('SELECT sum(revision) AS n FROM sessions');
    const b = await cli('ingest', '--once');
    expect(b.code).toBe(0);
    expect(b.out[0]).toMatch(/"unchanged":\d+/);
    expect(count('SELECT sum(revision) AS n FROM sessions')).toBe(revisions);
  });

  it('rebuild re-imports every session (and one session by id) with the same result', async () => {
    const rows = () =>
      ['turns', 'steps', 'content_blocks', 'tool_calls', 'compactions', 'context_items'].map((t) =>
        count(`SELECT count(*) AS n FROM ${t}`),
      );
    const before = rows();
    const all = await cli('rebuild');
    expect(all.err).toEqual([]);
    expect(all.code).toBe(0);
    expect(all.out[0]).toMatch(
      new RegExp(`^rebuilt ${sessions} session\\(s\\), skipped 0 in \\d+ ms$`),
    );
    expect(rows()).toEqual(before);
    const d = new DatabaseSync(db, { readOnly: true });
    const id = (
      d.prepare("SELECT id FROM sessions WHERE agent = 'codex' AND depth = 0").get() as {
        id: string;
      }
    ).id;
    d.close();
    const one = await cli('rebuild', id);
    expect(one.code).toBe(0);
    expect(one.out[0]).toMatch(/^rebuilt 1 session\(s\), skipped 0/);
    expect(rows()).toEqual(before);
  });

  it('prune --dry-run reports what it would prune and changes nothing', async () => {
    const bytes = readFileSync(db);
    const r = await cli('prune', '--dry-run');
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(
      /^would prune [1-9]\d* session\(s\) in \d+ tree\(s\) \(\d+ by age, 0 by size\):/,
    );
    expect(r.out[0]).toContain('(estimate)');
    expect(count("SELECT count(*) AS n FROM sessions WHERE status = 'pruned'")).toBe(0);
    expect(readFileSync(db).equals(bytes)).toBe(true);
  });

  it('doctor checks roots, database and cleanup without failures', async () => {
    const r = await cli('doctor');
    expect(r.code).toBe(0);
    const names = r.out.map((l) => l.slice(6).split(':')[0]);
    for (const n of ['node', 'config', 'claude-code root', 'codex root', 'database'])
      expect(names).toContain(n);
    expect(r.out.filter((l) => l.startsWith('fail'))).toEqual([]);
    expect(r.out.join('\n')).toMatch(/claude-code cleanup: .*30/);
  });

  it('rejects unknown commands and flags with exit code 2', async () => {
    expect((await cli('frobnicate')).code).toBe(2);
    const r = await cli('ingest');
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('ingest needs --once');
  });
});
