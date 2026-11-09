/**
 * The one way a source file is opened (design.md §6): by ingest, by every later scan, and by
 * the raw-record view. A path that was a transcript when it was registered can be something
 * else later (replaced by a symlink to another file, by a FIFO, by a directory), so nothing is
 * trusted across opens:
 *
 *  - `lstat` must say regular file (a symlink, FIFO, socket, device or directory is refused
 *    without being opened);
 *  - the file is opened with `O_NOFOLLOW` (a link swapped in after the lstat is not followed)
 *    and `O_NONBLOCK` (a FIFO swapped in cannot block the open);
 *  - `fstat` of the descriptor must say regular file, the same one the lstat saw;
 *  - `exact` (imported files, whose path was recorded as its own real path): the path must
 *    still resolve to itself, so no directory above it was replaced by a link either.
 *
 * A file that fails any of these is treated like a missing file: it is never read.
 */
import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, realpath } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';

export interface SourceOpenOptions {
  /** The path must be its own real path (imported files; design.md §5.4 step 8). */
  exact?: boolean | undefined;
}

/** `lstat` of a regular file that passes the `exact` check, else null. Opens nothing. */
export async function lstatSourceFile(
  path: string,
  opts: SourceOpenOptions = {},
): Promise<Stats | null> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return null;
    if (opts.exact && (await realpath(path)) !== path) return null;
    return st;
  } catch {
    return null;
  }
}

/** `lstatSourceFile(path) !== null`, synchronously (the store's "is the source still there"). */
export function isSourceFileSync(path: string, exact = false): boolean {
  try {
    return lstatSync(path).isFile() && (!exact || realpathSync(path) === path);
  } catch {
    return false;
  }
}

/** Not defined on every platform (Windows has neither). */
const NOFOLLOW: number = constants.O_NOFOLLOW ?? 0;
const NONBLOCK: number = constants.O_NONBLOCK ?? 0;

export interface OpenSourceFile {
  fh: FileHandle;
  /** `fstat` of the open descriptor. */
  stat: Stats;
}

/** Opens `path` for reading when it is a regular file (see the module comment), else null. */
export async function openSourceFile(
  path: string,
  opts: SourceOpenOptions = {},
): Promise<OpenSourceFile | null> {
  const before = await lstatSourceFile(path, opts);
  if (!before) return null;
  let fh: FileHandle;
  try {
    fh = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = await fh.stat();
    if (stat.isFile() && stat.dev === before.dev && stat.ino === before.ino) return { fh, stat };
  } catch {
    // fall through: closed below
  }
  await fh.close().catch(() => {});
  return null;
}

export interface SourceSlice extends SourceOpenOptions {
  codec: 'none' | 'zstd';
  /** Byte range of the (decompressed) content. */
  offset: number;
  len: number;
  /**
   * The file the range was recorded against (its checkpoint's device and inode): another file
   * at the same path is never read.
   */
  dev: number;
  ino: number;
  /**
   * Imported files: the file must be exactly as the checkpoint last saw it — size, mtime and
   * (when recorded) ctime. Nothing follows an imported file, so after any change (appended,
   * rewritten in place, even with its mtime put back: the ctime moves) what the ranges were
   * recorded against is no longer known to be on disk until ingest has looked again.
   */
  same?: { size: number; mtimeMs: number; ctimeMs: number | null };
  /**
   * Files under a configured root (the agent appends to them all the time): the file must
   * still be at least as long as what was committed from it.
   */
  minSize?: number;
}

/** The path holds a file, but not (or no longer exactly) the one the range was recorded in. */
export const SOURCE_CHANGED: 'changed' = 'changed';

/**
 * `len` bytes at `offset` of a source file, or as many as it has (fewer at the end of the
 * file). Null when the file cannot be opened as a source file (gone, not a regular file) or
 * cannot be decoded; `SOURCE_CHANGED` when it opens but is not the recorded file as `s`
 * requires it. A `.zst` is streamed and decoding stops once the range is covered.
 */
export async function readSourceSlice(
  path: string,
  s: SourceSlice,
): Promise<Uint8Array | typeof SOURCE_CHANGED | null> {
  if (s.len <= 0 || s.offset < 0) return null;
  const f = await openSourceFile(path, s);
  if (!f) return null;
  const same = s.same;
  if (
    f.stat.dev !== s.dev ||
    f.stat.ino !== s.ino ||
    (s.minSize !== undefined && s.codec === 'none' && f.stat.size < s.minSize) ||
    (same !== undefined &&
      (f.stat.size !== same.size ||
        Math.trunc(f.stat.mtimeMs) !== same.mtimeMs ||
        (same.ctimeMs !== null && Math.trunc(f.stat.ctimeMs) !== same.ctimeMs)))
  ) {
    await f.fh.close().catch(() => {});
    return SOURCE_CHANGED;
  }
  if (s.codec === 'none') {
    try {
      const buf = new Uint8Array(s.len);
      const { bytesRead } = await f.fh.read(buf, 0, s.len, s.offset);
      return buf.subarray(0, bytesRead);
    } catch {
      return null;
    } finally {
      await f.fh.close().catch(() => {});
    }
  }
  const end = s.offset + s.len;
  const out = new Uint8Array(s.len);
  let pos = 0;
  let got = 0;
  const input = f.fh.createReadStream();
  const z = createZstdDecompress();
  input.on('error', (e) => z.destroy(e));
  try {
    input.pipe(z);
    for await (const chunk of z as AsyncIterable<Buffer>) {
      const from = Math.max(s.offset, pos);
      const to = Math.min(end, pos + chunk.length);
      if (to > from) {
        out.set(chunk.subarray(from - pos, to - pos), from - s.offset);
        got += to - from;
      }
      pos += chunk.length;
      if (pos >= end) break;
    }
  } catch {
    return null;
  } finally {
    input.destroy();
    z.destroy();
  }
  return out.subarray(0, got);
}
