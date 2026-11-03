import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { DiscoveredFile } from '@agent-observer/model';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MAIN_RE = new RegExp(`^(${UUID})\\.jsonl$`, 'i');
const SUB_RE = /^agent-([A-Za-z0-9_-]{1,128})\.jsonl$/;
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

async function readJson(path: string): Promise<unknown> {
  try {
    const st = await stat(path);
    const hit = jsonCache.get(path);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    jsonCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, value });
    return value;
  } catch {
    jsonCache.delete(path);
    return undefined;
  }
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

/** Codex discovery lands in M3; until then no Codex files are reported. */
export async function discoverCodex(_rootPath: string): Promise<DiscoveredFile[]> {
  return [];
}
