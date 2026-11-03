/** session/start and the child-side subagent/link (subagent .meta.json). */
import { claudeSessionId, type ObsEvent, type RawRef } from '@agent-observer/model';
import { obj, str } from './json';
import { defined } from './rules';
import type { ParserState, RecordCtx } from './state';

export function sessionStartEvent(st: ParserState, at: number, raw: RawRef): ObsEvent {
  const meta = obj(st.file.meta);
  return defined({
    type: 'session/start',
    time: at,
    raw,
    sessionId: st.sessionId,
    agent: 'claude-code' as const,
    nativeId: st.isSubagent ? `agent-${st.file.subagentId}` : (st.nativeUuid ?? ''),
    cwd: st.meta.cwd,
    gitBranch: st.meta.gitBranch,
    cliVersion: st.meta.cliVersion,
    title: st.meta.title,
    parent:
      st.isSubagent && st.nativeUuid
        ? { nativeId: st.nativeUuid, kind: 'subagent' as const }
        : undefined,
    agentType: str(meta?.agentType),
    agentName: str(meta?.name) ?? str(meta?.description),
  });
}

/** Emits session/start on the first record and whenever cwd / branch / version change. */
export function sessionMeta({ st, j, at, raw, out }: RecordCtx): void {
  let changed = !st.started;
  const set = (k: 'cwd' | 'gitBranch' | 'cliVersion', v: string | undefined) => {
    if (v && v !== st.meta[k]) {
      st.meta[k] = v;
      changed = true;
    }
  };
  set('cwd', str(j.cwd));
  set('gitBranch', str(j.gitBranch));
  set('cliVersion', str(j.version));
  if (!changed) return;
  out.push(sessionStartEvent(st, at, raw));
  if (st.started) return;
  st.started = true;
  if (!st.isSubagent || !st.nativeUuid) return;
  const meta = obj(st.file.meta);
  out.push(
    defined({
      type: 'subagent/link',
      time: at,
      raw,
      parentSessionId: claudeSessionId(st.nativeUuid),
      childSessionId: st.sessionId,
      childNativeId: `agent-${st.file.subagentId}`,
      nativeToolCallId: str(meta?.toolUseId),
      kind: 'subagent' as const,
      agentType: str(meta?.agentType),
      agentName: str(meta?.name) ?? str(meta?.description),
      meta,
    }),
  );
}

/** ai-title / custom-title / legacy summary records update the session title. */
export function titleRecord(ctx: RecordCtx): void {
  const { st, j } = ctx;
  const title = str(j.customTitle) ?? str(j.aiTitle) ?? str(j.summary);
  if (title && title !== st.meta.title) {
    st.meta.title = title;
    ctx.out.push(sessionStartEvent(st, ctx.at, ctx.raw));
  }
}
