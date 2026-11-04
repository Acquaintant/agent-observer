import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { readRange } from './reader';

export const FINGERPRINT_BYTES = 4096;

export interface FileStat {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** Inode change time: catches chmod/chown-only changes (e.g. a permission fix). */
  ctimeMs: number;
}

export async function statFile(path: string): Promise<FileStat | null> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    return {
      dev: s.dev,
      ino: s.ino,
      size: s.size,
      mtimeMs: Math.trunc(s.mtimeMs),
      ctimeMs: Math.trunc(s.ctimeMs),
    };
  } catch {
    return null;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** sha256 (hex) of the first 4 KiB, or of the whole file when shorter. Null when unreadable. */
export async function headHash(path: string, size: number): Promise<string | null> {
  const n = Math.min(size, FINGERPRINT_BYTES);
  if (n === 0) return null;
  const bytes = await readRange(path, 0, n);
  return bytes ? sha256(bytes) : null;
}

/** sha256 (hex) of the 4 KiB before `offset` (design.md §5.3 `tail_fp`). */
export async function tailFingerprint(path: string, offset: number): Promise<string | null> {
  if (offset <= 0) return null;
  const n = Math.min(offset, FINGERPRINT_BYTES);
  const bytes = await readRange(path, offset - n, n);
  return bytes ? sha256(bytes) : null;
}

/** `headHash` of bytes in memory that start at file offset 0. */
export function headHashOf(bytes: Uint8Array, size: number): string | null {
  const n = Math.min(size, FINGERPRINT_BYTES, bytes.length);
  return n === 0 ? null : sha256(bytes.subarray(0, n));
}

/** `tailFingerprint` of bytes in memory that start at file offset 0. */
export function tailFingerprintOf(bytes: Uint8Array, offset: number): string | null {
  if (offset <= 0 || offset > bytes.length) return null;
  const n = Math.min(offset, FINGERPRINT_BYTES);
  return sha256(bytes.subarray(offset - n, offset));
}
