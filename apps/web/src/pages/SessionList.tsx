/** Session list (design.md §7): grouped by project (cwd), with agent, status and stats. */
import type { SessionSummary } from '@agent-observer/model';
import { useMemo, useState } from 'react';
import { useIngestProgress, useSessions } from '../api/client';
import { AgentTag, StatusBadge } from '../components/common';
import { shortModel, tokens, totalTokens, when } from '../components/format';
import { sessionHref } from '../router';

function title(s: SessionSummary): string {
  return s.title ?? s.firstPrompt?.split('\n')[0] ?? s.id;
}

function Row({ s }: { s: SessionSummary }) {
  return (
    <a
      href={sessionHref(s.id)}
      className="grid grid-cols-[1fr_auto] gap-x-4 border-b border-zinc-100 px-3 py-2 hover:bg-zinc-50 dark:border-zinc-900 dark:hover:bg-zinc-900"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <AgentTag agent={s.agent} />
          <StatusBadge status={s.status} />
          <span className="truncate text-sm font-medium">{title(s)}</span>
        </div>
        <div className="mt-0.5 flex gap-3 text-xs text-zinc-500">
          <span>{when(s.lastEventAt)}</span>
          {s.model ? <span>{shortModel(s.model)}</span> : null}
          {s.gitBranch ? <span>⎇ {s.gitBranch}</span> : null}
        </div>
      </div>
      <div className="flex items-center gap-4 text-right text-xs tabular-nums text-zinc-600 dark:text-zinc-400">
        <span title="turns">{s.stats.turnCount} turns</span>
        <span title="total tokens (input + cache + output)">
          {tokens(totalTokens(s.stats.usage))} tok
        </span>
        <span title="peak context">peak {tokens(s.stats.peakContextTokens)}</span>
        {s.stats.compactionCount > 0 ? (
          <span title="compactions">◆ {s.stats.compactionCount}</span>
        ) : null}
        {s.stats.subagentCount > 0 ? (
          <span title="subagent spawn calls">⑂ {s.stats.subagentCount}</span>
        ) : null}
      </div>
    </a>
  );
}

export function SessionList() {
  const [status, setStatus] = useState('');
  const [agent, setAgent] = useState('');
  const [text, setText] = useState('');
  const q = useSessions({ ...(status ? { status } : {}), ...(agent ? { agent } : {}) });
  const manual = useIngestProgress().data?.ingestMode === 'manual';
  const sessions = useMemo(() => q.data?.pages.flatMap((p) => p.sessions) ?? [], [q.data]);
  const groups = useMemo(() => {
    const needle = text.trim().toLowerCase();
    const m = new Map<string, SessionSummary[]>();
    for (const s of sessions) {
      if (needle && !`${s.cwd ?? ''} ${title(s)}`.toLowerCase().includes(needle)) continue;
      const k = s.cwd ?? '(unknown project)';
      const list = m.get(k) ?? [];
      list.push(s);
      m.set(k, list);
    }
    return [...m.entries()];
  }, [sessions, text]);

  return (
    <div className="h-full overflow-auto">
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-zinc-200 bg-white/90 px-3 py-2 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
        {/* Client-side filter of the loaded list; full-text search is the box in the header. */}
        <input
          className="w-72 rounded border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700"
          placeholder="Filter by project or title…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select
          aria-label="agent"
          className="rounded border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700"
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
        >
          <option value="">all agents</option>
          <option value="claude-code">Claude Code</option>
          <option value="codex">Codex</option>
        </select>
        <select
          aria-label="status"
          className="rounded border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">all statuses</option>
          <option value="live">live</option>
          <option value="idle">idle</option>
          <option value="ended">ended</option>
          <option value="source_missing">source deleted</option>
          <option value="pruned">pruned</option>
        </select>
        <span className="text-xs text-zinc-500">
          {q.isLoading ? 'loading…' : `${sessions.length} sessions`}
          {q.error ? ` · ${(q.error as Error).message}` : ''}
        </span>
      </div>
      {groups.map(([cwd, list]) => (
        <section key={cwd}>
          <h2 className="bg-zinc-50 px-3 py-1 font-mono text-xs text-zinc-500 dark:bg-zinc-900">
            {cwd}
          </h2>
          {list.map((s) => (
            <Row key={s.id} s={s} />
          ))}
        </section>
      ))}
      {q.hasNextPage ? (
        <button
          type="button"
          className="m-3 rounded border border-zinc-300 px-3 py-1 text-sm dark:border-zinc-700"
          onClick={() => q.fetchNextPage()}
          disabled={q.isFetchingNextPage}
        >
          {q.isFetchingNextPage ? 'loading…' : 'Load more'}
        </button>
      ) : null}
      {!q.isLoading && sessions.length === 0 ? (
        <p className="p-6 text-sm text-zinc-500">
          {manual
            ? '还没有会话。现在是手动模式，不会自动导入：点顶栏的“立即扫描”，或在另一个终端运行 agent-observer ingest --once。'
            : 'No sessions yet. The ingest worker imports ~/.claude/projects and ~/.codex/sessions in the background.'}
        </p>
      ) : null}
    </div>
  );
}
