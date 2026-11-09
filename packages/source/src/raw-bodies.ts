/**
 * The raw-bodies directory (design.md §4.4): `index.jsonl` plus one `.request.json` and one
 * `.response.json` per API call, written by Claude Code. This layer only reads: nothing in the
 * directory is ever deleted, moved or changed (its cleanup is the user's).
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { lstatSourceFile, openSourceFile } from './open';

export const RAW_BODY_INDEX: string = 'index.jsonl';

/** A body file name as the index gives it: a plain file name, never a path. */
export const RAW_BODY_FILE_RE: RegExp =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(request|response)\.json$/;

export type RawBodyFileKind = 'request' | 'response';

/** True when `name` is a plain body file name of that kind (`<id>.<kind>.json`). */
export function isRawBodyFileName(name: string, kind: RawBodyFileKind): boolean {
  return RAW_BODY_FILE_RE.exec(name)?.[1] === kind;
}

/** Largest body file read (a request grows with the context; 1M tokens is a few MB). */
export const RAW_BODY_MAX_BYTES: number = 64 * 1024 * 1024;

/**
 * The bytes of one body file, opened like every source file (a regular file, no link
 * followed). Null: not there (not written yet, or cleaned away) or not a plain body file
 * name of that kind (the index's `request_file` must name a `.request.json`, its
 * `response_file` a `.response.json`); `too_large`: over `maxBytes`.
 */
export async function readRawBodyFile(
  dir: string,
  name: string,
  kind: RawBodyFileKind,
  maxBytes: number = RAW_BODY_MAX_BYTES,
): Promise<Uint8Array | 'too_large' | null> {
  if (!isRawBodyFileName(name, kind)) return null;
  const f = await openSourceFile(join(dir, name));
  if (!f) return null;
  try {
    if (f.stat.size > maxBytes) return 'too_large';
    return new Uint8Array(await f.fh.readFile());
  } catch {
    return null;
  } finally {
    await f.fh.close().catch(() => {});
  }
}

/**
 * What a body file looks like now (`<size>:<mtime>`), or null when it is not there (or is not a
 * plain body file of that kind). A body that was looked for in vain is looked for again only
 * when this changes.
 */
export async function rawBodyFileSig(
  dir: string,
  name: string,
  kind: RawBodyFileKind,
): Promise<string | null> {
  if (!isRawBodyFileName(name, kind)) return null;
  const st = await lstatSourceFile(join(dir, name));
  return st ? `${st.size}:${Math.round(st.mtimeMs)}` : null;
}

/**
 * The directory's own mtime in whole microseconds (it changes when a file is added, removed
 * or renamed in it, not when one is rewritten in place), or null when it is not there.
 */
export async function rawBodyDirMtime(dir: string): Promise<number | null> {
  try {
    const st = await stat(dir, { bigint: true });
    return st.isDirectory() ? Number(st.mtimeNs / 1000n) : null;
  } catch {
    return null;
  }
}

/** The names in the directory (one `readdir`; nothing is opened). Empty when it is not there. */
export async function listRawBodyDir(dir: string): Promise<Set<string>> {
  try {
    return new Set(await readdir(dir));
  } catch {
    return new Set();
  }
}

export interface RawBodyDirStats {
  exists: boolean;
  /** Regular files directly in the directory, and their size. */
  files: number;
  bytes: number;
  /** Names of the body files (up to `limit`). */
  bodyFiles: string[];
}

/** What the directory holds now (for `doctor` and the setup page). Reads names and sizes only. */
export async function rawBodyDirStats(dir: string, limit = 200_000): Promise<RawBodyDirStats> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { exists: false, files: 0, bytes: 0, bodyFiles: [] };
  }
  let files = 0;
  let bytes = 0;
  const bodyFiles: string[] = [];
  for (const n of names.slice(0, limit)) {
    const st = await lstatSourceFile(join(dir, n));
    if (!st) continue;
    files++;
    bytes += st.size;
    if (RAW_BODY_FILE_RE.test(n)) bodyFiles.push(n);
  }
  return { exists: true, files, bytes, bodyFiles };
}
