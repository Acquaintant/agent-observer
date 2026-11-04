/** `assistant` records → steps, grouped by message.id (design.md §4.1). */
import { assistantBlocks, contentText } from './content';
import { arr, isObj, num, obj, str } from './json';
import { claudeToolKind, defined } from './rules';
import { contentFlags, type RecordCtx } from './state';

export function assistantRecord({ st, j, at, raw, out }: RecordCtx): void {
  const msg = obj(j.message) ?? {};
  const id = str(msg.id) ?? str(j.uuid);
  if (!id) return;
  const model = str(msg.model);
  const flags = contentFlags(j, model === '<synthetic>' ? ['synthetic'] : []);
  if (!st.steps.has(id)) {
    st.steps.add(id);
    st.inTurn = true;
    const ref = str(j.requestRef);
    out.push(
      defined({
        type: 'step/start',
        time: at,
        raw,
        nativeRequestId: id,
        model,
        effort: str(j.effort),
        requestHeaderHash: ref ? st.requests.get(ref) : undefined,
      }),
    );
  }
  // One line carries one content block (apiBlockIndex); lines of a message arrive in order.
  const blocks = assistantBlocks(msg.content, flags, str(j.uuid));
  if (blocks.length > 0) {
    out.push({ type: 'step/output', time: at, raw, nativeRequestId: id, blocks });
  }
  for (const c of arr(msg.content) ?? []) {
    if (!isObj(c) || (c.type !== 'tool_use' && c.type !== 'server_tool_use')) continue;
    const callId = str(c.id);
    if (!callId) continue;
    const name = str(c.name) ?? 'unknown';
    st.toolNames.set(callId, name);
    out.push({
      type: 'tool/call',
      time: at,
      raw,
      nativeCallId: callId,
      nativeRequestId: id,
      name,
      kind: claudeToolKind(name),
      input: c.input ?? null,
    });
  }
  const u = obj(msg.usage);
  const stop = str(msg.stop_reason);
  if (stop) st.lastStepStop = stop;
  if (!u && !stop && j.isApiErrorMessage !== true) return;
  out.push(
    defined({
      type: 'step/usage',
      time: at,
      raw,
      nativeRequestId: id,
      // Anthropic usage: input_tokens already excludes cache reads and writes.
      usage: u
        ? {
            input: num(u.input_tokens) ?? 0,
            output: num(u.output_tokens) ?? 0,
            cacheRead: num(u.cache_read_input_tokens) ?? 0,
            cacheWrite: num(u.cache_creation_input_tokens) ?? 0,
            reasoning: num(obj(u.output_tokens_details)?.thinking_tokens) ?? 0,
          }
        : {},
      stopReason: stop,
      endedAt: at,
      error:
        j.isApiErrorMessage === true
          ? (str(j.error) ?? contentText(msg.content).slice(0, 2000))
          : undefined,
    }),
  );
}
