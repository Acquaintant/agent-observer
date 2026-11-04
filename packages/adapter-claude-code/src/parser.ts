/**
 * Claude Code transcript parser (design.md §4.1): one stateful instance per file.
 *
 *  - user with `promptSource` / `origin` / `turnOrigin` (subagents: the first plain prompt;
 *    older transcripts: any plain non-meta prompt)          → turn/start
 *  - system/turn_duration (subagents: the SubagentStop hook) → turn/end
 *  - assistant, grouped by message.id                         → step/start, /output, /usage
 *  - api-request-shape + api-request (requestRef)             → request/header (by hash)
 *  - tool_use / user.tool_result + toolUseResult              → tool/call / tool/result
 *  - attachment.hook_*                                         → hook/run
 *  - subagent .meta.json (toolUseId), toolUseResult.agentId   → subagent/link
 *  - system/compact_boundary, user.isCompactSummary           → compaction/start, /summary, /end
 *  - meta user messages, rendered attachments, system notices → step/output without a
 *    nativeRequestId (context input belonging to the turn, not to a model response)
 *  - anything unrecognised                                     → unknown (kept verbatim)
 */
import {
  claudeSessionId,
  claudeSubagentSessionId,
  type ObsEvent,
  type ParseContext,
  type Parser,
  privateValues,
  type RawRecord,
  type RawRef,
  rawRefOf,
  type SessionId,
  scrubPrivate,
} from '@agent-observer/model';
import { assistantRecord } from './assistant';
import { isObj, str, time } from './json';
import { IGNORED_TYPES, PRELUDE_TYPES } from './rules';
import { sessionMeta, titleRecord } from './session';
import type { ParserState, RecordCtx } from './state';
import { attachmentRecord, requestRecord, shapeRecord, systemRecord } from './system';
import { userRecord } from './user';

export class ClaudeCodeParser implements Parser {
  readonly #st: ParserState;
  #safe: RawRef;
  #pendingSinceSafe = false;

  constructor(ctx: ParseContext) {
    const f = ctx.file;
    const isSubagent = f.role === 'subagent';
    let sessionId: SessionId;
    if (ctx.sessionId) sessionId = ctx.sessionId;
    else if (f.nativeSessionId && isSubagent && f.subagentId)
      sessionId = claudeSubagentSessionId(f.nativeSessionId, f.subagentId);
    else if (f.nativeSessionId) sessionId = claudeSessionId(f.nativeSessionId);
    else throw new Error(`cannot derive a session id for ${f.path}`);
    this.#st = {
      file: f,
      sessionId,
      nativeUuid: f.nativeSessionId?.toLowerCase(),
      isSubagent,
      lastTime: 0,
      started: false,
      meta: {},
      inTurn: false,
      anyTurn: false,
      compactionOpen: false,
      steps: new Set(),
      lastStepStop: undefined,
      shapes: new Map(),
      requests: new Map(),
      emittedHeaders: new Set(),
      toolNames: new Map(),
      privateValues: new Set(),
      parents: new Map(),
    };
    this.#safe = { fileId: ctx.fileId, line: ctx.startLine, offset: ctx.startOffset, len: 0 };
  }

  get sessionId(): SessionId {
    return this.#st.sessionId;
  }

  safePoint(): RawRef {
    return { ...this.#safe };
  }

  flush(): ObsEvent[] {
    // Steps are emitted line by line, so nothing is buffered.
    return [];
  }

  push(record: RawRecord): ObsEvent[] {
    const out: ObsEvent[] = [];
    if (record.parseError !== undefined || !isObj(record.json)) {
      this.#advance(record, undefined, out, false);
      return out;
    }
    const j = record.json;
    const st = this.#st;
    const t = time(j.timestamp);
    if (t !== undefined && t > st.lastTime) st.lastTime = t;
    const ctx: RecordCtx = { st, j, at: t ?? st.lastTime, raw: rawRefOf(record), out };
    sessionMeta(ctx);
    const uuid = str(j.uuid);
    const parent = str(j.parentUuid);
    if (uuid !== undefined && parent !== undefined) st.parents.set(uuid, parent);
    const type = str(j.type);
    let turnEnded = false;
    switch (type) {
      case 'user':
        turnEnded = userRecord(ctx);
        break;
      case 'assistant':
        assistantRecord(ctx);
        break;
      case 'attachment':
        turnEnded = attachmentRecord(ctx);
        break;
      case 'system':
        turnEnded = systemRecord(ctx);
        break;
      case 'api-request-shape':
        shapeRecord(st, j);
        break;
      case 'api-request':
        requestRecord(ctx);
        break;
      case 'ai-title':
      case 'custom-title':
      case 'summary':
        titleRecord(ctx);
        break;
      default:
        if (type === undefined || !IGNORED_TYPES.has(type)) {
          out.push({
            type: 'unknown',
            time: ctx.at,
            raw: ctx.raw,
            ...(type !== undefined ? { recordType: type } : {}),
            json: scrubPrivate(j, privateValues(j, st.privateValues)),
          });
        }
    }
    this.#advance(record, type, out, turnEnded);
    return out;
  }

  /**
   * design.md §5.4 step 3: the next resume offset. It moves right after a turn ends, and past
   * records that leave nothing pending while no turn is open. Records that prepare the next
   * request (api-request*), context blocks between turns and open compactions hold it back,
   * because rows built from them are completed by records that come later.
   */
  #advance(record: RawRecord, type: string | undefined, out: ObsEvent[], turnEnded: boolean): void {
    const after: RawRef = {
      fileId: record.fileId,
      line: record.line + 1,
      offset: record.nextOffset ?? record.offset + record.len + 1,
      len: 0,
    };
    if (turnEnded) {
      this.#safe = after;
      this.#pendingSinceSafe = false;
      return;
    }
    const st = this.#st;
    const meaningful = out.some((e) => e.type !== 'session/start');
    const prelude = type !== undefined && PRELUDE_TYPES.has(type);
    if (!st.inTurn && !st.compactionOpen && !this.#pendingSinceSafe && !meaningful && !prelude) {
      this.#safe = after;
      return;
    }
    this.#pendingSinceSafe = true;
  }
}
