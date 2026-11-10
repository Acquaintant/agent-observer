/** Session view (design.md §7): header, context curve, ledger + inspector, compactions tab. */
import type { SessionNode } from '@agent-observer/model';
import { useEffect, useState } from 'react';
import { useCurve, useSessionTree, useStatus } from '../api/client';
import { ContextCurve } from '../components/ContextCurve';
import { CompactionDetail } from '../components/ContextView';
import { AgentTag, Badge, StatusBadge } from '../components/common';
import { duration, shortModel, tokens, totalTokens, when } from '../components/format';
import { Inspector } from '../components/Inspector';
import { Ledger } from '../components/Ledger';
import { type JumpTarget, sessionHref } from '../router';
import {
  jumpToCompaction,
  jumpToStep,
  jumpToTool,
  jumpToTurn,
  type SessionTab,
  useUi,
} from '../state/selection';

function Header({ node, tree }: { node: SessionNode; tree: SessionNode[] }) {
  const s = node.session;
  const u = s.stats.usage;
  const span = s.startedAt && s.lastEventAt ? s.lastEventAt - s.startedAt : null;
  return (
    <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
      <div className="flex items-center gap-2">
        <AgentTag agent={s.agent} />
        <StatusBadge status={s.status} />
        {s.depth > 0 ? (
          <Badge className="bg-violet-100 dark:bg-violet-900/40">
            subagent {s.agentType ?? ''}
          </Badge>
        ) : null}
        <h1 className="truncate text-base font-semibold">
          {s.title ?? s.firstPrompt?.split('\n')[0] ?? s.id}
        </h1>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-zinc-500">
        <span className="font-mono">{s.cwd}</span>
        {s.gitBranch ? <span>⎇ {s.gitBranch}</span> : null}
        {s.model ? <span>{shortModel(s.model)}</span> : null}
        {s.cliVersion ? <span>v{s.cliVersion}</span> : null}
        <span>{when(s.startedAt)}</span>
        {span !== null ? <span>{duration(span)}</span> : null}
        <span>
          {s.stats.turnCount} turns · {s.stats.stepCount} steps · {s.stats.toolCallCount} tools
          {s.stats.toolErrorCount > 0 ? ` (${s.stats.toolErrorCount} errors)` : ''}
        </span>
        <span title="input / cache read / cache write / output">
          {tokens(totalTokens(u))} tok ({tokens(u.input)} in · {tokens(u.cacheRead)} cache r ·{' '}
          {tokens(u.cacheWrite)} cache w · {tokens(u.output)} out)
        </span>
        <span>
          context peak {tokens(s.stats.peakContextTokens)} · last{' '}
          {tokens(s.stats.lastContextTokens)}
        </span>
        {s.stats.compactionCount > 0 ? (
          <span>
            ◆ {s.stats.compactionCount}{' '}
            {s.stats.compactionCount === 1 ? 'compaction' : 'compactions'}
          </span>
        ) : null}
        {s.parent ? (
          <a className="text-sky-600" href={sessionHref(s.parent.sessionId)}>
            ↑ parent session
          </a>
        ) : null}
        {tree.length > 1 && s.depth === 0 ? <span>⑂ {tree.length - 1} subagents</span> : null}
      </div>
    </div>
  );
}

/** Explains an empty context model (design.md §5.4 step 6). */
/**
 * Shown when the context model is incomplete (design.md §5.4 step 6), in one of these cases:
 * a file of the session was parsed by an older adapter (`adapterVersion` is the minimum over its
 * files, so an unfinished archive replay counts too); steps without context items; or the source
 * is gone and nothing was imported.
 */
function ContextModelBanner({ node }: { node: SessionNode }) {
  const s = node.session;
  const curve = useCurve(s.id);
  const status = useStatus();
  const current = status.data?.adapterVersions?.[s.agent];
  const old = current !== undefined && s.adapterVersion < current;
  const points = curve.data?.points.length;
  const empty = (points ?? 0) > 0 && curve.data?.contextItemCount === 0;
  const missing = s.status === 'source_missing';
  const unrebuilt = missing && points === 0;
  if (!old && !empty && !unrebuilt) return null;
  const text = !missing
    ? '上下文模型不可用：由旧版解析器导入（源文件还在时会自动重新导入）'
    : old || unrebuilt
      ? '上下文模型不完整：源文件已删除，从原始归档重新导入未完成或无法进行（启动时重试；doctor 列出无法重建的会话）'
      : '上下文模型不可用：由旧版解析器导入且源文件已删除';
  return (
    <div
      role="status"
      className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
    >
      {text}
    </div>
  );
}

/**
 * Stays mounted (hidden) once opened: a jump to the ledger and back finds the same compaction,
 * detail tab, expanded items and scroll position.
 */
