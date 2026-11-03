import type { FileStat } from './fingerprint';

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
