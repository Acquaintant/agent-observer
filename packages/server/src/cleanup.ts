/**
 * Claude Code cleanup reminder (design.md Q14, §5.6, §7). Claude Code deletes transcripts that
 * were not modified for `cleanupPeriodDays` (default 30). agent-observer never changes that
 * setting (Q16): it only reads that one key from Claude's `settings.json` and tells the user
 * which sessions are about to lose their source file — or already have — and that the archive
 * (raw lines + parsed content) keeps them.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sessionIdForFile } from '@agent-observer/ingest';
import type { CleanupReminder, SessionId } from '@agent-observer/model';
import { classifyClaudePath } from '@agent-observer/source';
import type { IngestRepository } from '@agent-observer/storage';

/** Claude Code's default `cleanupPeriodDays`. */
export const CLAUDE_CLEANUP_DEFAULT_DAYS = 30;
/** Warn this many days before the deletion (design.md Q14). */
export const CLEANUP_WARN_DAYS = 7;
const DAY = 86_400_000;

/** `settings.json` next to a Claude projects root (`~/.claude/projects` → `~/.claude`). */
export function claudeSettingsPath(projectsRoot: string): string {
  return join(dirname(projectsRoot), 'settings.json');
}

/** Claude Code's managed (enterprise) settings file on this platform. */
export function managedSettingsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\ProgramData\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

/**
 * The files `cleanupPeriodDays` is read from, highest precedence first (Claude Code's order):
 * managed settings, then per root `settings.local.json`, then `settings.json`.
 */
export function cleanupSettingsPaths(
  projectsRoots: readonly string[],
  managed: string | null = managedSettingsPath(),
): string[] {
  const user = projectsRoots.flatMap((r) => [
    join(dirname(r), 'settings.local.json'),
    claudeSettingsPath(r),
  ]);
  return [...(managed ? [managed] : []), ...user];
}

/**
 * Claude Code's `cleanupPeriodDays` from the first settings file (in precedence order) that sets
 * it; only that key is looked at, the rest of the parsed file is dropped. Never writes.
 */
export function readCleanupPeriod(settingsPaths: readonly string[]): {
  days: number;
  source: 'settings' | 'default';
} {
  for (const p of settingsPaths) {
    let text: string;
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    try {
      const v = (JSON.parse(text) as { cleanupPeriodDays?: unknown } | null)?.cleanupPeriodDays;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0)
        return { days: v, source: 'settings' };
    } catch {
      // unreadable settings: Claude Code's default applies
    }
  }
  return { days: CLAUDE_CLEANUP_DEFAULT_DAYS, source: 'default' };
}

function sessionOf(rootPath: string, path: string): SessionId | null {
  const f = classifyClaudePath(rootPath, path);
  if (!f || f.role === 'subagent_meta') return null;
  try {
    return sessionIdForFile(f);
  } catch {
    return null;
  }
}

/** Which Claude sessions lose (or lost) their transcript, from the files' last modification. */
export async function cleanupReminder(
  files: Pick<IngestRepository, 'listFiles'>,
  claudeRoots: readonly string[],
  now: number = Date.now(),
  opts: { warnDays?: number; managedSettingsPath?: string | null } = {},
): Promise<CleanupReminder> {
  const warnDays = opts.warnDays ?? CLEANUP_WARN_DAYS;
  const { days, source } = readCleanupPeriod(
    cleanupSettingsPaths(
      claudeRoots,
      opts.managedSettingsPath === undefined ? managedSettingsPath() : opts.managedSettingsPath,
    ),
  );
  const deletes = new Map<SessionId, number>();
  const missing = new Set<SessionId>();
  for (const f of await files.listFiles({ agent: 'claude-code' })) {
    if (f.role === 'subagent_meta' || f.status === 'superseded') continue;
    const id = sessionOf(f.rootPath, f.path);
    if (!id) continue;
    if (f.status === 'missing') {
      missing.add(id);
      continue;
    }
    if (f.mtimeMs === null) continue;
    const at = f.mtimeMs + days * DAY;
    deletes.set(id, Math.min(deletes.get(id) ?? at, at));
  }
  const all = [...deletes.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  return {
    cleanupPeriodDays: days,
    source,
    warnDays,
    expiring: all
      .filter(([, at]) => at <= now + warnDays * DAY)
      .map(([sessionId, deletesAt]) => ({ sessionId, deletesAt })),
    oldestDeletesAt: all[0]?.[1] ?? null,
    sourceMissing: missing.size,
  };
}