function CompactionsTab({ sessionId, active }: { sessionId: string; active: boolean }) {
  const curve = useCurve(sessionId);
  const list = curve.data?.compactions ?? [];
  const [seq, setSeq] = useState<number | null>(null);
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const current = seq ?? list[0]?.seq ?? null;
  if (!opened) return null;
  if (list.length === 0)
    return active ? (
      <p className="p-6 text-sm text-zinc-500">No compactions in this session.</p>
    ) : null;
  return (
    <div
      className={`${active ? 'grid' : 'hidden'} min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,4fr)]`}
    >
      <ul className="min-h-0 overflow-auto border-r border-zinc-200 text-sm dark:border-zinc-800">
        {list.map((c) => (
          <li key={c.seq}>
            <button
              type="button"
              className={`w-full px-3 py-2 text-left ${c.seq === current ? 'bg-fuchsia-50 dark:bg-fuchsia-950/40' : ''}`}
              onClick={() => setSeq(c.seq)}
            >
              ◆ {c.seq + 1} · {c.trigger}
              <div className="text-xs tabular-nums text-zinc-500">
                {tokens(c.preTokens)} → {tokens(c.postTokens)}
              </div>
            </button>
          </li>
        ))}
      </ul>
      <div className="min-h-0 overflow-auto p-4">
        {current !== null ? (
          <CompactionDetail key={current} sessionId={sessionId} seq={current} visible={active} />
        ) : null}
      </div>
    </div>
  );
}

/** Archive-only banners: pruned content (design.md §5.6). */
function PrunedBanner({ node }: { node: SessionNode }) {
  if (node.session.status !== 'pruned') return null;
  return (
    <div
      role="status"
      className="border-b border-zinc-200 bg-zinc-50 px-4 py-1.5 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
    >
      已按保留策略清理：结构与统计保留，正文、工具输出与原始行已删除（源文件从未被修改）
    </div>
  );
}

export function SessionView({ sessionId, jump }: { sessionId: string; jump?: JumpTarget }) {
  const tree = useSessionTree(sessionId);
  const reset = useUi((s) => s.reset);
  const tab = useUi((s) => s.sessionTab);
  const setTab = useUi((s) => s.setSessionTab);
  const curve = useCurve(sessionId);
  const curveTurn = (stepSeq: number) => curve.data?.points[stepSeq]?.turnSeq ?? 0;
  useEffect(() => reset(), [sessionId, reset]);
  // Jump targets (search results) apply after the reset above.
  const jt = jump?.turn;
  const js = jump?.step;
  const jc = jump?.call;
  const jk = jump?.compaction;
  useEffect(() => {
    if (jt === undefined) return;
    if (jc) jumpToTool(sessionId, jt, jc);
    // `?compaction=` comes from a search hit in the compaction prompt: that is on 摘要.
    else if (jk !== undefined) jumpToCompaction(sessionId, jt, jk, 'summary');
    else if (js !== undefined) jumpToStep(sessionId, jt, js);
    else jumpToTurn(sessionId, jt);
  }, [sessionId, jt, js, jc, jk]);
  if (tree.error)
    return <p className="p-4 text-sm text-rose-600">{(tree.error as Error).message}</p>;
  if (!tree.data) return <p className="p-4 text-sm text-zinc-400">loading…</p>;
  const node = tree.data.find((n) => n.session.id === sessionId) ?? tree.data[0];
  if (!node) return <p className="p-4 text-sm text-zinc-500">Session not found.</p>;
  return (
    <div className="flex h-full flex-col">
      <Header node={node} tree={tree.data} />
      <div className="flex gap-1 border-b border-zinc-200 px-4 text-sm dark:border-zinc-800">
        {(['ledger', 'compactions'] as SessionTab[]).map((t) => (
          <button
            key={t}
            type="button"
            className={`px-2 py-1 ${tab === t ? 'border-b-2 border-sky-500 font-medium' : 'text-zinc-500'}`}
            onClick={() => setTab(t)}
          >
            {t === 'ledger' ? 'Ledger' : `Compactions (${node.session.stats.compactionCount})`}
          </button>
        ))}
      </div>
      <ContextCurve
        sessionId={node.session.id}
        contextWindow={node.session.stats.contextWindow ?? null}
        onCompaction={(c) => {
          // The ledger lists a compaction in the turn of the step after it (else the one before).
          const turnSeq = curveTurn(c.beforeStepSeq ?? c.afterStepSeq ?? 0);
          jumpToCompaction(node.session.id, turnSeq, c.seq);
        }}
      />
      <ContextModelBanner node={node} />
      <PrunedBanner node={node} />
      {tab === 'ledger' ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="min-h-0 border-r border-zinc-200 dark:border-zinc-800">
            <Ledger
              key={node.session.id}
              rootId={node.session.id}
              live={node.session.status === 'live'}
            />
          </div>
          <div className="min-h-0">
            <Inspector />
          </div>
        </div>
      ) : null}
      <CompactionsTab
        key={node.session.id}
        sessionId={node.session.id}
        active={tab === 'compactions'}
      />
    </div>
  );
}
