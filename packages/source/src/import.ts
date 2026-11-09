/**
 * Explicit imports (design.md §5.4 step 8): session files named one by one, from any location.
 * Two steps, neither of which knows what the records mean beyond telling the two agents apart:
 *
 *  - `collectImportFiles` turns the given paths into a list of regular `.jsonl` / `.jsonl.zst`
 *    files. Nothing else is ever opened: a file (or the target of a symlink) with another name is
 *    refused, directories are walked for those extensions only, and symlinks found while walking
 *    are not followed.
 *  - `sniffSessionFile` reads the first lines of one file and says which agent wrote it and
 *    which session it is (a configured root tells that from the path; an imported file can be
 *    anywhere and have any name).
 */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import {
  type AgentKind,
  type DiscoveredFile,
  type FileCodec,
  importRootPath,
} from '@agent-observer/model';
import { CODEX_RE, MAIN_RE, readSubagentMeta, SUB_RE, UUID } from './discover';
import { openSourceFile } from './open';
import { zstdPieces } from './zstd';

/** Most files one import takes (the rest is reported as skipped). */
export const IMPORT_MAX_FILES: number = 5000;
/** Directory levels walked below a given directory. */
export const IMPORT_MAX_DEPTH: number = 8;
/** Decompressed bytes of a file's head read to recognise it. */
const SNIFF_BYTES = 1024 * 1024;
/** Records looked at. */
const SNIFF_LINES = 64;

export interface ImportSkip {
  path: string;
  reason: string;
}

export interface ImportCandidates {
  /** Real paths of regular files with a session-file extension, in the order found. */
  files: string[];
  skipped: ImportSkip[];
}

export function sessionFileCodec(path: string): FileCodec | null {
  if (path.endsWith('.jsonl.zst')) return 'zstd';
  if (path.endsWith('.jsonl')) return 'none';
  return null;
}

const NOT_SESSION_FILE = 'not a .jsonl / .jsonl.zst file';

/**
 * Regular `.jsonl` / `.jsonl.zst` files under `paths`. What is left out is said, never dropped
 * silently: a path that is not such a file, how many directories lay below the depth limit,
 * and how many files came after the limit on their number.
 */
export async function collectImportFiles(
  paths: readonly string[],
  opts: { maxFiles?: number; maxDepth?: number } = {},
): Promise<ImportCandidates> {
  const maxFiles = opts.maxFiles ?? IMPORT_MAX_FILES;
  const maxDepth = opts.maxDepth ?? IMPORT_MAX_DEPTH;
  const files: string[] = [];
  const seen = new Set<string>();
  const skipped: ImportSkip[] = [];
  /** Per given path: files past the limit, directories past the depth. */
  let beyond = 0;
  let tooDeep = 0;
  const add = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    if (files.length >= maxFiles) beyond++;
    else files.push(path);
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = join(dir, e.name);
      // Symlinks inside a walked directory are never followed (isFile / isDirectory are false).
      if (e.isDirectory()) {
        if (depth < maxDepth) await walk(p, depth + 1);
        else tooDeep++;
      } else if (e.isFile() && sessionFileCodec(e.name) !== null) add(p);
    }
  };
  for (const given of paths) {
    if (typeof given !== 'string' || given === '' || given.includes('\0') || !isAbsolute(given)) {
      skipped.push({ path: String(given), reason: 'not an absolute path' });
      continue;
    }
    let real: string;
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      // The target decides, not the name it was reached by: a link called `x.jsonl` that points
      // at some other file is refused below.
      real = await realpath(given);
      st = await lstat(real);
    } catch {
      skipped.push({ path: given, reason: 'not found' });
      continue;
    }
    beyond = 0;
    tooDeep = 0;
    if (st.isDirectory()) await walk(real, 0);
    else if (!st.isFile()) skipped.push({ path: given, reason: 'not a regular file' });
    else if (sessionFileCodec(basename(real)) === null)
      skipped.push({ path: given, reason: NOT_SESSION_FILE });
    else add(real);
    if (tooDeep > 0)
      skipped.push({
        path: given,
        reason: `${tooDeep} director${tooDeep === 1 ? 'y' : 'ies'} more than ${maxDepth} levels down not searched`,
      });
    if (beyond > 0)
      skipped.push({
        path: given,
        reason: `${beyond} file(s) beyond the limit of ${maxFiles} per import not imported`,
      });
  }
  return { files, skipped };
}

/** An imported path is recorded as its own real path, and opened only while it still is. */
const EXACT = { exact: true } as const;

