/**
 * @agent-observer/source — session file discovery, incremental reading and rewrite detection
 * (architecture.md §3.2). Knows nothing about what the records mean. Codex discovery and `.zst`
 * decompression land in M3.
 */
export type { DiscoveredFile, FileCodec, FileRole, RawRecord } from '@agent-observer/model';
export * from './discover';
export * from './fingerprint';
export * from './identity';
export * from './liveness';
export * from './reader';
export * from './roots';
export * from './watcher';
