/** Record classification rules for the Claude Code parser (design.md §4.1). */
import type { CompactionMissingField, ToolKind } from '@agent-observer/model';

/** Records that carry no observable content; recognised so they are not reported as unknown. */
export const IGNORED_TYPES: ReadonlySet<string> = new Set([
  'last-prompt',
  'mode',
  'permission-mode',
  'atis-latch',
  'tools-used',
  'file-history-snapshot',
  'queue-operation',
  'cost-state',
  'api-request-blob',
  'tag',
  'pr-link',
  'agent-name',
  'agent-color',
  'agent-setting',
  'worktree-state',
]);

/** Records that prepare the next model request; the safe point must not pass them. */
export const PRELUDE_TYPES: ReadonlySet<string> = new Set([
  'api-request',
  'api-request-shape',
  'api-request-blob',
]);

/** `system` subtypes that are known but produce no event (hooks are recorded individually). */
export const IGNORED_SYSTEM: ReadonlySet<string> = new Set(['stop_hook_summary']);

export const LOCAL_COMMAND_RE: RegExp =
  /^\s*<(command-name|command-message|local-command-stdout|local-command-stderr|local-command-caveat)>/;
export const INTERRUPT_RE: RegExp = /^\[Request interrupted by user/;
export const DENIED_RE: RegExp =
  /doesn't want to proceed|rejected|permission (?:was )?denied|was blocked/i;

/** Claude Code does not record the compaction prompt, raw output or the call's own usage. */
export const COMPACTION_MISSING: readonly CompactionMissingField[] = [
  'prompt',
  'rawOutput',
  'callUsage',
];

export function claudeToolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  if (name === 'Agent' || name === 'Task') return 'subagent';
  if (name === 'Bash' || name === 'PowerShell' || name === 'BashOutput') return 'shell';
  return 'builtin';
}

/** Drops keys whose value is undefined (exactOptionalPropertyTypes-friendly construction). */
export function defined<T>(o: { [K in keyof T]: T[K] | undefined }): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}
