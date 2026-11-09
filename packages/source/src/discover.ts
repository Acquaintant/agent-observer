import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { DiscoveredFile } from '@agent-observer/model';
import { openSourceFile, type SourceOpenOptions } from './open';

/** A lower- or upper-case UUID (session / thread ids in file names and records). */
export const UUID: string = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const MAIN_RE: RegExp = new RegExp(`^(${UUID})\\.jsonl$`, 'i');
export const SUB_RE: RegExp = /^agent-([A-Za-z0-9_-]{1,128})\.jsonl$/;
const META_RE = /^agent-([A-Za-z0-9_-]{1,128})\.meta\.json$/;
const SESSION_DIR_RE = new RegExp(`^${UUID}$`, 'i');

/**
 * Classifies a path under a Claude Code projects root (architecture.md §3.2):
 *   <root>/<project>/<uuid>.jsonl                          main transcript
 *   <root>/<project>/<uuid>/subagents/agent-<id>.jsonl     subagent transcript
 *   <root>/<project>/<uuid>/subagents/agent-<id>.meta.json subagent metadata
 * Anything else returns null. Does not touch the filesystem.
 */
export function classifyClaudePath(rootPath: string, path: string): DiscoveredFile | null {
  const rel = relative(rootPath, path);
  if (rel.startsWith('..')) return null;
  const parts = rel.split(sep);
  const name = basename(path);
  if (parts.length === 2) {
    const m = MAIN_RE.exec(name);
    if (!m) return null;
    return {
      agent: 'claude-code',
      path,
      rootPath,
      role: 'main',
      codec: 'none',
      nativeSessionId: (m[1] as string).toLowerCase(),
    };
  }
  if (parts.length === 4 && parts[2] === 'subagents' && SESSION_DIR_RE.test(parts[1] ?? '')) {
    const session = (parts[1] as string).toLowerCase();
    const sub = SUB_RE.exec(name);
    if (sub) {
      return {
        agent: 'claude-code',
        path,
        rootPath,
        role: 'subagent',
        codec: 'none',
        nativeSessionId: session,
        subagentId: sub[1] as string,
      };
    }
    const meta = META_RE.exec(name);
    if (meta) {
      return {
        agent: 'claude-code',
        path,
        rootPath,
        role: 'subagent_meta',
        codec: 'none',
        nativeSessionId: session,
        subagentId: meta[1] as string,
      };
    }
  }
  return null;
}

/** Path of the `.meta.json` that belongs to a subagent transcript. */
export function subagentMetaPath(subagentPath: string): string {
  return join(dirname(subagentPath), basename(subagentPath).replace(/\.jsonl$/, '.meta.json'));
}

/** Parsed `.meta.json` files by path, reused while their size and mtime are unchanged. */
const jsonCache = new Map<string, { size: number; mtimeMs: number; value: unknown }>();

/** A `.meta.json` is a few hundred bytes; anything larger is not one. */
const META_MAX_BYTES = 1024 * 1024;

async function readJson(path: string, opts: SourceOpenOptions = {}): Promise<unknown> {
  // Opened like any source file: a regular file, never through a link (`open.ts`).
  const f = await openSourceFile(path, opts);
  try {
    if (!f || f.stat.size > META_MAX_BYTES) throw new Error('not a meta file');
    const st = f.stat;
    const hit = jsonCache.get(path);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
    const value: unknown = JSON.parse(await f.fh.readFile('utf8'));
    jsonCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, value });
    return value;
  } catch {
    jsonCache.delete(path);
    return undefined;
  } finally {
    await f?.fh.close().catch(() => {});
  }
}

/**
 * The parsed sibling `.meta.json` of a subagent transcript (`agent-<id>.meta.json` next to
 * `agent-<id>.jsonl`), or undefined when absent / unreadable.
 */
export function readSubagentMeta(
  subagentPath: string,
  opts: SourceOpenOptions = {},
): Promise<unknown> {
  return readJson(subagentMetaPath(subagentPath), opts);
}

async function list(dir: string): Promise<{ name: string; dir: boolean }[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch {
    return [];
  }
}

/**
 * Finds Claude Code transcripts under one projects root: main transcripts and subagent
 * transcripts. A subagent's sibling `.meta.json` is parsed and attached as `meta`; meta files
 * are not returned on their own. A subagent directory without a main transcript is still
 * discovered (the main file may have been cleaned up).
 */
export async function discoverClaude(rootPath: string): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = [];
  for (const project of await list(rootPath)) {
    if (!project.dir) continue;
    const projectDir = join(rootPath, project.name);
    for (const entry of await list(projectDir)) {
      const path = join(projectDir, entry.name);
      if (!entry.dir) {
        const f = classifyClaudePath(rootPath, path);
        if (f) out.push(f);
        continue;
      }
      if (!SESSION_DIR_RE.test(entry.name)) continue;
      const subDir = join(path, 'subagents');
      for (const sub of await list(subDir)) {
        if (sub.dir) continue;
        const f = classifyClaudePath(rootPath, join(subDir, sub.name));
        if (f?.role !== 'subagent') continue;
        const meta = await readJson(subagentMetaPath(f.path));
        out.push(meta === undefined ? f : { ...f, meta });
      }
    }
  }
  return out;
}

export const CODEX_RE: RegExp = new RegExp(`^rollout-.*-(${UUID})\\.jsonl(\\.zst)?$`, 'i');

/**
 * Classifies a Codex rollout file (architecture.md §3.2): `rollout-<time>-<uuid>.jsonl` or
 * `.jsonl.zst`, anywhere below the root (`sessions/YYYY/MM/DD/` or flat `archived_sessions/`).
 * The uuid is the thread id; the same thread can exist as several files (`.jsonl` and `.zst`,
 * or a copy in archived_sessions), which `pickCodexPrimaries` (identity.ts) resolves.
 */
export function classifyCodexPath(rootPath: string, path: string): DiscoveredFile | null {
  const rel = relative(rootPath, path);
  if (rel.startsWith('..') || rel === '') return null;
  const m = CODEX_RE.exec(basename(path));
  if (!m) return null;
  return {
    agent: 'codex',
    path,
    rootPath,
    role: 'main',
    codec: m[2] ? 'zstd' : 'none',
    nativeSessionId: (m[1] as string).toLowerCase(),
  };
}

/** Finds Codex rollout files below one root, up to four directory levels deep. */
export async function discoverCodex(rootPath: string): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const e of await list(dir)) {
      const path = join(dir, e.name);
      if (e.dir) {
        if (depth < 4) await walk(path, depth + 1);
        continue;
      }
      const f = classifyCodexPath(rootPath, path);
      if (f) out.push(f);
    }
  };
  await walk(rootPath, 0);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
