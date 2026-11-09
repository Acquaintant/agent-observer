import { basename, sep } from 'node:path';
import type { DiscoveredFile } from '@agent-observer/model';
import { type FileStat, statFile } from './fingerprint';
import { codexLive } from './liveness';
import { openSourceFile, type SourceOpenOptions } from './open';
import { zstdContentSize, zstdPieces, zstdValidate } from './zstd';

/** What the ingest checkpoint remembers about a file. */
export interface KnownFile {
  dev: number | null;
  ino: number | null;
  size: number;
  mtimeMs: number | null;
  /** null / absent: not recorded (older checkpoints); then only mtime counts. */
  ctimeMs?: number | null;
  headHash: string | null;
  tailFp: string | null;
  committedOffset: number;
}

export type FileChangeKind =
  /** Never ingested. */
  | 'new'
  /** Same size and mtime as last time. */
  | 'unchanged'
  /** Grew (or was touched) and the committed prefix is intact. */
  | 'appended'
  /** Shrunk, or its head / tail-before-checkpoint changed: re-import from scratch. */
  | 'rewritten';

/**
 * Same file, same size, mtime and ctime as the checkpoint: nothing to read. Cheap (no hashing), so the
 * poll checks it first (architecture.md §7).
 */
export function statUnchanged(known: KnownFile, stat: FileStat): boolean {
  return (
    (known.dev === null || known.dev === stat.dev) &&
    (known.ino === null || known.ino === stat.ino) &&
    stat.size === known.size &&
    stat.mtimeMs === known.mtimeMs &&
    (known.ctimeMs == null || known.ctimeMs === stat.ctimeMs)
  );
}

/**
 * Classifies a file against its checkpoint (design.md §5.4 step 5). `current` fingerprints are
 * computed at the *known* committed offset, so an append keeps both hashes stable.
 */
export function classifyFileChange(
  known: KnownFile | null,
  stat: FileStat,
  current: { headHash: string | null; tailFp: string | null },
): FileChangeKind {
  if (!known) return 'new';
  if (known.committedOffset === 0) return statUnchanged(known, stat) ? 'unchanged' : 'new';
  if (stat.size < known.committedOffset) return 'rewritten';
  if (known.headHash !== null && current.headHash !== known.headHash) return 'rewritten';
  if (known.tailFp !== null && current.tailFp !== known.tailFp) return 'rewritten';
  return statUnchanged(known, stat) ? 'unchanged' : 'appended';
}

/** One logical Codex thread and the files that hold copies of it. */
export interface CodexGroup {
  nativeSessionId: string;
  /** The copy to ingest (`candidates[0]`). */
  primary: DiscoveredFile;
  /** The other copies (prefixes or duplicates of the primary); not ingested. */
  others: DiscoveredFile[];
  /** Every copy, best first: the fallback order when the primary cannot be decoded. */
  candidates: DiscoveredFile[];
  /** Decompressed length of the primary, when known. */
  length: number;
}

function isArchived(f: DiscoveredFile): boolean {
  return (
    basename(f.rootPath) === 'archived_sessions' || f.path.includes(`${sep}archived_sessions${sep}`)
  );
}

/**
 * Decompressed length of a Codex file: the zstd header's content size (decoding the file when
 * the header does not declare it), or the stat size. -1 when unreadable or corrupt.
 */
export async function codexLength(f: DiscoveredFile): Promise<number> {
  const o = openOf(f);
  if (f.codec === 'zstd') {
    const n = await zstdContentSize(f.path, o);
    if (n !== null) return n;
    return zstdValidate(f.path, o).catch(() => -1);
  }
  return (await statFile(f.path, o))?.size ?? -1;
}

/** How a discovered file is opened: an imported one must still be its own real path. */
export function openOf(f: Pick<DiscoveredFile, 'imported'>): SourceOpenOptions {
  return { exact: f.imported === true };
}

