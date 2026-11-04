import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Native ids of Claude Code sessions whose process is running (architecture.md §3.2): each
 * running CLI writes `~/.claude/sessions/<pid>.json` with its `sessionId`; the file is only
 * trusted while that pid is alive.
 */
export async function liveClaudeSessions(sessionsDir: string): Promise<Set<string>> {
  const out = new Set<string>();
  let names: string[];
  try {
    names = await readdir(sessionsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    try {
      const j = JSON.parse(await readFile(join(sessionsDir, name), 'utf8')) as {
        pid?: unknown;
        sessionId?: unknown;
      };
      const pid = typeof j.pid === 'number' ? j.pid : Number(m[1]);
      if (typeof j.sessionId === 'string' && alive(pid)) out.add(j.sessionId.toLowerCase());
    } catch {
      // partially written or unreadable: ignore
    }
  }
  return out;
}

/** A Codex `.jsonl` modified within this window counts as live (design.md §5.4). */
export const CODEX_LIVE_MS: number = 5 * 60_000;

/**
 * Codex has no pid registry: a rollout is live while its plain `.jsonl` is still being written
 * (modified within `CODEX_LIVE_MS`). `.zst` files are finished rollouts.
 */
export function codexLive(codec: 'none' | 'zstd', mtimeMs: number, now: number): boolean {
  return codec === 'none' && now - mtimeMs < CODEX_LIVE_MS;
}
