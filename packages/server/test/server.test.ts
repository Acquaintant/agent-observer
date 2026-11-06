/**
 * Server tests: routes through `app.request()` (no port), plus end-to-end ingest of the fixtures
 * into SQLite, including the chunked-append == single-pass check (ingest cannot depend on the
 * SQLite implementation itself, so the real-database version of that test lives here).
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Coordinator, DEFAULT_ADAPTERS, ingestFile } from '@agent-observer/ingest';
import type {
  CompactionDetail,
  ContextCurve,
  ContextSnapshot,
  HeaderDiff,
  SessionId,
  SessionListResponse,
  SessionNode,
  Turn,
  TurnDetail,
} from '@agent-observer/model';
import { compactionId, turnId } from '@agent-observer/model';
import { discoverClaude } from '@agent-observer/source';
import { SourceMissingError, type Storage } from '@agent-observer/storage';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { ConfigError, parseConfig, resolveConfig } from '../src/config';
import { containsPrivateValue, redactValues, scrubPrivate, stripPrivate } from '../src/privacy';

const CLAUDE_VERSION = DEFAULT_ADAPTERS.find((a) => a.agent === 'claude-code')?.version;

const FIXTURES = join(import.meta.dirname, '../../../fixtures/claude-code');
const MAIN = '3edfb073-612d-47e8-bb06-e4dd942889a3';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-server-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function copyTree(from: string, to: string): void {
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith('.jsonl') || name.name.endsWith('.meta.json')) {
        const t = join(to, relative(from, p));
        mkdirSync(dirname(t), { recursive: true });
        copyFileSync(p, t);
      }
    }
  };
  walk(from);
}

async function ingestRoot(storage: Storage, root: string): Promise<void> {
  const c = new Coordinator({ repo: storage.ingest, roots: { claudeCode: [root], codex: [] } });
  const r = await c.scanOnce();
  for (const x of r.results) expect(x.outcome).not.toBe('error');
  await c.stop();
}

/** Every query result for the given sessions, with machine-specific bits removed. */
async function snapshot(storage: Storage, ids: SessionId[]): Promise<unknown> {
  const q = storage.query;
  const all = await q.listSessions({ rootsOnly: false }, { limit: 500 });
  const out: Record<string, unknown> = {};
  for (const id of [...ids].sort()) {
    const s = all.find((x) => x.id === id);
    const turns = await q.getTurns(id);
    const details: TurnDetail[] = [];
    for (const t of turns) details.push(await q.getTurnDetail(turnId(id, t.seq)));
    out[id] = {
      session: { ...s, revision: 0 },
      turns,
      details,
      curve: await q.getContextCurve(id),
    };
  }
  return out;
}

describe('end-to-end ingest into SQLite', () => {
  it('chunked appends (re-parsed from resume_offset) equal a single pass', async () => {
    for (const fixture of ['subagent', 'compaction']) {
      const src = join(FIXTURES, fixture);
      const single = await createSqliteStorage({ path: ':memory:' });
      await single.migrate();
      const rootA = tmp();
      copyTree(src, rootA);
      await ingestRoot(single, rootA);

      const chunked = await createSqliteStorage({ path: ':memory:' });
      await chunked.migrate();
      const rootB = tmp();
      copyTree(src, rootB);
      const files = (await discoverClaude(rootB)).sort((a, b) => (a.path < b.path ? -1 : 1));
      const filesA = (await discoverClaude(rootA)).sort((a, b) => (a.path < b.path ? -1 : 1));
      // Same registration order as the single pass, so file ids match.
      for (const f of filesA) {
        const g = files.find((x) => relative(rootB, x.path) === relative(rootA, f.path));
        if (!g) throw new Error('missing copy');
        const full = readFileSync(g.path);
        for (const frac of [0.13, 0.37, 0.5, 0.81, 1]) {
          writeFileSync(
            g.path,
            full.subarray(0, Math.floor(full.length * frac) + (frac < 1 ? 3 : 0)),
          );
          const r = await ingestFile({ repo: chunked.ingest }, g);
          expect(r.outcome).not.toBe('error');
        }
      }
      const ids = (await single.query.listSessions({ rootsOnly: false }, { limit: 50 })).map(
        (s) => s.id,
      );
      expect(ids.length).toBeGreaterThan(0);
      const a = await snapshot(single, ids);
      const b = await snapshot(chunked, ids);
      expect(b).toEqual(a);
      await single.close();
      await chunked.close();
    }
  }, 60_000);
});

