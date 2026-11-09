/** The one way a source file is opened (design.md §6): what it refuses, and that nothing hangs. */
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { headHash, statFile, tailFingerprint } from '../src/fingerprint';
import { isSourceFileSync, openSourceFile, readSourceSlice } from '../src/open';
import { hasCompleteLine, readLines, readRange } from '../src/reader';
import { readZstd, ZstdLines, zstdContentSize, zstdValidate } from '../src/zstd';

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ao-open-')));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TEXT = '{"a":1}\n{"b":2}\n';
const within = <T>(p: Promise<T>, ms = 2000): Promise<T | 'hung'> =>
  Promise.race([p, new Promise<'hung'>((r) => setTimeout(() => r('hung'), ms))]);

async function drain(it: AsyncIterable<unknown>): Promise<string> {
  try {
    for await (const _ of it) {
      // just read
    }
    return 'read';
  } catch {
    return 'refused';
  }
}

describe('openSourceFile', () => {
  it('opens a regular file; refuses a symlink, a FIFO, a directory and a missing path — in every reader', async () => {
    const d = tmp();
    const real = join(d, 'real.jsonl');
    writeFileSync(real, TEXT);
    const zst = join(d, 'real.jsonl.zst');
    writeFileSync(zst, zstdCompressSync(Buffer.from(TEXT)));
    const link = join(d, 'link.jsonl');
    symlinkSync(real, link);
    const zlink = join(d, 'link.jsonl.zst');
    symlinkSync(zst, zlink);
    const fifo = join(d, 'fifo.jsonl');
    execFileSync('mkfifo', [fifo]);
    const dir = join(d, 'dir.jsonl');
    mkdirSync(dir);
    const gone = join(d, 'gone.jsonl');

    const ok = await openSourceFile(real);
    expect(ok?.stat.size).toBe(TEXT.length);
    await ok?.fh.close();
    expect(await statFile(real)).toMatchObject({ size: TEXT.length });
    expect(isSourceFileSync(real)).toBe(true);
    expect(await readRange(real, 0, 7)).toEqual(new TextEncoder().encode('{"a":1}'));
    expect(await zstdValidate(zst)).toBe(TEXT.length);

    for (const bad of [link, fifo, dir, gone]) {
      expect(await within(openSourceFile(bad)), bad).toBeNull();
      expect(await statFile(bad)).toBeNull();
      expect(isSourceFileSync(bad)).toBe(false);
      expect(await within(readRange(bad, 0, 4))).toBeNull();
      expect(await within(headHash(bad, 16))).toBeNull();
      expect(await within(tailFingerprint(bad, 8))).toBeNull();
      expect(await within(hasCompleteLine(bad, 0, 16))).toBe(false);
      expect(await within(drain(readLines(bad, { fileId: 1, offset: 0, line: 0 })))).toBe(
        'refused',
      );
      expect(await within(zstdContentSize(bad))).toBeNull();
      expect(await within(readZstd(bad))).toBeNull();
      expect(await within(zstdValidate(bad).catch(() => 'refused'))).toBe('refused');
      expect(await within(drain(new ZstdLines(bad).lines({ fileId: 1, offset: 0, line: 0 })))).toBe(
        'refused',
      );
    }
    expect(await within(zstdValidate(zlink).catch(() => 'refused'))).toBe('refused');
  });

  it('exact (imported files): no component of the path may have become a link', async () => {
    const d = tmp();
    mkdirSync(join(d, 'a'));
    mkdirSync(join(d, 'elsewhere'));
    const path = join(d, 'a', 'x.jsonl');
    writeFileSync(path, TEXT);
    writeFileSync(join(d, 'elsewhere', 'x.jsonl'), '{"other":true}\n');
    const E = { exact: true };
    expect(await statFile(path, E)).not.toBeNull();
    expect(isSourceFileSync(path, true)).toBe(true);
    // The directory is swapped for a link to another one that has a file of the same name.
    renameSync(join(d, 'a'), join(d, 'a.moved'));
    symlinkSync(join(d, 'elsewhere'), join(d, 'a'));
    expect(await statFile(path)).not.toBeNull(); // a root's file: only its last component counts
    expect(await statFile(path, E)).toBeNull();
    expect(await openSourceFile(path, E)).toBeNull();
    expect(isSourceFileSync(path, true)).toBe(false);
    expect(await readRange(path, 0, 4, E)).toBeNull();
    expect(await drain(readLines(path, { fileId: 1, offset: 0, line: 0, exact: true }))).toBe(
      'refused',
    );
    // A path that is not absolute is never its own real path.
    expect(await statFile('replaced:3:/x.jsonl', E)).toBeNull();
  });
});