/** Decompressed bytes of a Codex file, streamed. */
async function* codexBytes(f: DiscoveredFile): AsyncGenerator<Uint8Array> {
  if (f.codec === 'zstd') {
    yield* zstdPieces(f.path, openOf(f));
    return;
  }
  const src = await openSourceFile(f.path, openOf(f));
  if (!src) throw new Error(`${f.path}: not a regular file any more`);
  for await (const b of src.fh.createReadStream() as AsyncIterable<Buffer>) {
    yield new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
}

/**
 * Whether the (shorter) file `short`, of `len` bytes, is a byte prefix of `long`'s decompressed
 * content. Streams both; stops at the first difference. Unreadable: false.
 */
export async function isCodexPrefix(
  short: DiscoveredFile,
  len: number,
  long: DiscoveredFile,
): Promise<boolean> {
  if (short.codec !== 'none') return false;
  const fh = (await openSourceFile(short.path, openOf(short)))?.fh;
  if (!fh) return false;
  try {
    let pos = 0;
    for await (const piece of codexBytes(long)) {
      const n = Math.min(piece.length, len - pos);
      if (n <= 0) break;
      const buf = new Uint8Array(n);
      const { bytesRead } = await fh.read(buf, 0, n, pos);
      if (bytesRead !== n) return false;
      for (let i = 0; i < n; i++) if (buf[i] !== piece[i]) return false;
      pos += n;
    }
    return pos === len;
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

/**
 * `isCodexPrefix` results by both files' path, size and mtime: a live `.jsonl` next to a
 * longer copy is checked again only when one of them changed (not on every scan).
 */
const prefixCache = new Map<string, boolean>();
const PREFIX_CACHE_MAX = 1000;

async function cachedPrefix(
  short: { f: DiscoveredFile; len: number; mtime: number },
  long: { f: DiscoveredFile; len: number; mtime: number },
): Promise<boolean> {
  const key = JSON.stringify([
    short.f.path,
    short.len,
    short.mtime,
    long.f.path,
    long.len,
    long.mtime,
  ]);
  const hit = prefixCache.get(key);
  if (hit !== undefined) return hit;
  const r = await isCodexPrefix(short.f, short.len, long.f);
  if (prefixCache.size >= PREFIX_CACHE_MAX) prefixCache.clear();
  prefixCache.set(key, r);
  return r;
}

/**
 * Groups Codex files by thread id (design.md §5.4 step 5): the same session can be a live
 * `.jsonl`, its compressed `.jsonl.zst`, and a copy moved into archived_sessions. Copies are
 * ranked longest first (a resumed session's `.jsonl` extends its older `.zst`); ties prefer a
 * copy under a root to an imported one, then `.zst` (immutable), then archived_sessions, then
 * the path. A `.jsonl` that is being written
 * (modified within `CODEX_LIVE_MS`) and is newer than the longest copy goes first even when it
 * is shorter and is *not* a byte prefix of it (it diverged: the live session, and the prefix
 * check then decides append or rebuild). A shorter live `.jsonl` that is a prefix adds nothing
 * the longest copy lacks, so the longest stays primary (otherwise the view would shrink until the
 * `.jsonl` stops being live).
 */
export async function pickCodexPrimaries(
  files: DiscoveredFile[],
  now: number = Date.now(),
): Promise<CodexGroup[]> {
  const byId = new Map<string, { f: DiscoveredFile; len: number; mtime: number }[]>();
  for (const f of files) {
    if (f.agent !== 'codex' || !f.nativeSessionId) continue;
    const list = byId.get(f.nativeSessionId) ?? [];
    list.push({
      f,
      len: await codexLength(f),
      mtime: (await statFile(f.path, openOf(f)))?.mtimeMs ?? 0,
    });
    byId.set(f.nativeSessionId, list);
  }
  const out: CodexGroup[] = [];
  for (const [id, list] of byId) {
    list.sort(
      (a, b) =>
        b.len - a.len ||
        // Of equally long copies, one under a configured root goes before an imported one.
        Number(a.f.imported === true) - Number(b.f.imported === true) ||
        Number(b.f.codec === 'zstd') - Number(a.f.codec === 'zstd') ||
        Number(isArchived(b.f)) - Number(isArchived(a.f)) ||
        (a.f.path < b.f.path ? -1 : a.f.path > b.f.path ? 1 : 0),
    );
    const longest = list[0];
    if (!longest) continue;
    let live = list
      .filter(
        (x) =>
          x !== longest &&
          x.f.codec === 'none' &&
          // An imported copy is a one-off: its fresh mtime is the copy's, not a writer's.
          !x.f.imported &&
          codexLive('none', x.mtime, now) &&
          x.mtime > longest.mtime,
      )
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (live && live.len < longest.len && (await cachedPrefix(live, longest))) live = undefined;
    const ranked = live ? [live, ...list.filter((x) => x !== live)] : list;
    const [first, ...rest] = ranked as [(typeof list)[0], ...typeof list];
    out.push({
      nativeSessionId: id,
      primary: first.f,
      others: rest.map((x) => x.f),
      candidates: ranked.map((x) => x.f),
      length: first.len,
    });
  }
  return out;
}
