/**
 * Adapter / Parser contract (architecture.md §3.3).
 *
 * Both agent adapters implement the same interface and the ingest package consumes it.
 * Because adapters may depend only on `model` (architecture.md §2), the shared interface
 * lives here rather than in either adapter package.
 */
import type { ObsEvent } from './events';
import type { AgentKind, SessionId } from './ids';
import type { DiscoveredFile, RawRecord, RawRef } from './raw';

export interface ParseContext {
  file: DiscoveredFile;
  fileId: number;
  /** Session the file belongs to, when ingest already knows it. */
  sessionId?: SessionId;
  /** Byte offset / line the parser starts at (a previous `safePoint()`, or 0). */
  startOffset: number;
  startLine: number;
  /**
   * The file is not expected to grow (its session is not live when the parser is created), so
   * `flush()` may emit what it holds back for a possible append (Codex: the last step of a
   * `.jsonl` that never got its usage record).
   */
  final?: boolean;
}

export interface Adapter {
  readonly agent: AgentKind;
  /** ADAPTER_VERSION: incremented whenever parsing rules change; triggers a rebuild. */
  readonly version: number;
  matches(file: DiscoveredFile): boolean;
  /** One stateful parser per file. */
  createParser(ctx: ParseContext): Parser;
}

export interface Parser {
  /** Feed one line; returns zero or more events. */
  push(record: RawRecord): ObsEvent[];
  /** Called at end of input to close unfinished steps. */
  flush(): ObsEvent[];
  /** Start of the earliest turn that has not ended yet, i.e. the next `resume_offset`. */
  safePoint(): RawRef;
}
