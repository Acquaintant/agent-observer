/**
 * Claude account source (design.md §6): ~/.claude.json `oauthAccount` values mask a Codex-only
 * database on every route; they never reach status, doctor or logs; the file is re-read only
 * when its mtime changes; ~/.codex/auth.json is never opened.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type AccountFs, accountSources, claudeAccountSource } from '../src/account-sources';
import { resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';
import { runIngestOnce } from '../src/once';
import { startServer } from '../src/serve';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ao-claude-acct-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const EMAIL = 'pat.example.person@corp-example.org';
const ACCOUNT = '4f1c2d3e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const ORG = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
const TOKEN = 'sk-codex-secret-token-value';
const VALUES = [EMAIL, ACCOUNT, ORG, EMAIL.split('@')[0] as string];
const THREAD = '01a20000-0000-7000-8000-00000000c0de';

function claudeJson(path: string, email = EMAIL): void {
  writeFileSync(
    path,
    JSON.stringify({
      numStartups: 3,
      oauthAccount: {
        emailAddress: email,
        accountUuid: ACCOUNT,
        organizationUuid: ORG,
        displayName: 'Pat',
      },
      projects: { '/x': { allowedTools: [] } },
    }),
  );
}

/** A Codex rollout whose content mentions the Claude account values (typed / printed by tools). */
function rollout(dir: string): void {
  const day = join(dir, 'sessions/2026/11/05');
  mkdirSync(day, { recursive: true });
  const t = (i: number) => new Date(Date.UTC(2026, 10, 5, 0, 0, i)).toISOString();
  const lines = [
    {
      type: 'session_meta',
      payload: {
        id: THREAD,
        cwd: '/w',
        cli_version: '0.166.0',
        base_instructions: { text: `owner ${EMAIL}` },
      },
    },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `my mail is ${EMAIL}, org ${ORG}` }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c1',
        arguments: JSON.stringify({ cmd: `grep ${ACCOUNT} ~/.claude.json` }),
      },
    },
    {
      type: 'token_usage_record',
      payload: {
        thread_id: THREAD,
        response_id: 'r1',
        usage: {
          input_tokens: 10,
          cached_input_tokens: 0,
          output_tokens: 2,
          reasoning_output_tokens: 0,
        },
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'c1',
        output: `"emailAddress": "${EMAIL}", "organizationUuid": "${ORG}" ${'x'.repeat(5000)}`,
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: `Found ${ACCOUNT}` }],
      },
    },
    {
      type: 'token_usage_record',
      payload: {
        thread_id: THREAD,
        response_id: 'r2',
        usage: {
          input_tokens: 20,
          cached_input_tokens: 10,
          output_tokens: 3,
          reasoning_output_tokens: 0,
        },
      },
    },
    {
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: `Found ${ACCOUNT}` },
    },
  ];
  writeFileSync(
    join(day, `rollout-2026-11-05T00-00-00-${THREAD}.jsonl`),
    `${lines.map((l, i) => JSON.stringify({ timestamp: t(i), ...l })).join('\n')}\n`,
  );
}

function recordingFs(): AccountFs & { paths: string[]; reads: string[] } {
  const paths: string[] = [];
  const reads: string[] = [];
  return {
    paths,
    reads,
    readFile: async (p) => {
      paths.push(p);
      reads.push(p);
      return readFileSync(p, 'utf8');
    },
    mtimeMs: async (p) => {
      paths.push(p);
      try {
        return statSync(p).mtimeMs;
      } catch {
        return null;
      }
    },
  };
}

