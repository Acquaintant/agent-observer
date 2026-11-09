/**
 * @agent-observer/adapter-claude-code — translates Claude Code records (RawRecord) into ObsEvent
 * (design.md §4.1, architecture.md §3.3). Pure: no filesystem, database or network access.
 */
import type { Adapter } from '@agent-observer/model';
import { ClaudeCodeParser } from './parser';

export type { Adapter, ParseContext, Parser } from '@agent-observer/model';
export { ClaudeCodeParser } from './parser';
export { claudeToolKind } from './rules';

/** Incremented whenever parsing rules change; stale sessions are rebuilt (design.md §4.3). */
export const ADAPTER_VERSION = 3;

export const claudeCodeAdapter: Adapter = {
  agent: 'claude-code',
  version: ADAPTER_VERSION,
  matches: (file) =>
    file.agent === 'claude-code' && (file.role === 'main' || file.role === 'subagent'),
  createParser: (ctx) => new ClaudeCodeParser(ctx),
};
export {
  parseRawIndexLine,
  type RawIndexEntry,
  type RawRequestPart,
  type SplitRawRequest,
  splitRawRequest,
} from './raw-body';
