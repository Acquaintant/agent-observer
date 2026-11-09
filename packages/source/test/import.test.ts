/** Explicit imports (design.md §5.4 step 8): which files are taken, and how they are recognised. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { collectImportFiles, sniffSessionFile } from '../src/import';

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ao-import-')));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const UUID = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';
const OTHER = '11111111-2222-4333-8444-555555555555';
const codexMeta = (id: string) =>
  `${JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id, cwd: '/w' } })}\n`;
const claudeLine = (sessionId: string, extra: object = {}) =>
  `${JSON.stringify({ type: 'user', sessionId, uuid: 'u1', parentUuid: null, ...extra })}\n`;

describe('collectImportFiles', () => {
  it('takes regular .jsonl / .jsonl.zst files, walks directories, never follows links inside', async () => {
    const d = tmp();
    mkdirSync(join(d, 'a', 'b'), { recursive: true });
    mkdirSync(join(d, 'elsewhere'));
    for (const f of ['a/1.jsonl', 'a/b/2.jsonl.zst', 'a/notes.txt', 'a/x.json', 'a/b/y.jsonl.bak'])
      writeFileSync(join(d, f), 'x');
    writeFileSync(join(d, 'elsewhere', 'secret.jsonl'), 'x');
    writeFileSync(join(d, 'elsewhere', 'auth.json'), 'x');
    // Links inside a walked directory: to a directory, to a session file, to another file.
    symlinkSync(join(d, 'elsewhere'), join(d, 'a', 'linked-dir'));
    symlinkSync(join(d, 'elsewhere', 'secret.jsonl'), join(d, 'a', 'linked.jsonl'));
    symlinkSync(join(d, 'elsewhere', 'auth.json'), join(d, 'a', 'b', 'trick.jsonl'));
    const r = await collectImportFiles([join(d, 'a')]);
    expect(r.files).toEqual([join(d, 'a', '1.jsonl'), join(d, 'a', 'b', '2.jsonl.zst')]);
    expect(r.skipped).toEqual([]);
  });

  it('a path given by name: its target decides; duplicates collapse; bad paths are reported', async () => {
    const d = tmp();
    writeFileSync(join(d, 'real.jsonl'), 'x');
    writeFileSync(join(d, 'auth.json'), 'x');
    symlinkSync(join(d, 'real.jsonl'), join(d, 'alias.jsonl'));
    symlinkSync(join(d, 'auth.json'), join(d, 'trick.jsonl'));
    mkdirSync(join(d, 'dir.jsonl'));
    const r = await collectImportFiles([
      join(d, 'real.jsonl'),
      join(d, 'alias.jsonl'),
      join(d, 'trick.jsonl'),
      join(d, 'auth.json'),
      join(d, 'gone.jsonl'),
      'rel/x.jsonl',
      '',
      `${d}/x\0.jsonl`,
    ]);
    expect(r.files).toEqual([join(d, 'real.jsonl')]);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      'not a .jsonl / .jsonl.zst file',
      'not a .jsonl / .jsonl.zst file',
      'not found',
      'not an absolute path',
      'not an absolute path',
      'not an absolute path',
    ]);
  });

  it('stops at the file limit and at the depth limit', async () => {
    const d = tmp();
    let deep = d;
    for (let i = 0; i < 4; i++) {
      deep = join(deep, `l${i}`);
      mkdirSync(deep);
      writeFileSync(join(deep, `f${i}.jsonl`), 'x');
    }
    // What is left out is counted, not dropped silently.
    mkdirSync(join(d, 'l0', 'l1', 'other'));
    const shallow = await collectImportFiles([d], { maxDepth: 2 });
    expect(shallow.files).toHaveLength(2);
    expect(shallow.skipped).toEqual([
      { path: d, reason: '2 directories more than 2 levels down not searched' },
    ]);
    const capped = await collectImportFiles([d, join(d, 'l0')], { maxFiles: 3 });
    expect(capped.files).toHaveLength(3);
    expect(capped.skipped).toEqual([
      { path: d, reason: '1 file(s) beyond the limit of 3 per import not imported' },
    ]);
    expect((await collectImportFiles([d])).skipped).toEqual([]);
  });
});

describe('sniffSessionFile', () => {
  const file = (r: Awaited<ReturnType<typeof sniffSessionFile>>) => ('file' in r ? r.file : r);

  it('recognises a Codex rollout by its session_meta, plain or compressed, under any name', async () => {
    const d = tmp();
    const plain = join(d, 'thread.jsonl');
    writeFileSync(plain, `${codexMeta(UUID)}{"type":"event_msg","payload":{}}\n`);
    expect(file(await sniffSessionFile(plain))).toEqual({
      agent: 'codex',
      path: plain,
      rootPath: 'import:codex',
      imported: true,
      role: 'main',
      codec: 'none',
      nativeSessionId: UUID,
    });
    const zst = join(d, 'thread.jsonl.zst');
    writeFileSync(zst, zstdCompressSync(Buffer.from(codexMeta(UUID.toUpperCase()))));
    expect(file(await sniffSessionFile(zst))).toMatchObject({
      agent: 'codex',
      codec: 'zstd',
      nativeSessionId: UUID,
    });
    // Codex's own file name keeps the id of the name (what a configured root would use).
    const named = join(d, `rollout-2026-01-01T00-00-00-${OTHER}.jsonl`);
    writeFileSync(named, codexMeta(UUID));
    expect(file(await sniffSessionFile(named))).toMatchObject({ nativeSessionId: OTHER });
  });

  it('recognises Claude transcripts: main by sessionId, subagent by isSidechain + agentId', async () => {
    const d = tmp();
    const main = join(d, 'whatever.jsonl');
    writeFileSync(main, `{"type":"summary","summary":"s"}\n${claudeLine(UUID)}`);
    expect(file(await sniffSessionFile(main))).toMatchObject({
      agent: 'claude-code',
      role: 'main',
      rootPath: 'import:claude-code',
      nativeSessionId: UUID,
    });
    const named = join(d, `${OTHER}.jsonl`);
    writeFileSync(named, claudeLine(UUID));
    expect(file(await sniffSessionFile(named))).toMatchObject({ nativeSessionId: OTHER });
    const sub = join(d, 'agent-abc123.jsonl');
    writeFileSync(sub, claudeLine(UUID, { isSidechain: true, agentId: 'abc123' }));
    writeFileSync(join(d, 'agent-abc123.meta.json'), '{"agentType":"Explore"}');
    expect(file(await sniffSessionFile(sub))).toMatchObject({
      role: 'subagent',
      nativeSessionId: UUID,
      subagentId: 'abc123',
      meta: { agentType: 'Explore' },
    });
  });

  it('says why a file is not a session file, without quoting it', async () => {
    const d = tmp();
    const cases: [string, string | Buffer, string][] = [
      ['empty.jsonl', '', 'not recognized as a Claude Code transcript or a Codex rollout'],
      [
        'junk.jsonl',
        '{"secret":"TOP"}\nnot json\n',
        'not recognized as a Claude Code transcript or a Codex rollout',
      ],
      ['bad.jsonl.zst', 'this is not zstd', 'cannot be read (not a valid zstd file?)'],
      ['x.json', '{}', 'not a .jsonl / .jsonl.zst file'],
    ];
    for (const [name, body, reason] of cases) {
      const p = join(d, name);
      writeFileSync(p, body);
      expect(await sniffSessionFile(p), name).toEqual({ reason });
    }
    expect(await sniffSessionFile(join(d, 'gone.jsonl'))).toEqual({ reason: 'cannot be read' });
  });

  it("a forced agent still needs that agent's session id", async () => {
    const d = tmp();
    const codex = join(d, 'c.jsonl');
    writeFileSync(codex, codexMeta(UUID));
    expect(await sniffSessionFile(codex, 'claude-code')).toEqual({
      reason: 'no Claude Code session id (no sessionId record, no id in the name)',
    });
    const claude = join(d, 'm.jsonl');
    writeFileSync(claude, claudeLine(UUID));
    expect(await sniffSessionFile(claude, 'codex')).toEqual({
      reason: 'no Codex thread id (no session_meta record, no id in the name)',
    });
    // A first record too large to sniff: the name and the forced agent are enough.
    const big = join(d, `${OTHER}.jsonl`);
    writeFileSync(big, `{"type":"user","blob":"${'x'.repeat(1_200_000)}"}\n`);
    expect(await sniffSessionFile(big)).toEqual({
      reason: 'not recognized as a Claude Code transcript or a Codex rollout',
    });
    expect(file(await sniffSessionFile(big, 'claude-code'))).toMatchObject({
      agent: 'claude-code',
      nativeSessionId: OTHER,
    });
  });
});
