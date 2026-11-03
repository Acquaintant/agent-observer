/** `attachment`, `system`, `api-request*` records. */
import { createHash } from 'node:crypto';
import {
  type CompactionTrigger,
  privateValues,
  redactValues,
  scrubPrivate,
  type TurnStatus,
} from '@agent-observer/model';
import { arr, canonicalJson, num, type Obj, obj, str } from './json';
import { COMPACTION_MISSING, defined, IGNORED_SYSTEM } from './rules';
import { contentFlags, type ParserState, type RecordCtx } from './state';

/** Returns true when the record ended a turn (SubagentStop in a subagent transcript). */
export function attachmentRecord({ st, j, at, raw, out }: RecordCtx): boolean {
  const a = obj(j.attachment) ?? {};
  const type = str(a.type) ?? '';
  if (type.startsWith('hook_')) {
    const toolUseId = str(a.toolUseID);
    const event = str(a.hookEvent) ?? str(a.hookName) ?? 'unknown';
    out.push(
      defined({
        type: 'hook/run',
        time: at,
        raw,
        event,
        command: str(a.command),
        decision: type === 'hook_success' ? undefined : type.slice('hook_'.length),
        exitCode: num(a.exitCode),
        durationMs: num(a.durationMs),
        stdout: str(a.stdout) || str(a.content) || undefined,
        stderr: str(a.stderr) || undefined,
        nativeToolCallId: toolUseId?.startsWith('toolu_') ? toolUseId : undefined,
      }),
    );
    if (st.isSubagent && event === 'SubagentStop' && st.inTurn) {
      out.push({ type: 'turn/end', time: at, raw, status: 'completed' });
      st.inTurn = false;
      return true;
    }
    return false;
  }
  // Attachments that were rendered into the model context; others are bookkeeping.
  privateValues(j, st.privateValues);
  const rendered = (arr(j.rendered) ?? [])
    .map((r) => str(obj(r)?.content))
    .filter((x): x is string => x !== undefined)
    .map((x) => redactValues(x, st.privateValues));
  if (rendered.length > 0) {
    const nativeId = str(j.uuid);
    out.push({
      type: 'step/output',
      time: at,
      raw,
      blocks: [
        {
          role: j.renderedRole === 'user' ? 'user' : 'system',
          kind: 'attachment',
          text: rendered.join('\n'),
          flags: contentFlags(j),
          ...(nativeId !== undefined ? { nativeId } : {}),
        },
      ],
    });
  }
  return false;
}

/** Returns true when the record ended a turn. */
export function systemRecord({ st, j, at, raw, out }: RecordCtx): boolean {
  const sub = str(j.subtype);
  if (sub === 'turn_duration') {
    const stop = st.lastStepStop;
    const status: TurnStatus =
      stop === undefined || stop === 'end_turn' || stop === 'stop_sequence'
        ? 'completed'
        : 'interrupted';
    out.push(defined({ type: 'turn/end', time: at, raw, status, durationMs: num(j.durationMs) }));
    st.inTurn = false;
    return true;
  }
  if (sub === 'compact_boundary') {
    const m = obj(j.compactMetadata) ?? {};
    const trig = str(m.trigger);
    const kept = arr(obj(m.preservedMessages)?.uuids)?.filter(
      (x): x is string => typeof x === 'string',
    );
    out.push(
      defined({
        type: 'compaction/start',
        time: at,
        raw,
        trigger: (trig === 'manual'
          ? 'manual'
          : trig === 'auto'
            ? 'auto'
            : 'unknown') as CompactionTrigger,
        preTokens: num(m.preTokens),
        postTokens: num(m.postTokens),
        durationMs: num(m.durationMs),
        keptNativeIds: kept,
        shadowedUntilNativeId: str(j.logicalParentUuid),
        missing: [...COMPACTION_MISSING],
      }),
    );
    st.compactionOpen = true;
    return false;
  }
  if (sub !== undefined && IGNORED_SYSTEM.has(sub)) return false;
  const text = str(j.content);
  if (text !== undefined) {
    const nativeId = str(j.uuid);
    out.push({
      type: 'step/output',
      time: at,
      raw,
      blocks: [
        {
          role: 'system',
          kind: 'meta',
          text,
          flags: contentFlags(j, ['meta']),
          ...(nativeId !== undefined ? { nativeId } : {}),
        },
      ],
    });
    return false;
  }
  out.push({
    type: 'unknown',
    time: at,
    raw,
    recordType: `system/${sub ?? ''}`,
    json: scrubPrivate(j, privateValues(j, st.privateValues)),
  });
  return false;
}

/** `api-request-shape`: remember the system prompt + tool definitions by shapeHash. */
export function shapeRecord(st: ParserState, j: Obj): void {
  const hash = str(j.shapeHash);
  const shape = obj(j.shape);
  if (!hash || !shape) return;
  const tools = arr(shape.tools) ?? [];
  st.shapes.set(hash, {
    system: JSON.stringify(shape.system ?? null),
    tools: JSON.stringify(tools),
    toolNames: tools.map((t) => str(obj(t)?.name)).filter((x): x is string => x !== undefined),
  });
}

/**
 * `api-request`: the request header is sha256(system ‖ tools ‖ canonical params); emitted once
 * per hash. The assistant line's `requestRef` points back to the request id.
 */
export function requestRecord({ st, j, at, raw, out }: RecordCtx): void {
  const id = str(j.id);
  const shape = st.shapes.get(str(j.shapeHash) ?? '');
  if (!id || !shape) return;
  const params = obj(j.params) ?? {};
  const hash = createHash('sha256')
    .update(`${shape.system}\u0000${shape.tools}\u0000${canonicalJson(params)}`)
    .digest('hex');
  st.requests.set(id, hash);
  if (st.emittedHeaders.has(hash)) return;
  st.emittedHeaders.add(hash);
  out.push(
    defined({
      type: 'request/header',
      time: at,
      raw,
      hash,
      system: shape.system,
      tools: shape.tools,
      toolNames: shape.toolNames,
      params,
      model: str(params.model),
    }),
  );
}
