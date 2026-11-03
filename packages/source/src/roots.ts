import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface SourceRoots {
  claudeCode: string[];
  codex: string[];
}

/** Default roots (architecture.md §6): ~/.claude/projects, ~/.codex/{sessions,archived_sessions}. */
export function defaultRoots(home: string = homedir()): SourceRoots {
  return {
    claudeCode: [join(home, '.claude', 'projects')],
    codex: [join(home, '.codex', 'sessions'), join(home, '.codex', 'archived_sessions')],
  };
}

/** `~/.claude/sessions`: one `<pid>.json` per running Claude Code process (liveness). */
export function claudeSessionsDir(home: string = homedir()): string {
  return join(home, '.claude', 'sessions');
}

/** Expands a leading `~` and resolves to an absolute path. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return resolve(path);
}
