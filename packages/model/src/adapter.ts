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
}

export interface Adapter {
  readonly agent: AgentKind;
  /** ADAPTER_VERSION: incremented whenever parsing rules change; triggers a rebuild. */
  readonly version: number;
  /**
   * Its parsers hold output back while the file may still grow (Codex: the last step of a
   * `.jsonl` until its usage record arrives), so `flush(true)` can emit more than
   * `flush(false)`. Ingest then remembers whether a file's last flush was final, and makes it
   * up when the session ends without another byte (design.md §5.4 step 3).
   */
  readonly holdsBack?: boolean;
  matches(file: DiscoveredFile): boolean;
  /** One stateful parser per file. */
  createParser(ctx: ParseContext): Parser;
}

export interface Parser {
  /** Feed one line; returns zero or more events. */
  push(record: RawRecord): ObsEvent[];
  /**
   * Called at the end of the input read so far. `final`: the file is not expected to grow (its
   * session is not live), so what is held back for a possible append is emitted now, exactly
   * as it would be had the file been read once, finished. Whether a file is final is decided
   * at each flush, not when the parser is created: a session that was live when its parser
   * started ends later without another byte.
   */
  flush(final?: boolean): ObsEvent[];
  /** Start of the earliest turn that has not ended yet, i.e. the next `resume_offset`. */
  safePoint(): RawRef;
}