describe('HTTP API', () => {
  let storage: Storage;
  let app: ReturnType<typeof createApp>;
  let root: string;

  beforeAll(async () => {
    root = tmp();
    copyTree(join(FIXTURES, 'subagent'), root);
    copyTree(join(FIXTURES, 'compaction'), root);
    // A record carrying account fields, to check the privacy filter.
    const dir = join(root, 'project-9');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '00000000-0000-4000-8000-0000000000aa.jsonl'),
      `${JSON.stringify({
        type: 'user',
        uuid: '00000000-0000-4000-8000-0000000000ab',
        sessionId: '00000000-0000-4000-8000-0000000000aa',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/x',
        creator_user_id: 'user_secret',
        message: { role: 'user', content: 'hello', organizationUuid: 'org_secret' },
      })}\n${JSON.stringify({
        type: 'attachment',
        uuid: '00000000-0000-4000-8000-0000000000ac',
        sessionId: '00000000-0000-4000-8000-0000000000aa',
        timestamp: '2026-01-01T00:00:01.000Z',
        attachment: {
          type: 'session_context',
          context: {
            userEmail:
              "The user's email address is me@secret.example. Use it only to identify the user.",
          },
        },
        rendered: [{ content: 'You are talking to me@secret.example (privacy-probe).' }],
      })}\n${JSON.stringify({
        type: 'weird-record',
        sessionId: '00000000-0000-4000-8000-0000000000aa',
        timestamp: '2026-01-01T00:00:02.000Z',
        organizationUuid: 'org_secret',
        note: 'unknown-probe for me@secret.example',
      })}\n`,
    );
    // Another session that later echoes the bare address and org id in tool output (inline and
    // big enough to go to a blob).
    const sid = '00000000-0000-4000-8000-0000000000ba';
    const at = (s: number) => new Date(Date.UTC(2026, 0, 2, 0, 0, s)).toISOString();
    const big = `bare-probe ME@secret.example org_secret ${'filler '.repeat(600)}`;
    const records = [
      {
        type: 'user',
        uuid: `${sid.slice(0, -2)}b1`,
        timestamp: at(0),
        message: { role: 'user', content: 'whoami' },
      },
      {
        type: 'assistant',
        uuid: `${sid.slice(0, -2)}b2`,
        timestamp: at(1),
        message: {
          id: 'msg_probe',
          role: 'assistant',
          model: 'm',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_p1',
              name: 'Bash',
              input: { command: 'echo me@secret.example' },
            },
            { type: 'tool_use', id: 'toolu_p2', name: 'Bash', input: { command: 'cat big' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: 'user',
        uuid: `${sid.slice(0, -2)}b3`,
        timestamp: at(2),
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_p1',
              content: 'inline-probe me@secret.example',
            },
            { type: 'tool_result', tool_use_id: 'toolu_p2', content: big },
          ],
        },
      },
    ].map((r) => ({ ...r, sessionId: sid, cwd: '/tmp/y' }));
    mkdirSync(join(root, 'project-8'), { recursive: true });
    writeFileSync(
      join(root, 'project-8', `${sid}.jsonl`),
      records.map((r) => `${JSON.stringify(r)}\n`).join(''),
    );
    storage = await createSqliteStorage({ path: join(tmp(), 'observer.db') });
    await storage.migrate();
    await ingestRoot(storage, root);
    app = createApp({
      query: storage.query,
      blobs: storage.blobs,
      status: () => ({ ingest: null }),
    });
  });

  afterAll(async () => {
    await storage.close();
  });

  const get = async <T>(path: string, status = 200): Promise<T> => {
    const r = await app.request(path);
    expect(r.status, `${path}: ${await r.clone().text()}`).toBe(status);
    return (await r.json()) as T;
  };

  it('lists root sessions with a cursor', async () => {
    const all = await get<SessionListResponse>('/api/sessions');
    expect(all.sessions).toHaveLength(4);
    expect(all.nextCursor).toBeNull();
    const p1 = await get<SessionListResponse>('/api/sessions?limit=2');
    expect(p1.sessions).toHaveLength(2);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await get<SessionListResponse>(
      `/api/sessions?limit=2&cursor=${encodeURIComponent(p1.nextCursor ?? '')}`,
    );
    expect([...p1.sessions, ...p2.sessions].map((s) => s.id)).toEqual(
      all.sessions.map((s) => s.id),
    );
    expect((await get<SessionListResponse>('/api/sessions?agent=codex')).sessions).toEqual([]);
    await get('/api/sessions?agent=nope', 400);
    await get('/api/sessions?status=bogus', 400);
  });

  it('returns the session tree, turns and turn detail', async () => {
    const id = `claude:${MAIN}`;
    const tree = await get<SessionNode[]>(`/api/sessions/${encodeURIComponent(id)}/tree`);
    expect(tree).toHaveLength(2);
    const child = tree[1];
    expect(child?.link?.kind).toBe('subagent');
    // A subagent id resolves to the same tree.
    const childTree = await get<SessionNode[]>(
      `/api/sessions/${encodeURIComponent(child?.session.id ?? '')}/tree`,
    );
    expect(childTree).toEqual(tree);
    const turns = await get<Turn[]>(`/api/sessions/${encodeURIComponent(id)}/turns`);
    expect(turns.length).toBeGreaterThan(0);
    const d = await get<TurnDetail>(`/api/turns/${encodeURIComponent(turnId(id as SessionId, 0))}`);
    expect(d.turn.seq).toBe(0);
    await get(`/api/turns/${encodeURIComponent(turnId(id as SessionId, 999))}`, 404);
    await get('/api/turns/garbage', 400);
    await get('/api/sessions/not-an-id/turns', 400);
    await get(
      `/api/sessions/${encodeURIComponent('claude:00000000-0000-4000-8000-000000000000')}/tree`,
      404,
    );
  });

  it('serves request headers, blobs and raw records', async () => {
    const id = `claude:${MAIN}` as SessionId;
    const turns = await get<Turn[]>(`/api/sessions/${encodeURIComponent(id)}/turns`);
    let hash: string | undefined;
    let blob: string | undefined;
    let raw: Turn['raw'];
    for (const t of turns) {
      const d = await get<TurnDetail>(`/api/turns/${encodeURIComponent(turnId(id, t.seq))}`);
      hash ??= d.steps.find((s) => s.requestHeaderHash)?.requestHeaderHash;
      blob ??= d.blocks.find((b) => b.content.blob)?.content.blob?.hash;
      raw ??= d.steps[0]?.raw;
    }
    if (!hash || !blob || !raw) throw new Error('fixture lacks headers/blobs');
    const h = await get<{ hash: string; toolNames: string[] }>(`/api/headers/${hash}`);
    expect(h.hash).toBe(hash);
    const diff = await get<{ toolsAdded: string[] }>(`/api/headers/diff?a=${hash}&b=${hash}`);
    expect(diff.toolsAdded).toEqual([]);
    const r = await app.request(`/api/blobs/${blob}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/plain|octet-stream/);
    expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(2048);
    await get(`/api/blobs/${'0'.repeat(64)}`, 404);
    await get('/api/blobs/xyz', 400);
    const line = await get<{ json: { type?: string } }>(
      `/api/raw?file=${raw.fileId}&offset=${raw.offset}&len=${raw.len}&line=${raw.line}`,
    );
    expect(line.json.type).toBe('assistant');
    await get('/api/raw?file=1&offset=0', 400);
  });

  it('strips account fields from raw records', async () => {
    const id = 'claude:00000000-0000-4000-8000-0000000000aa' as SessionId;
    const turns = await get<Turn[]>(`/api/sessions/${encodeURIComponent(id)}/turns`);
    const raw = turns[0]?.raw;
    if (!raw) throw new Error('no turn');
    const r = await app.request(`/api/raw?file=${raw.fileId}&offset=${raw.offset}&len=${raw.len}`);
    const text = await r.text();
    expect(text).toContain('hello');
    expect(text).not.toContain('user_secret');
    expect(text).not.toContain('org_secret');
    expect(text).not.toContain('creator_user_id');
    // The session_context attachment's email is masked inside its rendered text too.
    const all = await get<TurnDetail>(`/api/turns/${encodeURIComponent(turnId(id, 0))}`);
    expect(JSON.stringify(all)).not.toContain('secret.example');
    const att = all.blocks.find((b) => b.kind === 'attachment')?.raw;
    if (!att) throw new Error('no attachment block');
    const a = await app.request(`/api/raw?file=${att.fileId}&offset=${att.offset}&len=${att.len}`);
    const at = await a.text();
    expect(at).toContain('[redacted:email]');
    expect(at).not.toContain('secret.example');
  });

  it('masks account values inside rendered attachments and unknown records', async () => {
    for (const probe of ['privacy-probe', 'unknown-probe']) {
      const r = await get<SessionListResponse>(`/api/sessions?q=${probe}`);
      expect(r.hits?.length, probe).toBeGreaterThan(0);
      const text = JSON.stringify(r);
      expect(text).not.toContain('secret.example');
      expect(text).not.toContain('org_secret');
    }
    const r = await get<SessionListResponse>('/api/sessions?q=privacy-probe');
    expect(JSON.stringify(r.hits)).toContain('[redacted:email]');
    expect((await get<SessionListResponse>('/api/sessions?q=secret.example')).hits).toEqual([]);
    expect((await get<SessionListResponse>('/api/sessions?q=org_secret')).hits).toEqual([]);
  });

  it('masks the fixture account e-mail on every surface of the subagent fixture', async () => {
    // fixtures/claude-code/subagent: session_context.userEmail is a sentence holding
    // user1@example.com, which also appears in rendered attachments of the main and subagent
    // transcripts.
    const fixtureText = readFileSync(
      join(FIXTURES, 'subagent', 'project-2', `${MAIN}.jsonl`),
      'utf8',
    );
    expect(fixtureText).toContain('user1@example.com');
    const seen: string[] = [];
    const text = async (path: string) => {
      const r = await app.request(path);
      expect(r.status, path).toBe(200);
      const t = await r.text();
      seen.push(t);
      return t;
    };
    const tree = JSON.parse(
      await text(`/api/sessions/${encodeURIComponent(`claude:${MAIN}`)}/tree`),
    ) as SessionNode[];
    expect(tree.length).toBe(2);
    for (const node of tree) {
      const sid = node.session.id;
      const turns = JSON.parse(
        await text(`/api/sessions/${encodeURIComponent(sid)}/turns`),
      ) as Turn[];
      for (const t of turns) {
        const d = JSON.parse(
          await text(`/api/turns/${encodeURIComponent(turnId(sid, t.seq))}`),
        ) as TurnDetail;
        for (const b of d.blocks) {
          if (b.content.blob) await text(`/api/blobs/${b.content.blob.hash}`);
          if (b.raw)
            await text(`/api/raw?file=${b.raw.fileId}&offset=${b.raw.offset}&len=${b.raw.len}`);
        }
        for (const st of d.steps) {
          if (st.requestHeaderHash) await text(`/api/headers/${st.requestHeaderHash}`);
        }
      }
    }
    const all = seen.join('\n');
    expect(all).toContain('[redacted:email]');
    expect(all).not.toContain('user1@example.com');
  });

  it('masks a learned address everywhere, even where it appears bare in another session', async () => {
    const id = 'claude:00000000-0000-4000-8000-0000000000ba' as SessionId;
    const seen: string[] = [];
    const fetchText = async (path: string) => {
      const r = await app.request(path);
      expect(r.status, path).toBe(200);
      const t = await r.text();
      seen.push(t);
      return t;
    };
    await fetchText('/api/sessions?roots=false');
    await fetchText(`/api/sessions/${encodeURIComponent(id)}/tree`);
    const turns = JSON.parse(
      await fetchText(`/api/sessions/${encodeURIComponent(id)}/turns`),
    ) as Turn[];
    let blobs = 0;
    for (const t of turns) {
      const d = JSON.parse(
        await fetchText(`/api/turns/${encodeURIComponent(turnId(id, t.seq))}`),
      ) as TurnDetail;
      const refs = [
        ...d.blocks.map((b) => b.content.blob?.hash),
        ...d.toolCalls.flatMap((c) => [c.inputBlob?.hash, c.output?.blob?.hash]),
      ].filter((x): x is string => x !== undefined);
      for (const h of refs) {
        await fetchText(`/api/blobs/${h}`);
        blobs++;
      }
      for (const raw of [...d.steps.map((x) => x.raw), ...d.toolCalls.map((x) => x.raw)]) {
        if (raw) await fetchText(`/api/raw?file=${raw.fileId}&offset=${raw.offset}&len=${raw.len}`);
      }
    }
    expect(blobs).toBeGreaterThan(0);
    for (const q of ['bare-probe', 'inline-probe']) {
      const r = JSON.parse(await fetchText(`/api/sessions?q=${q}`)) as SessionListResponse;
      expect(r.hits?.length, q).toBeGreaterThan(0);
    }
    const all = seen.join('\n');
    expect(all.toLowerCase()).not.toContain('me@secret.example');
    expect(all).not.toContain('org_secret');
    expect(all).toContain('[redacted:email]');
    expect(all).toContain('[redacted:account]');
    expect((await get<SessionListResponse>('/api/sessions?q=ME@SECRET.EXAMPLE')).hits).toEqual([]);
  });

  it('rejects invalid cursors and malformed escapes with 400', async () => {
    await get('/api/sessions?cursor=garbage', 400);
    const r = await app.request('/api/turns/%E0%A4%A');
    expect(r.status).toBeLessThan(500);
  });

  it('rejects requests addressed to a foreign Host (DNS rebinding)', async () => {
    const guarded = createApp({
      query: storage.query,
      blobs: storage.blobs,
      allowedHosts: () => ['127.0.0.1:3090', 'localhost:3090'],
    });
    const at = async (host: string) =>
      (await guarded.request('/api/status', { headers: { host } })).status;
    expect(await at('127.0.0.1:3090')).toBe(200);
    expect(await at('localhost:3090')).toBe(200);
    expect(await at('evil.example:3090')).toBe(403);
    expect(await at('127.0.0.1:3091')).toBe(403);
    expect((await guarded.request('/api/status')).status).toBe(403);
  });

  it('serves the SPA for app routes but 404s missing assets', async () => {
    const web = tmp();
    mkdirSync(join(web, 'assets'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>x</title>');
    writeFileSync(join(web, 'assets', 'app.js'), 'export {}');
    const site = createApp({ query: storage.query, blobs: storage.blobs, webDir: web });
    expect((await site.request('/sessions/x')).status).toBe(200);
    expect((await site.request('/assets/app.js')).status).toBe(200);
    expect((await site.request('/assets/missing.js')).status).toBe(404);
    expect((await site.request('/%E0%A4%A')).status).toBe(400);
  });

  it('reports live updates as not implemented without a hub, unknown routes as 404', async () => {
    await get('/api/stream', 501);
    await get('/api/cleanup', 501);
    await get('/api/nope', 404);
    const st = await get<{ ok: boolean }>('/api/status');
    expect(st.ok).toBe(true);
  });
});

describe('M2 context routes (compaction-full fixture)', () => {
  const FULL = 'claude:84210e8c-5014-42d7-b8ea-af2a43bafdcd';
  let storage: Storage;
  let app: ReturnType<typeof createApp>;
  const get = async <T>(path: string, status = 200): Promise<T> => {
    const r = await app.request(path);
    expect(r.status, `${path}: ${await r.clone().text()}`).toBe(status);
    return (await r.json()) as T;
  };

  beforeAll(async () => {
    const root = tmp();
    copyTree(join(FIXTURES, 'compaction-full'), root);
    storage = await createSqliteStorage({ path: join(tmp(), 'observer.db') });
    await storage.migrate();
    await ingestRoot(storage, root);
    app = createApp({ query: storage.query, blobs: storage.blobs });
  });
  afterAll(async () => {
    await storage.close();
  });

  it('serves the curve with its compaction, the compaction detail and context at a step', async () => {
    const sid = encodeURIComponent(FULL);
    const curve = await get<ContextCurve>(`/api/sessions/${sid}/curve`);
    expect(curve.compactions).toHaveLength(1);
    const k = curve.compactions[0];
    expect(k).toMatchObject({ preTokens: 208861, postTokens: 12422, trigger: 'auto' });
    const d = await get<CompactionDetail>(
      `/api/compactions/${encodeURIComponent(compactionId(FULL as SessionId, 0))}`,
    );
    expect(d.compaction.sessionId).toBe(FULL);
    expect(d.shadowedItems.length).toBeGreaterThan(0);
    expect(d.keptItems.length).toBeGreaterThan(0);
    expect(d.summary?.kind).toBe('summary');
    const step = k?.afterStepSeq ?? 0;
    const ctxAt = await get<ContextSnapshot>(`/api/sessions/${sid}/context?step=${step}`);
    expect(ctxAt.stepSeq).toBe(step);
    expect(ctxAt.items.length).toBeGreaterThan(0);
    expect(ctxAt.reportedTokens).toBe(curve.points[step]?.contextTokens);
    await get(`/api/sessions/${sid}/context?step=99999`, 404);
    await get(`/api/sessions/${sid}/context`, 400);
    await get(`/api/sessions/${sid}/context?step=-1`, 400);
    await get(`/api/sessions/${sid}/context?step=1e1`, 400);
    await get(`/api/sessions/${sid}/context?step=0x1`, 400);
    await get(
      `/api/sessions/${encodeURIComponent('claude:00000000-0000-4000-8000-00000000dead')}/curve`,
      404,
    );
    await get('/api/compactions/garbage', 400);
    await get(`/api/compactions/${encodeURIComponent(compactionId(FULL as SessionId, 9))}`, 404);
  });

  it('diffs request headers across the session', async () => {
    const hashes = new Set<string>();
    for (const t of await storage.query.getTurns(FULL as SessionId)) {
      const d = await storage.query.getTurnDetail(turnId(FULL as SessionId, t.seq));
      for (const s of d.steps) if (s.requestHeaderHash) hashes.add(s.requestHeaderHash);
    }
    const [a, b] = [...hashes];
    if (!a) throw new Error('no headers');
    const diff = await get<HeaderDiff>(`/api/headers/diff?a=${a}&b=${b ?? a}`);
    expect(diff.a.hash).toBe(a);
    expect(Array.isArray(diff.toolsChanged)).toBe(true);
    await get(`/api/headers/diff?a=${a}`, 400);
    await get(`/api/headers/diff?a=${a}&b=${'0'.repeat(64)}`, 404);
  });

  it('masks account values in the M2 responses and keeps ids intact', async () => {
    const real0 = storage.query;
    const values = ['user1@example.com'];
    const query = new Proxy(real0, {
      get(target, key) {
        if (key === 'privateValues') return async () => values;
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const masked = createApp({ query, blobs: storage.blobs });
    const sid = encodeURIComponent(FULL);
    const texts: string[] = [];
    for (const path of [
      `/api/sessions/${sid}/curve`,
      `/api/compactions/${encodeURIComponent(compactionId(FULL as SessionId, 0))}`,
      `/api/sessions/${sid}/context?step=0`,
    ]) {
      const r = await masked.request(path);
      expect(r.status).toBe(200);
      texts.push(await r.text());
    }
    const all = texts.join('\n');
    expect(all).not.toContain('user1@example.com');
    expect(all).toContain(FULL);
  });
});

describe('rebuild from the raw archive when the source is gone', () => {
  const FULL = 'claude:84210e8c-5014-42d7-b8ea-af2a43bafdcd' as SessionId;
  /** Query results plus every compaction and context snapshot; the session status left out. */
  const full = async (storage: Storage) => {
    const snap = (await snapshot(storage, [FULL])) as Record<string, { session: object }>;
    const s = snap[FULL];
    if (s) s.session = { ...s.session, status: 'x' };
    const curve = await storage.query.getContextCurve(FULL);
    const contexts = [];
    for (const p of curve.points) contexts.push(await storage.query.getContextAt(FULL, p.stepSeq));
    const comps = [];
    for (const c of curve.compactions)
      comps.push(await storage.query.getCompaction(compactionId(FULL, c.seq)));
    return { snap, contexts, comps };
  };
  const setup = async () => {
    const root = tmp();
    copyTree(join(FIXTURES, 'compaction-full'), root);
    const path = join(tmp(), 'observer.db');
    const storage = await createSqliteStorage({ path });
    await storage.migrate();
    await ingestRoot(storage, root);
    const file = (await storage.ingest.listFiles())[0];
    if (!file) throw new Error('no file');
    return { root, path, storage, file };
  };
  /** Pretends the rows were written by an older adapter (what an ADAPTER_VERSION bump sees). */
  const makeStale = (path: string, sql: string) => {
    const db = new DatabaseSync(path);
    db.exec(`UPDATE files SET adapter_version = 1; ${sql}`);
    db.close();
  };

  it('re-imports from raw_chunks and equals a rebuild with the source present', async () => {
    const a = await setup();
    const b = await setup();
    try {
      // A: source present, adapter bumped → ordinary rebuild from the file.
      makeStale(a.path, '');
      const ca = new Coordinator({
        repo: a.storage.ingest,
        roots: { claudeCode: [a.root], codex: [] },
      });
      await ca.scanOnce();
      await ca.stop();
      // B: source deleted, then the adapter bumped → rebuild from the archive.
      rmSync(b.file.path);
      const cb = new Coordinator({
        repo: b.storage.ingest,
        roots: { claudeCode: [b.root], codex: [] },
      });
      await cb.scanOnce();
      expect((await b.storage.ingest.listFiles())[0]?.status).toBe('missing');
      await cb.stop();
      makeStale(b.path, '');
      // The check runs at startup: a new process (coordinator) after the adapter bump.
      const cb2 = new Coordinator({
        repo: b.storage.ingest,
        roots: { claudeCode: [b.root], codex: [] },
      });
      await cb2.scanOnce();
      await cb2.stop();
      const after = (await b.storage.ingest.listFiles())[0];
      expect(after).toMatchObject({ status: 'missing', adapterVersion: CLAUDE_VERSION });
      const [sa, sb] = [await full(a.storage), await full(b.storage)];
      expect(sb).toEqual(sa);
      expect(sb.contexts.at(-1)?.items.length).toBeGreaterThan(100);
      const list = await b.storage.query.listSessions({ rootsOnly: false }, { limit: 5 });
      expect(list.find((s) => s.id === FULL)?.status).toBe('source_missing');
    } finally {
      await a.storage.close();
      await b.storage.close();
    }
  });

  /** Source present (A) vs deleted (B); returns A's rebuilt query results as the reference. */
  const reference = async () => {
    const a = await setup();
    try {
      makeStale(a.path, '');
      const c = new Coordinator({
        repo: a.storage.ingest,
        roots: { claudeCode: [a.root], codex: [] },
      });
      await c.scanOnce();
      await c.stop();
      return await full(a.storage);
    } finally {
      await a.storage.close();
    }
  };
  const deleted = async () => {
    const b = await setup();
    rmSync(b.file.path);
    const c = new Coordinator({
      repo: b.storage.ingest,
      roots: { claudeCode: [b.root], codex: [] },
    });
    await c.scanOnce();
    await c.stop();
    makeStale(b.path, '');
    return b;
  };
  const restart = async (b: Awaited<ReturnType<typeof setup>>) => {
    const c = new Coordinator({
      repo: b.storage.ingest,
      roots: { claudeCode: [b.root], codex: [] },
    });
    await c.scanOnce();
    await c.stop();
  };

  it('recovers on the next start after a crash right after the rows were dropped', async () => {
    const ref = await reference();
    const b = await deleted();
    try {
      // The crash: rebuildSession committed, the replay never ran.
      await b.storage.ingest.rebuildSession(FULL, { fromArchive: true });
      expect((await b.storage.query.getContextCurve(FULL)).points).toHaveLength(0);
      expect((await b.storage.ingest.readRawArchive(b.file.fileId))?.length).toBe(b.file.size);
      await restart(b);
      expect(await full(b.storage)).toEqual(ref);
      expect((await b.storage.ingest.listFiles())[0]).toMatchObject({
        status: 'missing',
        adapterVersion: CLAUDE_VERSION,
      });
    } finally {
      await b.storage.close();
    }
  });

  it('recovers on the next start after a crash in the middle of the replay', async () => {
    const ref = await reference();
    const b = await deleted();
    try {
      let commits = 0;
      const crashing = new Proxy(b.storage.ingest, {
        get(target, key) {
          const v = Reflect.get(target, key);
          if (key === 'commitBatch')
            return (batch: Parameters<typeof target.commitBatch>[0]) => {
              if (++commits === 3) throw new Error('crash');
              return target.commitBatch(batch);
            };
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const c = new Coordinator({
        repo: crashing,
        roots: { claudeCode: [b.root], codex: [] },
        limits: { lines: 100 },
      });
      await c.scanOnce();
      await c.stop();
      expect(commits).toBe(3);
      const partial = (await b.storage.ingest.listFiles())[0];
      expect(partial?.adapterVersion).toBe(0); // stale until the last batch
      expect(partial?.committedOffset).toBeGreaterThan(0);
      expect(partial?.committedOffset).toBeLessThan(b.file.size);
      // The partial session reads as outdated and source_missing (the banner's condition).
      const mid = (await b.storage.query.listSessions({ rootsOnly: false }, { limit: 5 })).find(
        (s) => s.id === FULL,
      );
      expect(mid).toMatchObject({ adapterVersion: 0, status: 'source_missing' });
      const node = (await b.storage.query.getSessionTree(FULL))[0];
      expect(node?.session.adapterVersion).toBe(0);
      await restart(b);
      expect(await full(b.storage)).toEqual(ref);
      const done = (await b.storage.query.listSessions({ rootsOnly: false }, { limit: 5 })).find(
        (s) => s.id === FULL,
      );
      expect(done).toMatchObject({ adapterVersion: CLAUDE_VERSION, status: 'source_missing' });
    } finally {
      await b.storage.close();
    }
  });

  it('keeps refusing when the archive has a gap', async () => {
    const b = await setup();
    try {
      rmSync(b.file.path);
      const c = new Coordinator({
        repo: b.storage.ingest,
        roots: { claudeCode: [b.root], codex: [] },
      });
      await c.scanOnce();
      makeStale(b.path, 'DELETE FROM raw_chunks WHERE start_offset = 0;');
      // Taken after the bump: the summary's adapterVersion is the files' minimum (1 now).
      const before = await full(b.storage);
      expect(await b.storage.ingest.readRawArchive(b.file.fileId)).toBeNull();
      await c.scanOnce();
      await expect(c.rebuild(FULL)).rejects.toBeInstanceOf(SourceMissingError);
      await c.stop();
      expect(await full(b.storage)).toEqual(before);
      expect((await b.storage.ingest.listFiles())[0]?.adapterVersion).toBe(1);
    } finally {
      await b.storage.close();
    }
  });
});

describe('back-to-back compactions (synthetic transcript)', () => {
  it('reports no size for an epoch no request saw and lists both on the curve', async () => {
    const uuid = '11111111-2222-4333-8444-555555555555';
    const sid = `claude:${uuid}` as SessionId;
    const root = tmp();
    mkdirSync(join(root, 'p'), { recursive: true });
    let n = 0;
    const u = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    const ts = (i: number) => new Date(1_800_000_000_000 + i * 1000).toISOString();
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000 };
    const recs: object[] = [];
    const prompt = (text: string) =>
      recs.push({
        type: 'user',
        uuid: u(),
        promptSource: 'typed',
        timestamp: ts(n),
        message: { role: 'user', content: text },
      });
    const answer = (id: string, ctx: number) =>
      recs.push({
        type: 'assistant',
        uuid: u(),
        timestamp: ts(n),
        message: {
          id,
          role: 'assistant',
          model: 'm',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { ...usage, cache_read_input_tokens: ctx },
        },
      });
    const compact = (pre: number) => {
      recs.push({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: u(),
        timestamp: ts(n),
        compactMetadata: { trigger: 'auto', preTokens: pre, postTokens: 100 },
      });
      recs.push({
        type: 'user',
        uuid: u(),
        isCompactSummary: true,
        timestamp: ts(n),
        message: { role: 'user', content: 'summary' },
      });
    };
    prompt('a');
    answer('msg_1', 5000);
    compact(5000);
    compact(200);
    prompt('b');
    answer('msg_2', 300);
    writeFileSync(
      join(root, 'p', `${uuid}.jsonl`),
      `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`,
    );
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    try {
      await ingestRoot(storage, root);
      const curve = await storage.query.getContextCurve(sid);
      expect(curve.compactions.map((c) => [c.afterStepSeq, c.beforeStepSeq])).toEqual([
        [0, 1],
        [0, 1],
      ]);
      expect(curve.points[1]?.compactionSeqs).toEqual([0, 1]);
      const first = await storage.query.getCompaction(compactionId(sid, 0));
      // Epoch 1 was replaced before any request: nothing of it reached step 1.
      expect(first.after.reportedTokens).toBeNull();
      expect(first.after.items).toEqual([]);
      const second = await storage.query.getCompaction(compactionId(sid, 1));
      expect(second.before.items.map((i) => i.kind)).toEqual(['summary']);
      expect(second.after.reportedTokens).toBe(curve.points[1]?.contextTokens);
      expect(second.after.items[0]?.kind).toBe('summary');
    } finally {
      await storage.close();
    }
  });
});

describe('config', () => {
  it('applies defaults, the file and flags in that order', () => {
    const c = resolveConfig(
      parseConfig('{"port": 4000, "sources": {"codex": {"enabled": false}}}'),
      { db: '~/x.db' },
      '/home/u',
    );
    expect(c).toMatchObject({
      port: 4000,
      dbPath: '/home/u/x.db',
      claudeRoots: ['/home/u/.claude/projects'],
      codexRoots: [],
      claudeSessionsDirs: ['/home/u/.claude/sessions'],
      pollIntervalMs: 3000,
    });
    expect(resolveConfig({}, { port: 1234 }, '/h').port).toBe(1234);
  });

  it('rejects invalid config with a clear message', () => {
    expect(() => parseConfig('{"port": "x"}')).toThrow(ConfigError);
    expect(() => parseConfig('{"bogus": 1}')).toThrow(/bogus|Unrecognized/);
    expect(() => parseConfig('{')).toThrow(/invalid JSON/);
  });
});

describe('privacy', () => {
  it('removes account fields at any depth', () => {
    expect(
      stripPrivate({ a: 1, creator_user_id: 'x', nested: [{ organizationUuid: 'o', keep: true }] }),
    ).toEqual({ a: 1, nested: [{ keep: true }] });
  });

  it('masks UUIDs case-insensitively and a distinctive local part on its own', () => {
    const values = [
      'jdoe.private@corp.example',
      '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
      'admin@x.io',
    ];
    expect(redactValues('org 0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D here', values)).toBe(
      'org [redacted:account] here',
    );
    expect(redactValues('mail JDoe.Private@Corp.Example now', values)).toBe(
      'mail [redacted:email] now',
    );
    expect(redactValues('handle jdoe.private, /Users/jdoe.private/x', values)).toBe(
      'handle [redacted:email], /Users/[redacted:email]/x',
    );
    // Only whole words: a longer token containing it is left alone.
    expect(redactValues('jdoe.privateer', values)).toBe('jdoe.privateer');
    // Common or short local parts are not masked on their own.
    expect(redactValues('admin panel', values)).toBe('admin panel');
    expect(containsPrivateValue('JDOE.PRIVATE', values)).toBe(true);
  });
});

describe('masking keeps identifiers intact', () => {
  it('a user whose e-mail local part is `claude` still gets working session ids and links', async () => {
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const root = tmp();
    copyTree(join(FIXTURES, 'subagent'), root);
    await ingestRoot(storage, root);
    // Methods use private class fields, so forward them to the real instance.
    const real0 = storage.query;
    const query = new Proxy(real0, {
      get(target, key) {
        if (key === 'privateValues')
          return async () => ['claude@corp.example', 'agent@corp.example'];
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const app = createApp({ query, blobs: storage.blobs });
    const list = (await (
      await app.request('/api/sessions?roots=false')
    ).json()) as SessionListResponse;
    const real = (await storage.query.listSessions({ rootsOnly: false }, { limit: 50 })).map(
      (s) => s.id,
    );
    expect(list.sessions.map((s) => s.id).sort()).toEqual([...real].sort());
    const root0 = list.sessions.find((s) => s.depth === 0);
    if (!root0) throw new Error('no root');
    const r = await app.request(`/api/sessions/${encodeURIComponent(root0.id)}/tree`);
    expect(r.status).toBe(200);
    const tree = (await r.json()) as SessionNode[];
    const child = tree.find((n) => n.session.depth > 0);
    expect(child?.session.rootSessionId).toBe(root0.id);
    expect(child?.link?.parentSessionId).toBe(root0.id);
    expect(child?.session.id).toMatch(/^claude:[0-9a-f-]{36}\/agent-/);
    const turns = (await (
      await app.request(`/api/sessions/${encodeURIComponent(root0.id)}/turns`)
    ).json()) as Turn[];
    const t0 = turns[0];
    if (!t0) throw new Error('no turns');
    expect(t0.sessionId).toBe(root0.id);
    const d = await app.request(`/api/turns/${encodeURIComponent(turnId(root0.id, t0.seq))}`);
    expect(d.status).toBe(200);
    const detail = (await d.json()) as TurnDetail;
    for (const c of detail.toolCalls) {
      if (c.subagentSessionId) expect(real).toContain(c.subagentSessionId);
    }
    await storage.close();
  });

  it('keeps identifier-shaped values intact and masks everything else, whatever the key', () => {
    const values = ['af0903e4@corp.example'];
    const sid = 'claude:af0903e4-1111-4111-8111-111111111111';
    const ids = {
      id: `${sid}#t3`,
      sessionId: `${sid}/agent-a0123456789abcdef`,
      nextCursor: `1700000000000|${sid}`,
      requestHeaderHash: `af0903e4${'0'.repeat(56)}`,
      nativeCallId: 'toolu_01AbCdEfGhIjKlMnOpQrStUv',
      nativeRequestId: 'req_011CabcdefghijklmnopQRST',
      nativeId: 'af0903e4-2222-4222-8222-222222222222',
      childNativeId: 'agent-a0123456789abcdef',
      list: [`${sid}#k0`],
      // Ids that contain the local part next to digits / `-` / `_` (now boundaries).
      agentWithLp: 'agent-aaf0903e4af0903e4',
      subWithLp: `${sid}/agent-aaf0903e4af0903e4#t2`,
      cursorWithLp: `1700000000000|${sid}/agent-af0903e41234abcd5`,
      toolWithLp: 'toolu_01af0903e4AbCdEfGhIjKlMn',
      hashWithLp: `${'1'.repeat(8)}af0903e4${'2'.repeat(48)}`,
    };
    expect(scrubPrivate(ids, values, { keepIds: true })).toEqual(ids);
    const out = scrubPrivate(
      {
        text: 'see x:af0903e4 and af0903e4@corp.example',
        id: 'x:af0903e4',
        input: { ref: 'af0903e4/fix', id: 'af0903e4', cursor: 'af0903e4' },
        // Not ids: the grammar no longer accepts any suffix.
        fake: ['toolu_af0903e4', 'agent-af0903e4', `${sid}/agent-af0903e4`, 'feature-af0903e4'],
      },
      values,
      { keepIds: true },
    );
    expect(out).toEqual({
      text: 'see x:[redacted:email] and [redacted:email]',
      id: 'x:[redacted:email]',
      input: { ref: '[redacted:email]/fix', id: '[redacted:email]', cursor: '[redacted:email]' },
      fake: [
        'toolu_[redacted:email]',
        'agent-[redacted:email]',
        'claude:[redacted:email]-1111-4111-8111-111111111111/agent-[redacted:email]',
        'feature-[redacted:email]',
      ],
    });
    // A whole account value is masked in any field, inside ids too.
    expect(scrubPrivate({ id: 'af0903e4@corp.example' }, values, { keepIds: true })).toEqual({
      id: '[redacted:email]',
    });
    const acct = 'af0903e4-1111-4111-8111-111111111111';
    expect(scrubPrivate({ sessionId: sid }, [acct], { keepIds: true }).sessionId).not.toContain(
      acct,
    );
  });

  it('masks private values hidden in id-like strings (regressions)', () => {
    const out = scrubPrivate(
      {
        input: { ref: 'jdoeexample/fix', id: 'jdoeexample', cursor: 'jdoeexample' },
        a: { ref: 'req_acct98765432' },
        b: [
          'agent-jdoeexample',
          'feature-jdoeexample',
          'toolu_jdoeexample',
          'x.jdoeexample+y',
          'x+jdoeexample',
          'a+jdoeexample',
          '+jdoeexample',
          '%2Bjdoeexample',
          '%2FUsers%2Fjdoeexample%2Fx',
          '%40jdoeexample',
          '1jdoeexample',
          'jdoeexample1',
          'jdoeexample2026',
          '+jdoeexample-x',
        ],
        // Letter-adjacent: a different word, left alone.
        c: ['xjdoeexample', 'jdoeexamplex'],
      },
      ['jdoeexample@gmail.com', 'acct98765432'],
      { keepIds: true },
    );
    const { c, ...masked } = out as typeof out & { c: string[] };
    expect(c).toEqual(['xjdoeexample', 'jdoeexamplex']);
    const text = JSON.stringify(masked);
    expect(text).not.toContain('jdoeexample');
    expect(text).not.toContain('acct98765432');
  });
});

