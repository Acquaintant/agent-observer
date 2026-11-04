import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODEX_LIVE_MS,
  classifyCodexPath,
  codexLive,
  discoverCodex,
  pickCodexPrimaries,
  readZstd,
  tailFingerprintOf,
  ZstdLines,
  zstdContentSize,
  zstdHeaderSize,
} from '../src/index';

const A = '01a15767-13f8-7172-b2bb-faba581deb17';
const B = '01a157ee-e427-78f2-bcd2-496f9f45080c';
const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ao-codex-src-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('codex discovery', () => {
  it('classifies rollout files, .jsonl and .jsonl.zst', () => {
    const root = '/h/.codex/sessions';
    expect(
      classifyCodexPath(root, `${root}/2026/10/20/rollout-2026-10-20T11-42-16-${A}.jsonl`),
    ).toMatchObject({
      agent: 'codex',
      role: 'main',
      codec: 'none',
      nativeSessionId: A,
    });
    expect(
      classifyCodexPath(root, `${root}/rollout-2026-10-20T11-42-16-${A.toUpperCase()}.jsonl.zst`),
    ).toMatchObject({
      codec: 'zstd',
      nativeSessionId: A,
    });
    expect(classifyCodexPath(root, `${root}/2026/notes.jsonl`)).toBeNull();
    expect(classifyCodexPath(root, `/elsewhere/rollout-x-${A}.jsonl`)).toBeNull();
  });

  it('finds rollouts in dated directories and flat archives', async () => {
    const root = tmp();
    mkdirSync(join(root, '2026/10/20'), { recursive: true });
    writeFileSync(join(root, `2026/10/20/rollout-2026-10-20T11-42-16-${A}.jsonl`), '{}\n');
    writeFileSync(
      join(root, `rollout-2026-10-20T14-10-36-${B}.jsonl.zst`),
      zstdCompressSync('{}\n'),
    );
    writeFileSync(join(root, 'other.txt'), 'x');
    const files = await discoverCodex(root);
    expect(files.map((f) => [f.nativeSessionId, f.codec])).toEqual([
      [A, 'none'],
      [B, 'zstd'],
    ]);
    expect(await discoverCodex(join(root, 'missing'))).toEqual([]);
  });
});

describe('zstd', () => {
  it('reads the declared content size and decompresses', async () => {
    const d = tmp();
    for (const n of [0, 5, 300, 70_000, 2_000_000]) {
      const p = join(d, `f${n}.zst`);
      const bytes = Buffer.alloc(n, 'a');
      writeFileSync(p, zstdCompressSync(bytes));
      expect(await zstdContentSize(p)).toBe(n);
      expect((await readZstd(p))?.length).toBe(n);
    }
    expect(zstdHeaderSize(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBeNull();
    expect(await readZstd(join(d, 'missing.zst'))).toBeNull();
    writeFileSync(join(d, 'bad.zst'), 'not zstd at all');
    await expect(readZstd(join(d, 'bad.zst'))).rejects.toThrow();
  });
});

describe('codex identity', () => {
  it('picks the longest copy of a thread; ties prefer .zst, then archived_sessions', async () => {
    const home = tmp();
    const sessions = join(home, 'sessions');
    const archived = join(home, 'archived_sessions');
    mkdirSync(join(sessions, '2026/10/20'), { recursive: true });
    mkdirSync(archived, { recursive: true });
    const full = Buffer.from('{"a":1}\n{"b":2}\n');
    const name = (id: string) => `rollout-2026-10-20T11-42-16-${id}.jsonl`;
    // A: the same bytes as .jsonl, .zst and an archived .zst.
    writeFileSync(join(sessions, '2026/10/20', name(A)), full);
    writeFileSync(join(sessions, '2026/10/20', `${name(A)}.zst`), zstdCompressSync(full));
    writeFileSync(join(archived, `${name(A)}.zst`), zstdCompressSync(full));
    // B: a resumed .jsonl extends its older .zst.
    writeFileSync(
      join(sessions, '2026/10/20', `${name(B)}.zst`),
      zstdCompressSync(full.subarray(0, 8)),
    );
    writeFileSync(join(sessions, '2026/10/20', name(B)), full);
    const groups = await pickCodexPrimaries([
      ...(await discoverCodex(sessions)),
      ...(await discoverCodex(archived)),
    ]);
    const a = groups.find((g) => g.nativeSessionId === A);
    expect(a?.primary.path).toBe(join(archived, `${name(A)}.zst`));
    expect(a?.others).toHaveLength(2);
    expect(a?.length).toBe(full.length);
    const b = groups.find((g) => g.nativeSessionId === B);
    expect(b?.primary.path).toBe(join(sessions, '2026/10/20', name(B)));
  });

  it('a live .jsonl that is a prefix of a longer copy does not replace it', async () => {
    const day = join(tmp(), 'sessions/2026/10/20');
    mkdirSync(day, { recursive: true });
    const name = `rollout-2026-10-20T11-42-16-${A}.jsonl`;
    const full = Buffer.from('{"a":1}\n{"b":2}\n{"c":3}\n');
    const old = Date.now() / 1000 - 3600;
    writeFileSync(join(day, `${name}.zst`), zstdCompressSync(full));
    utimesSync(join(day, `${name}.zst`), old, old);
    const now = Date.now() + 1000;
    // A shorter, recently written .jsonl whose bytes the .zst already holds: the .zst stays.
    writeFileSync(join(day, name), full.subarray(0, 16));
    let [g] = await pickCodexPrimaries(await discoverCodex(join(day, '../../..')), now);
    expect(g?.primary.path).toBe(join(day, `${name}.zst`));
    // Diverged (not a prefix): the live .jsonl is the session (case E).
    writeFileSync(join(day, name), Buffer.from('{"a":1}\n{"X":9}\n'));
    // Same size as before: a new mtime is what tells the cached prefix check to look again.
    utimesSync(join(day, name), Date.now() / 1000 - 30, Date.now() / 1000 - 30);
    [g] = await pickCodexPrimaries(await discoverCodex(join(day, '../../..')), now);
    expect(g?.primary.path).toBe(join(day, name));
    expect(g?.candidates.map((f) => f.codec)).toEqual(['none', 'zstd']);
  });

  it('ZstdLines fingerprints a start offset on a decoder piece boundary', async () => {
    const dir = tmp();
    // Lines ending exactly at 256 KiB (the decoder's piece size), then more.
    const piece = 256 * 1024;
    const line = `${'x'.repeat(1023)}\n`;
    const data = Buffer.from(line.repeat((2 * piece) / 1024));
    const path = join(dir, 'a.jsonl.zst');
    writeFileSync(path, zstdCompressSync(data));
    const z = new ZstdLines(path);
    for await (const _ of z.lines({ offset: piece, line: piece / 1024, fileId: 1 })) {
      // drain
    }
    expect(z.tailFp(piece)).toBe(tailFingerprintOf(data, piece));
    expect(z.tailFp(piece)).not.toBeNull();
  });

  it('a .jsonl is live while recently modified; a .zst never is', () => {
    expect(codexLive('none', 1000, 1000 + CODEX_LIVE_MS - 1)).toBe(true);
    expect(codexLive('none', 1000, 1000 + CODEX_LIVE_MS)).toBe(false);
    expect(codexLive('zstd', 1000, 1000)).toBe(false);
  });
});
