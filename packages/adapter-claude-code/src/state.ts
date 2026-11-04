import type {
  ContentFlag,
  DiscoveredFile,
  ObsEvent,
  RawRef,
  SessionId,
} from '@agent-observer/model';
import type { Obj } from './json';

/** Captured `api-request-shape`: the serialised system prompt and tool definitions. */
export interface Shape {
  system: string;
  tools: string;
  toolNames: string[];
}

/** Mutable per-file parser state shared by the record handlers. */
export interface ParserState {
  readonly file: DiscoveredFile;
  readonly sessionId: SessionId;
  /** Main transcript uuid (for subagents: the parent's). */
  readonly nativeUuid: string | undefined;
  readonly isSubagent: boolean;
  lastTime: number;
  started: boolean;
  meta: { cwd?: string; gitBranch?: string; cliVersion?: string; title?: string };
  inTurn: boolean;
  anyTurn: boolean;
  compactionOpen: boolean;
  /** message.ids that already produced a step/start. */
  steps: Set<string>;
  lastStepStop: string | undefined;
  shapes: Map<string, Shape>;
  /** api-request id → request header hash. */
  requests: Map<string, string>;
  emittedHeaders: Set<string>;
  /** tool_use id → tool name. */
  toolNames: Map<string, string>;
  /** Values of account fields seen so far; masked in rendered text (design.md §6). */
  privateValues: Set<string>;
  /** Record uuid → parentUuid, to walk a compaction's `preservedSegment`. */
  parents: Map<string, string>;
}

/** Arguments every record handler receives. */
export interface RecordCtx {
  st: ParserState;
  j: Obj;
  at: number;
  raw: RawRef;
  out: ObsEvent[];
}

export function contentFlags(j: Obj, extra: ContentFlag[] = []): ContentFlag[] {
  const f: ContentFlag[] = [...extra];
  if (j.isSidechain === true) f.push('sidechain');
  if (j.isMeta === true && !f.includes('meta')) f.push('meta');
  return f;
}