describe('masking failures', () => {
  it('fails closed with 500 when the private values cannot be loaded', async () => {
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const query = Object.create(storage.query) as Storage['query'];
    query.privateValues = () => Promise.reject(new Error('db gone'));
    const app = createApp({ query, blobs: storage.blobs });
    const r = await app.request('/api/sessions');
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({
      error: { code: 'internal', message: 'privacy filter unavailable' },
    });
    await storage.close();
  });

  it('masks values in non-UTF-8 and binary blobs and serves them no-store', async () => {
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const bytes = new Uint8Array([
      0xff,
      0xfe,
      ...Buffer.from('id=0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D;', 'latin1'),
      0x80,
    ]);
    const ref = await storage.blobs.put(bytes, 'application/octet-stream');
    const query = Object.create(storage.query) as Storage['query'];
    query.privateValues = async () => ['0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'];
    const app = createApp({ query, blobs: storage.blobs });
    const r = await app.request(`/api/blobs/${ref.hash}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const out = Buffer.from(await r.arrayBuffer());
    expect(out.toString('latin1')).not.toMatch(/0a1b2c3d/i);
    expect(out.toString('latin1')).toContain('[redacted:account]');
    expect(out[0]).toBe(0xff);
    expect(out.at(-1)).toBe(0x80);
    await storage.close();
  });
});
