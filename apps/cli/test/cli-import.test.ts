/**
 * `agent-observer import` and `serve --manual` (design.md §5.4 step 8), in-process against a
 * temp home: fixture copies only, never ~/.claude, ~/.codex or ~/.claude.json.
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, type RunningServer, startServer } from '@agent-observer/server';
import { afterEach, describe, expect, it } from 'vitest';
import { type CliIo, run } from '../src/cli';

const repo = resolve(import.meta.dirname, '../../..');
const CODEX = 'rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl';
const CLAUDE = '84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl';

const homes: string[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function makeHome(extra: Record<string, unknown> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ao-cli-imp-')));
  homes.push(home);
  // Empty roots: everything comes in through `import`.
  const projects = join(home, '.claude', 'projects');
  const sessions = join(home, '.codex', 'sessions');
  mkdirSync(projects, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(home, '.agent-observer'));
  const db = join(home, '.agent-observer', 'observer.db');
  const config = join(home, '.agent-observer', 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      storage: { path: db },
      sources: { 'claude-code': { roots: [projects] }, codex: { roots: [sessions] } },
      privacy: { claudeJsonPath: join(home, '.claude.json') },
      ...extra,
    }),
  );
  // Copies outside every root, one under another name.
  const work = join(home, 'work');
  mkdirSync(join(work, 'backup'), { recursive: true });
  cpSync(
    join(repo, 'fixtures/codex/subagent-compaction/sessions/2026/10/20', CODEX),
    join(work, 'backup', CODEX),
  );
  cpSync(
    join(repo, 'fixtures/claude-code/compaction-full/project-1', CLAUDE),
    join(work, 'backup', 'renamed.jsonl'),
  );
  writeFileSync(join(work, 'backup', 'junk.jsonl'), '{"a":1}\n');
  writeFileSync(join(work, 'notes.md'), '# not a session\n');
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l), home, cwd: work };
    return { code: await run([...argv, '--config', config], io), out, err };
  };
  const q = <T>(sql: string): T[] => {
    const d = new DatabaseSync(db, { readOnly: true });
    try {
      return d.prepare(sql).all() as T[];
    } finally {
      d.close();
    }
  };
  return { home, db, config, work, cli, q };
}

describe('agent-observer import', () => {
  it('imports a directory (relative to the working directory) and prints a summary', async () => {
    const h = makeHome();
    const r = await h.cli('import', 'backup', 'notes.md');
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(
      /^3 session file\(s\) found: 2 imported, 0 unchanged, 0 duplicate, 2 skipped, 0 error\(s\); 2 session\(s\) in \d+ ms$/,
    );
    expect(r.out.slice(1).sort()).toEqual([
      `skipped    ${join(h.work, 'backup', 'junk.jsonl')}: not recognized as a Claude Code transcript or a Codex rollout`,
      `skipped    ${join(h.work, 'notes.md')}: not a .jsonl / .jsonl.zst file`,
    ]);
    expect(r.err).toEqual([]);
    expect(
      h
        .q<{ id: string }>('SELECT id FROM sessions WHERE adapter_version > 0 ORDER BY id')
        .map((x) => x.id),
    ).toEqual([
      'claude:84210e8c-5014-42d7-b8ea-af2a43bafdcd',
      'codex:01a15767-13f8-7172-b2bb-faba581deb17',
    ]);
    expect(
      h.q<{ origin: string; root_path: string }>(
        'SELECT DISTINCT s.origin, s.root_path FROM files f JOIN sources s ON s.id = f.source_id ORDER BY 2',
      ),
    ).toEqual([
      { origin: 'import', root_path: 'import:claude-code' },
      { origin: 'import', root_path: 'import:codex' },
    ]);

    // Again: nothing new. A scan and a rebuild keep them.
    const again = await h.cli('import', 'backup');
    expect(again.out[0]).toMatch(/^3 session file\(s\) found: 0 imported, 2 unchanged, /);
    expect((await h.cli('ingest', '--once')).out[0]).toMatch(/\{"unchanged":2\}$/);
    expect((await h.cli('rebuild')).out[0]).toMatch(/^rebuilt 2 session\(s\), skipped 0/);
    expect(h.q('SELECT id FROM sessions WHERE adapter_version > 0')).toHaveLength(2);
    expect(h.q("SELECT id FROM files WHERE status != 'active'")).toEqual([]);
  });

  it('--agent, usage errors, and the help text', async () => {
    const h = makeHome();
    expect((await h.cli('import')).code).toBe(2);
    expect((await h.cli('import', 'backup', '--agent', 'gpt')).code).toBe(2);
    const forced = await h.cli('import', join('backup', CODEX), '--agent', 'codex');
    expect(forced.code).toBe(0);
    expect(forced.out[0]).toMatch(/^1 session file\(s\) found: 1 imported/);
    const help = await h.cli('help');
    expect(help.out[0]).toContain('agent-observer import <file-or-directory>...');
    expect(help.out[0]).toContain('[--manual]');
    expect(help.out[0]).toContain('--no-ingest is the older name');
  });

  it('hands the import to a running serve that holds the database', async () => {
    const h = makeHome();
    const config = loadConfig({ configPath: h.config, port: 0 }, h.home);
    const srv = await startServer({ config, ingestMode: 'thread', log: () => {} });
    servers.push(srv);
    const r = await h.cli('import', 'backup', '--port', String(srv.port));
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(
      new RegExp(
        `^3 session file\\(s\\) found: 2 imported, .* \\(by the running server, pid ${process.pid}, http://127\\.0\\.0\\.1:${srv.port}\\)$`,
      ),
    );
    expect(h.q('SELECT id FROM sessions WHERE adapter_version > 0')).toHaveLength(2);
  });

  it('needs the server token to hand an import over (design.md §6)', async () => {
    const h = makeHome();
    const config = loadConfig({ configPath: h.config, port: 0 }, h.home);
    const srv = await startServer({ config, ingestMode: 'thread', log: () => {} });
    servers.push(srv);
    const token = join(h.home, '.agent-observer', 'server.token');
    expect(statSync(token).mode & 0o777).toBe(0o600);
    // Without the file (another user's CLI cannot read it): refused, nothing imported.
    const saved = readFileSync(token, 'utf8');
    rmSync(token);
    const no = await h.cli('import', 'backup', '--port', String(srv.port));
    expect(no.code).toBe(1);
    expect(no.err[0]).toMatch(/cannot read that server's import token \(.*server\.token\)$/);
    // A token that is not this server's: the server answers 401.
    writeFileSync(token, `${'0'.repeat(64)}\n`, { mode: 0o600 });
    const wrong = await h.cli('import', 'backup', '--port', String(srv.port));
    expect(wrong.code).toBe(1);
    expect(wrong.err[0]).toMatch(/did not take the import: the import token is required/);
    expect(h.q('SELECT id FROM files')).toEqual([]);
    writeFileSync(token, saved, { mode: 0o600 });
    expect((await h.cli('import', 'backup', '--port', String(srv.port))).code).toBe(0);
  });

  it('with the lock held and no server on the port: says who holds it, exit 1', async () => {
    const h = makeHome();
    const config = loadConfig({ configPath: h.config, port: 0 }, h.home);
    // A manual server that is scanning nothing does not hold the lock; a live one does.
    const srv = await startServer({ config, ingestMode: 'thread', log: () => {} });
    servers.push(srv);
    const r = await h.cli('import', 'backup', '--port', '1');
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(
      /another agent-observer process \(pid \d+\) is writing to .*no agent-observer server answers on http:\/\/127\.0\.0\.1:1$/,
    );
  });

  it('serve --manual / ingest.mode in the config select the manual mode', async () => {
    const h = makeHome({ ingest: { mode: 'manual' } });
    expect(loadConfig({ configPath: h.config }, h.home).ingestMode).toBe('manual');
    const bad = makeHome({ ingest: { mode: 'sometimes' } });
    const r = await bad.cli('ingest', '--once');
    expect(r.code).toBe(2);
    expect(r.err[0]).toMatch(/ingest\.mode/);
  });
});