/** The first complete lines of a file (decompressed), parsed; unparsable lines are dropped. */
async function headRecords(path: string, codec: FileCodec): Promise<Record<string, unknown>[]> {
  let buf: Buffer;
  let whole = false;
  if (codec === 'zstd') {
    const parts: Uint8Array[] = [];
    let n = 0;
    whole = true;
    for await (const piece of zstdPieces(path, EXACT)) {
      parts.push(piece.slice());
      n += piece.length;
      if (n >= SNIFF_BYTES) {
        whole = false;
        break;
      }
    }
    buf = Buffer.concat(parts);
  } else {
    const fh = (await openSourceFile(path, EXACT))?.fh;
    if (!fh) throw new Error('not a regular file');
    try {
      const b = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await fh.read(b, 0, SNIFF_BYTES, 0);
      buf = b.subarray(0, bytesRead);
      whole = bytesRead < SNIFF_BYTES;
    } finally {
      await fh.close();
    }
  }
  const out: Record<string, unknown>[] = [];
  let start = 0;
  while (out.length < SNIFF_LINES && start < buf.length) {
    let end = buf.indexOf(0x0a, start);
    if (end < 0) {
      if (!whole) break; // a partial line: the head ends inside it
      end = buf.length;
    }
    const text = buf.toString('utf8', start, end).trim();
    start = end + 1;
    if (!text) continue;
    try {
      const v: unknown = JSON.parse(text);
      if (v !== null && typeof v === 'object' && !Array.isArray(v))
        out.push(v as Record<string, unknown>);
    } catch {
      // not JSON: not a record
    }
  }
  return out;
}

const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const SUBAGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const uuidOf = (v: unknown): string | undefined =>
  typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : undefined;

export type SniffResult = { file: DiscoveredFile } | { reason: string };

/**
 * Recognises one session file by its first records. `agent` forces the agent (the session id
 * must still be found in the records or the file name).
 *
 *  - Codex rollout: a `session_meta` record whose `payload.id` is the thread id.
 *  - Claude Code transcript: records with a `sessionId` and a `type`; a subagent transcript's
 *    records also have `isSidechain: true` and an `agentId`.
 *
 * A file named the way the agent names it (`rollout-…-<uuid>.jsonl[.zst]`, `<uuid>.jsonl`) keeps
 * the id from its name, exactly as it would under a configured root, so a copy of a session that
 * is also under a root is recognised as the same session.
 */
export async function sniffSessionFile(path: string, agent?: AgentKind): Promise<SniffResult> {
  const codec = sessionFileCodec(path);
  if (codec === null) return { reason: NOT_SESSION_FILE };
  const name = basename(path);
  let recs: Record<string, unknown>[];
  try {
    recs = await headRecords(path, codec);
  } catch {
    return {
      reason: codec === 'zstd' ? 'cannot be read (not a valid zstd file?)' : 'cannot be read',
    };
  }
  let codexId: string | undefined;
  for (const r of recs) {
    const p = r.payload;
    if (r.type !== 'session_meta' || p === null || typeof p !== 'object') continue;
    codexId = uuidOf((p as { id?: unknown }).id);
    if (codexId) break;
  }
  const claude = recs.find((r) => uuidOf(r.sessionId) && typeof r.type === 'string');
  const kind: AgentKind | undefined =
    agent ?? (codexId ? 'codex' : claude ? 'claude-code' : undefined);
  if (!kind) return { reason: 'not recognized as a Claude Code transcript or a Codex rollout' };
  const base = { path, rootPath: importRootPath(kind), imported: true, codec } as const;
  if (kind === 'codex') {
    const id = CODEX_RE.exec(name)?.[1]?.toLowerCase() ?? codexId;
    if (!id) return { reason: 'no Codex thread id (no session_meta record, no id in the name)' };
    return { file: { ...base, agent: 'codex', role: 'main', nativeSessionId: id } };
  }
  const side = recs.find(
    (r) =>
      r.isSidechain === true &&
      typeof r.agentId === 'string' &&
      SUBAGENT_ID_RE.test(r.agentId) &&
      uuidOf(r.sessionId),
  );
  if (side) {
    const file: DiscoveredFile = {
      ...base,
      agent: 'claude-code',
      role: 'subagent',
      nativeSessionId: uuidOf(side.sessionId) as string,
      subagentId: side.agentId as string,
    };
    // The sibling `agent-<id>.meta.json` exists only next to a file with Claude's own name.
    const meta = SUB_RE.test(name) ? await readSubagentMeta(path, EXACT) : undefined;
    return { file: meta === undefined ? file : { ...file, meta } };
  }
  const id = MAIN_RE.exec(name)?.[1]?.toLowerCase() ?? uuidOf(claude?.sessionId);
  if (!id) return { reason: 'no Claude Code session id (no sessionId record, no id in the name)' };
  return { file: { ...base, agent: 'claude-code', role: 'main', nativeSessionId: id } };
}
