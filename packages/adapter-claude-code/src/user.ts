/** `user` records: prompts (turn/start), tool results, compaction summaries, context input. */
import { claudeSubagentSessionId, type ToolStatus, type TurnTrigger } from '@agent-observer/model';
import { contentText, exitCodeOf, toolResultImages, toolResultText, userBlocks } from './content';
import { arr, isObj, num, type Obj, obj, str } from './json';
import { claudeToolKind, DENIED_RE, defined, INTERRUPT_RE, LOCAL_COMMAND_RE } from './rules';
import { contentFlags, type ParserState, type RecordCtx } from './state';

function trigger(st: ParserState, j: Obj): TurnTrigger {
  if (st.isSubagent) return 'subagent';
  const ps = str(j.promptSource);
  const origin = str(obj(j.origin)?.kind) ?? str(j.turnOrigin);
  if (ps === 'typed' || origin === 'human') return 'human';
  if (ps === 'queued' || origin === 'queued' || origin === 'task-notification') return 'queued';
  return 'system';
}

/** Returns true when the record ended a turn. */
export function userRecord(ctx: RecordCtx): boolean {
  const { st, j, at, raw, out } = ctx;
  const content = obj(j.message)?.content;
  const uuid = str(j.uuid);
  if (j.isCompactSummary === true) {
    out.push({
      type: 'compaction/summary',
      time: at,
      raw,
      text: contentText(content),
      encrypted: false,
    });
    out.push({ type: 'compaction/end', time: at, raw });
    st.compactionOpen = false;
    return false;
  }
  const results = (arr(content) ?? []).filter(
    (c): c is Obj => isObj(c) && c.type === 'tool_result',
  );
  if (results.length > 0) {
    for (const c of results) toolResult(ctx, c, results.length);
    const rest = userBlocks(content, contentFlags(j), uuid);
    if (rest.length > 0) out.push({ type: 'step/output', time: at, raw, blocks: rest });
    return false;
  }
  const text = contentText(content);
  const explicit =
    j.promptSource !== undefined || j.turnOrigin !== undefined || obj(j.origin)?.kind !== undefined;
  const isMeta = j.isMeta === true;
  const localCommand = LOCAL_COMMAND_RE.test(text);
  const interrupt = INTERRUPT_RE.test(text);
  const plainPrompt = !isMeta && !localCommand && !interrupt;
  // Subagent transcripts have no promptSource: their first plain prompt starts the turn, and
  // later turns (resumed via SendMessage) carry an `origin`.
  const startsTurn = explicit || (st.isSubagent ? !st.anyTurn && plainPrompt : plainPrompt);
  if (startsTurn) {
    st.inTurn = true;
    st.anyTurn = true;
    st.lastStepStop = undefined;
    out.push(
      defined({
        type: 'turn/start',
        time: at,
        raw,
        nativeId: str(j.promptId) ?? uuid,
        trigger: trigger(st, j),
        blocks: userBlocks(content, contentFlags(j), uuid),
      }),
    );
    return false;
  }
  const asMeta = isMeta || localCommand;
  out.push({
    type: 'step/output',
    time: at,
    raw,
    blocks: userBlocks(content, contentFlags(j, asMeta ? ['meta'] : []), uuid).map((b) =>
      b.kind === 'text' && asMeta ? { ...b, kind: 'meta' as const } : b,
    ),
  });
  if (interrupt && st.inTurn) {
    out.push({ type: 'turn/end', time: at, raw, status: 'interrupted' });
    st.inTurn = false;
    return true;
  }
  return false;
}

function toolResult(ctx: RecordCtx, c: Obj, count: number): void {
  const { st, j, at, raw, out } = ctx;
  const id = str(c.tool_use_id);
  if (!id) return;
  // toolUseResult describes the result when the message carries exactly one tool result.
  const detail = count === 1 ? j.toolUseResult : undefined;
  const d = obj(detail);
  const text = toolResultText(c.content);
  let status: ToolStatus = 'ok';
  if (c.is_error === true) status = DENIED_RE.test(text) ? 'denied' : 'error';
  else if (d?.interrupted === true) status = 'interrupted';
  out.push(
    defined({
      type: 'tool/result',
      time: at,
      raw,
      nativeCallId: id,
      nativeId: str(j.uuid),
      status,
      output: text,
      detail,
      exitCode: exitCodeOf(detail),
      durationMs: num(d?.durationMs) ?? num(d?.totalDurationMs),
      endedAt: at,
    }),
  );
  const images = toolResultImages(c.content, id, contentFlags(j), str(j.uuid));
  if (images.length > 0) out.push({ type: 'step/output', time: at, raw, blocks: images });
  const agentId = str(d?.agentId);
  const name = st.toolNames.get(id);
  if (!agentId || !st.nativeUuid) return;
  if (name !== undefined && claudeToolKind(name) !== 'subagent') return;
  try {
    out.push({
      type: 'subagent/link',
      time: at,
      raw,
      parentSessionId: st.sessionId,
      childSessionId: claudeSubagentSessionId(st.nativeUuid, agentId),
      childNativeId: `agent-${agentId}`,
      nativeToolCallId: id,
      kind: 'subagent',
    });
  } catch {
    // malformed agent id: no link
  }
}
