/**
 * The import token (design.md §6). Any process on this machine can reach the loopback port, so
 * the routes behind it are of two kinds: reading, starting a scan and switching the mode need
 * nothing but the request guards; `POST /api/ingest/import` makes the server read files named
 * by the caller, and so asks for proof that the caller can read the user's own files: a random
 * token `serve` writes next to the database (`<db dir>/server.token`, mode 0600), new at each
 * start and removed at a clean exit. `agent-observer import` reads it when it hands an import
 * to the running server.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SERVER_TOKEN_FILE: string = 'server.token';

/** Where the token of the server for `dbPath` is; null for an in-memory database. */
export function serverTokenPath(dbPath: string): string | null {
  return dbPath === ':memory:' ? null : join(dirname(dbPath), SERVER_TOKEN_FILE);
}

export interface ServerToken {
  token: string;
  path: string | null;
  /** Deletes the file if it still holds this token (a newer server's token is left alone). */
  remove(): void;
}

/**
 * Creates this run's token and puts it in place atomically: written to a new file (`wx`, 0600)
 * that is then renamed over the old token, so the file is never empty and never readable by
 * anyone else.
 */
export function createServerToken(dbPath: string): ServerToken {
  const token = randomBytes(32).toString('hex');
  const path = serverTokenPath(dbPath);
  if (path === null) return { token, path, remove: () => {} };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // never created
    }
    throw e;
  }
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    process.off('exit', remove);
    try {
      if (readFileSync(path, 'utf8').trim() === token) unlinkSync(path);
    } catch {
      // already gone
    }
  };
  process.on('exit', remove);
  return { token, path, remove };
}

/** The token of the running server for `dbPath`, or null when there is none to read. */
export function readServerToken(dbPath: string): string | null {
  const path = serverTokenPath(dbPath);
  if (path === null) return null;
  try {
    const t = readFileSync(path, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** Constant-time comparison of a presented token with the expected one. */
export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(expected), h(given));
}
