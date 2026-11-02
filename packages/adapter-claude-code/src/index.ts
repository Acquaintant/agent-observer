/**
 * @agent-observer/adapter-claude-code — translates claude-code records (RawRecord) into ObsEvent
 * (design.md §4, architecture.md §3.3). Pure: no filesystem, database or network access.
 *
 * M0: package skeleton only; the parser is implemented in M1.
 */
import type { Adapter } from '@agent-observer/model';

export type { Adapter, ParseContext, Parser } from '@agent-observer/model';

/** Incremented whenever parsing rules change; stale sessions are rebuilt (design.md §4.3). */
export const ADAPTER_VERSION = 0;

function notImplemented(): never {
  throw new Error('@agent-observer/adapter-claude-code is not implemented yet (M1)');
}

export const claudeCodeAdapter: Adapter = {
  agent: 'claude-code',
  version: ADAPTER_VERSION,
  matches: notImplemented,
  createParser: notImplemented,
};
