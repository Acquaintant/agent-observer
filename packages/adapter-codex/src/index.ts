/**
 * @agent-observer/adapter-codex — translates Codex rollout records (RawRecord) into ObsEvent
 * (design.md §4.2, architecture.md §3.3). Pure: no filesystem, database or network access.
 * `.jsonl.zst` files are decompressed by the source layer and parsed by the same adapter.
 */
import type { Adapter } from '@agent-observer/model';
import { CodexParser } from './parser';

export type { Adapter, ParseContext, Parser } from '@agent-observer/model';
export { CodexParser } from './parser';
export { codexUsage } from './rules';

/** Incremented whenever parsing rules change; stale sessions are rebuilt (design.md §4.3). */
export const ADAPTER_VERSION = 3;

export const codexAdapter: Adapter = {
  agent: 'codex',
  version: ADAPTER_VERSION,
  matches: (file) => file.agent === 'codex' && file.role === 'main',
  holdsBack: true,
  createParser: (ctx) => new CodexParser(ctx),
};
