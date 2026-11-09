/**
 * Single-writer guard (architecture.md §4): `serve` (with ingest), `ingest --once` and
 * `rebuild` each hold an exclusive lockfile next to the database (`<db>.writer.lock`, holding
 * the owner's pid). A second writer refuses to start; a lock left by a dead process is taken
 * over.
 *
 * Race-free steps: the pid is written to a unique temp file that is then hard-linked into place,
 * so the lock never exists empty. A stale lock (dead owner) is deleted only by the holder of a
 * second, short-lived `<lock>.takeover` mutex (taken the same way), which re-reads the owner
 * while holding it; then everyone races to link again and exactly one wins. An empty or
 * unparsable lock younger than a few seconds counts as held.
 */
import { randomBytes } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** An unreadable lock younger than this is assumed to be being written by a live process. */
const FRESH_MS = 5000;

export class WriterLockError extends Error {
  override readonly name: string = 'WriterLockError';
  readonly pid: number | null;
  readonly lockPath: string;
  constructor(dbPath: string, pid: number | null, lockPath = `${dbPath}.writer.lock`) {
    super(
      `another agent-observer process${pid !== null ? ` (pid ${pid})` : ''} is writing to ${dbPath} ` +
        `(lock ${lockPath}); stop it first (or point --db elsewhere)`,
    );
    this.pid = pid;
    this.lockPath = lockPath;
  }
}

export interface WriterLock {
  readonly path: string | null;
  release(): void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** pid in the lock; null when unreadable / empty; undefined when the file does not exist. */
function ownerOf(path: string): number | null | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function ageMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function tryUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Locks this process holds, keyed by `lockKey`. A lock with our pid that is not in here was left
 * by a crashed earlier process that happened to have the same pid (containers, PID 1): it is
 * stale.
 */
const heldHere = new Set<string>();

/**
 * Canonical identity of a lock path: realpath of its directory + file name, so the same database
 * reached through a symlink or a relative path is recognised as already held by this process.
 */
function lockKey(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/** The lock at `path` is held (by a live process, by us, or too fresh to judge). */
function held(path: string, owner: number | null): boolean {
  if (owner === null) return ageMs(path) < FRESH_MS;
  if (owner === process.pid) return heldHere.has(lockKey(path));
  return alive(owner);
}

const pause = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(pause, 0, 0, ms);
}

/** Links a fresh file holding our pid to `target`; false when `target` already exists. */
function linkOurs(target: string, unique: () => string): boolean {
  const tmp = unique();
  writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600 });
  try {
    linkSync(tmp, target);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return false;
  } finally {
    tryUnlink(tmp);
  }
}

/** The pid recorded in the writer lock of `dbPath`, or null when there is no (readable) lock. */
export function writerLockOwner(dbPath: string): number | null {
  return dbPath === ':memory:' ? null : (ownerOf(`${dbPath}.writer.lock`) ?? null);
}

/** Takes the writer lock for `dbPath` (no-op for `:memory:`); throws `WriterLockError`. */
export function acquireWriterLock(dbPath: string): WriterLock {
  if (dbPath === ':memory:') return { path: null, release: () => {} };
  const path = `${dbPath}.writer.lock`;
  const takeover = `${path}.takeover`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const unique = () => `${path}.${process.pid}.${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (linkOurs(path, unique)) {
      const key = lockKey(path);
      heldHere.add(key);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off('exit', release);
        heldHere.delete(key);
        if (ownerOf(path) === process.pid) tryUnlink(path);
      };
      process.on('exit', release);
      return { path, release };
    }
    const owner = ownerOf(path);
    if (owner === undefined) continue; // released meanwhile
    if (held(path, owner)) throw new WriterLockError(dbPath, owner, path);
    // Stale. Only the holder of the takeover mutex may delete the lock, and it re-checks the
    // owner while holding it, so a live lock created meanwhile is never deleted.
    if (!linkOurs(takeover, unique)) {
      if (ageMs(takeover) > FRESH_MS) tryUnlink(takeover); // left by a crashed contender
      sleepMs(5 + Math.floor(Math.random() * 20));
      continue;
    }
    try {
      const again = ownerOf(path);
      if (again !== undefined && !held(path, again)) tryUnlink(path);
    } finally {
      tryUnlink(takeover);
    }
  }
  throw new WriterLockError(dbPath, ownerOf(path) ?? null, path);
}
