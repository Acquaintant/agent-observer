/**
 * @agent-observer/adapter-codex — translates codex records (RawRecord) into ObsEvent
 * (design.md §4, architecture.md §3.3). Pure: no filesystem, database or network access.
 *
 * M0: package skeleton only; the parser is implemented in M3.
 */
import type { Adapter } from '@agent-observer/model';

export type { Adapter, ParseContext, Parser } from '@agent-observer/model';

/** Incremented whenever parsing rules change; stale sessions are rebuilt (design.md §4.3). */
export const ADAPTER_VERSION = 0;

function notImplemented(): never {
  throw new Error('@agent-observer/adapter-codex is not implemented yet (M3)');
}

export const codexAdapter: Adapter = {
  agent: 'codex',
  version: ADAPTER_VERSION,
  matches: notImplemented,
  createParser: notImplemented,
};