describe('readSourceSlice', () => {
  const dec = (b: Uint8Array | 'changed' | null) =>
    b instanceof Uint8Array ? new TextDecoder().decode(b) : b;

  it('reads a range of the recorded inode only, plain or zstd; a missing file is null, another file is "changed"', async () => {
    const d = tmp();
    const plain = join(d, 'p.jsonl');
    writeFileSync(plain, TEXT);
    const zst = join(d, 'z.jsonl.zst');
    writeFileSync(zst, zstdCompressSync(Buffer.from(TEXT)));
    for (const [path, codec] of [
      [plain, 'none'],
      [zst, 'zstd'],
    ] as const) {
      const st = statSync(path);
      const id = { codec, dev: st.dev, ino: st.ino };
      expect(dec(await readSourceSlice(path, { ...id, offset: 8, len: 7 }))).toBe('{"b":2}');
      // Fewer bytes at the end of the file, none past it.
      expect(dec(await readSourceSlice(path, { ...id, offset: 8, len: 100 }))).toBe('{"b":2}\n');
      expect(dec(await readSourceSlice(path, { ...id, offset: 500, len: 4 }))).toBe('');
      expect(await readSourceSlice(path, { ...id, offset: 0, len: 0 })).toBeNull();
      // Another file at the path (a copy, a hard link to something else): not read.
      expect(await readSourceSlice(path, { ...id, ino: st.ino + 1, offset: 0, len: 7 })).toBe(
        'changed',
      );
      const other = join(d, `other-${codec}`);
      writeFileSync(other, 'SECRET SECRET SECRET\n');
      rmSync(path);
      linkSync(other, path);
      expect(await readSourceSlice(path, { ...id, offset: 0, len: 6 })).toBe('changed');
      // Not a regular file there (or nothing): nothing to read at all.
      rmSync(path);
      symlinkSync(other, path);
      expect(await readSourceSlice(path, { ...id, offset: 0, len: 6 })).toBeNull();
      rmSync(path);
      expect(await readSourceSlice(path, { ...id, offset: 0, len: 6 })).toBeNull();
    }
  });

  it('minSize (a root file): appends do not matter, a file shorter than what was committed does', async () => {
    const d = tmp();
    const path = join(d, 'p.jsonl');
    writeFileSync(path, TEXT);
    const st = statSync(path);
    const id = { codec: 'none' as const, dev: st.dev, ino: st.ino, minSize: TEXT.length };
    writeFileSync(path, '{"c":3}\n', { flag: 'a' });
    expect(dec(await readSourceSlice(path, { ...id, offset: 8, len: 7 }))).toBe('{"b":2}');
    // Rewritten in place: it is the file's own new content that is read.
    writeFileSync(path, '{"B":9}', { flag: 'r+' });
    expect(dec(await readSourceSlice(path, { ...id, offset: 0, len: 7 }))).toBe('{"B":9}');
    // Truncated below the committed offset.
    writeFileSync(path, '{"a"');
    expect(statSync(path).ino).toBe(st.ino);
    expect(await readSourceSlice(path, { ...id, offset: 0, len: 4 })).toBe('changed');
  });

  it('same (an imported file): any change since the checkpoint is "changed"', async () => {
    const d = tmp();
    const path = join(d, 'p.jsonl');
    writeFileSync(path, TEXT);
    const st = statSync(path);
    const same = {
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
      ctimeMs: Math.trunc(st.ctimeMs) as number | null,
    };
    const id = { codec: 'none' as const, dev: st.dev, ino: st.ino, same };
    expect(dec(await readSourceSlice(path, { ...id, offset: 0, len: 7 }))).toBe('{"a":1}');
    // The same inode rewritten in place with the same length…
    await new Promise((r) => setTimeout(r, 15));
    writeFileSync(path, Buffer.alloc(TEXT.length, 0x41), { flag: 'r+' });
    expect(statSync(path).ino).toBe(st.ino);
    expect(await readSourceSlice(path, { ...id, offset: 0, len: 7 })).toBe('changed');
    // …even with its mtime put back (the ctime gives it away; without a recorded ctime the
    // size and mtime are all there is)…
    utimesSync(path, st.atime, new Date(same.mtimeMs));
    expect(Math.trunc(statSync(path).mtimeMs)).toBe(same.mtimeMs);
    expect(await readSourceSlice(path, { ...id, offset: 0, len: 7 })).toBe('changed');
    const loose = { ...id, same: { ...same, ctimeMs: null }, offset: 0, len: 3 };
    expect(dec(await readSourceSlice(path, loose))).toBe('AAA');
    // …or appended to.
    writeFileSync(path, TEXT);
    writeFileSync(path, 'more\n', { flag: 'a' });
    expect(await readSourceSlice(path, { ...id, offset: 0, len: 7 })).toBe('changed');
  });
});