describe('Claude account source', () => {
  it('masks a Codex-only database on every route; never in status, doctor or logs', async () => {
    const home = tmp();
    rollout(join(home, '.codex'));
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex/auth.json'),
      JSON.stringify({ tokens: { access_token: TOKEN } }),
    );
    const claude = join(home, 'claude.json');
    claudeJson(claude);
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'db.sqlite') },
        sources: {
          'claude-code': { enabled: false },
          codex: { roots: [join(home, '.codex/sessions')] },
        },
        privacy: { claudeJsonPath: claude },
        ingest: { pollIntervalMs: 250 },
      },
      { port: 0 },
      home,
    );
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
    const logs: string[] = [];
    const srv = await startServer({ config: cfg, noIngest: true, log: (l) => logs.push(l) });
    const bodies: string[] = [];
    const get = async (path: string) => {
      const r = await fetch(new URL(path, srv.url));
      const text = await r.text();
      bodies.push(text);
      expect(r.status, path).toBe(200);
      return text;
    };
    try {
      const sid = `codex:${THREAD}`;
      const enc = encodeURIComponent;
      await get('/api/status');
      await get('/api/sessions?roots=false');
      await get(`/api/sessions/${enc(sid)}/tree`);
      await get(`/api/sessions/${enc(sid)}/turns`);
      await get(`/api/sessions/${enc(sid)}/curve`);
      await get(`/api/sessions/${enc(sid)}/context?step=1`);
      const detail = JSON.parse(await get(`/api/turns/${enc(`${sid}#t0`)}`)) as {
        steps: { requestHeaderHash?: string }[];
        blocks: {
          content: { blob?: { hash: string } };
          raw?: { fileId: number; offset: number; len: number; line: number };
        }[];
        toolCalls: { output?: { blob?: { hash: string } } }[];
      };
      const hash = detail.steps.find((s) => s.requestHeaderHash)?.requestHeaderHash;
      if (hash) await get(`/api/headers/${hash}`);
      const blobs = [
        ...detail.blocks.map((b) => b.content.blob?.hash),
        ...detail.toolCalls.map((c) => c.output?.blob?.hash),
      ].filter((h): h is string => h !== undefined);
      expect(blobs.length).toBeGreaterThan(0);
      for (const h of blobs) await get(`/api/blobs/${h}`);
      for (const b of detail.blocks) {
        if (b.raw)
          await get(
            `/api/raw?file=${b.raw.fileId}&offset=${b.raw.offset}&len=${b.raw.len}&line=${b.raw.line}`,
          );
      }
      // The values are in the data (unmasked would show them) …
      expect(bodies.join('\n')).toMatch(/\[redacted:/);
      // … and never in any response.
      for (const v of [...VALUES, TOKEN]) expect(bodies.join('\n')).not.toContain(v);
      // Searching for a value reveals nothing.
      const s = JSON.parse(await get(`/api/sessions?q=${enc(EMAIL)}`)) as { sessions: unknown[] };
      expect(s.sessions).toEqual([]);
    } finally {
      await srv.close();
    }
    const checks = await runDoctor(cfg);
    expect(checks.find((c) => c.name === 'claude account source')?.detail).toBe('found, 3 values');
    expect(checks.find((c) => c.name === 'codex account')?.detail).toContain('privacy.extraValues');
    // A broken file: skipped silently.
    writeFileSync(claude, '{ not json');
    const broken = await runDoctor(cfg);
    expect(broken.find((c) => c.name === 'claude account source')?.detail).toBe('found, 0 values');
    rmSync(claude);
    const missing = await runDoctor(cfg);
    expect(missing.find((c) => c.name === 'claude account source')?.detail).toBe(
      'missing, 0 values',
    );
    const out = JSON.stringify([checks, broken, missing, logs]);
    for (const v of [...VALUES, TOKEN]) expect(out).not.toContain(v);
  });

  it('keeps masking an old account after oauthAccount is emptied (grow-only)', async () => {
    const home = tmp();
    rollout(join(home, '.codex'));
    const claude = join(home, 'claude.json');
    claudeJson(claude);
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'db.sqlite') },
        sources: {
          'claude-code': { enabled: false },
          codex: { roots: [join(home, '.codex/sessions')] },
        },
        privacy: { claudeJsonPath: claude },
        ingest: { pollIntervalMs: 100 },
      },
      { port: 0 },
      home,
    );
    expect((await runIngestOnce(cfg)).errors).toEqual([]);
    const srv = await startServer({ config: cfg, noIngest: true, log: () => {} });
    try {
      const turn = async () =>
        (
          await fetch(new URL(`/api/turns/${encodeURIComponent(`codex:${THREAD}#t0`)}`, srv.url))
        ).text();
      expect(await turn()).not.toContain(EMAIL);
      // Logged out: the file no longer names the account.
      writeFileSync(claude, JSON.stringify({ numStartups: 4, oauthAccount: {} }));
      const t = Date.now() / 1000 + 10;
      utimesSync(claude, t, t);
      await new Promise((r) => setTimeout(r, 400));
      const body = await turn();
      expect(body).toMatch(/\[redacted:/);
      for (const v of VALUES) expect(body).not.toContain(v);
    } finally {
      await srv.close();
    }
  });

  it('a torn write keeps the previous values and is retried on the next call', async () => {
    const dir = tmp();
    const path = join(dir, 'claude.json');
    claudeJson(path);
    const fs = recordingFs();
    const src = claudeAccountSource(path, fs);
    const first = await src.values();
    expect(first).toEqual(expect.arrayContaining([EMAIL, ACCOUNT, ORG]));
    // Half-written file with a new mtime.
    writeFileSync(path, '{"oauthAccount": {"emailAddress": "pat.exa');
    const t = Date.now() / 1000 + 10;
    utimesSync(path, t, t);
    const reads = () => fs.reads.length;
    expect(await src.values()).toEqual(first);
    const after = reads();
    // Same (torn) mtime: still retried, not treated as already read.
    expect(await src.values()).toEqual(first);
    expect(reads()).toBe(after + 1);
    // The write completes (same mtime as the torn one, e.g. coarse timestamps): picked up.
    const other = 'someone.new.address@corp-example.org';
    claudeJson(path, other);
    utimesSync(path, t, t);
    const v = await src.values();
    expect(v).toContain(other);
  });

  it('re-reads the file only when its mtime changes', async () => {
    const dir = tmp();
    const path = join(dir, 'claude.json');
    claudeJson(path);
    const fs = recordingFs();
    const src = claudeAccountSource(path, fs);
    expect(await src.values()).toEqual(expect.arrayContaining([EMAIL, ACCOUNT, ORG]));
    const reads = () => fs.paths.filter((p, i, a) => a.indexOf(p) <= i).length;
    const before = fs.paths.length;
    await src.values();
    // Only a stat: no read.
    expect(fs.paths.slice(before)).toEqual([path]);
    const other = 'someone.new.address@corp-example.org';
    claudeJson(path, other);
    const t = Date.now() / 1000 + 5;
    utimesSync(path, t, t);
    const v = await src.values();
    expect(v).toContain(other);
    expect(v).not.toContain(EMAIL);
    expect(reads()).toBeGreaterThan(0);
  });

  it('never opens ~/.codex/auth.json', async () => {
    const home = tmp();
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex/auth.json'),
      JSON.stringify({ tokens: { access_token: TOKEN } }),
    );
    claudeJson(join(home, '.claude.json'));
    const fs = recordingFs();
    const cfg = resolveConfig({}, {}, home);
    for (const s of accountSources(cfg, fs)) {
      await s.values();
      await s.found?.();
    }
    expect(new Set(fs.paths)).toEqual(new Set([join(home, '.claude.json')]));
    // No source file of the repository refers to auth.json outside comments.
    const root = join(import.meta.dirname, '../../..');
    const hits: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'test') continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const code = readFileSync(p, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
          if (code.includes('auth.json')) hits.push(p);
        }
      }
    };
    for (const d of ['packages', 'apps']) walk(join(root, d));
    expect(hits).toEqual([]);
  });
});
