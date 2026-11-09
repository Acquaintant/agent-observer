/** Full-text search results (design.md §7): masked snippets grouped by session, jump to the step. */
import type { SearchHit, SessionSummary } from '@agent-observer/model';
import { useMemo } from 'react';
import { useSearch } from '../api/client';
import { AgentTag, Badge, StatusBadge } from '../components/common';
import { when } from '../components/format';
import { searchHref, sessionHref } from '../router';

function title(s: SessionSummary | undefined, id: string): string {
  return s?.title ?? s?.firstPrompt?.split('\n')[0] ?? id;
}

function hitHref(h: SearchHit): string {
  if (h.turnSeq === undefined) return sessionHref(h.sessionId);
  return sessionHref(h.sessionId, {
    turn: h.turnSeq,
    ...(h.kind === 'tool_call' && typeof h.ref === 'string' ? { call: h.ref } : {}),
    ...(h.kind === 'block' && h.stepSeq !== undefined ? { step: h.stepSeq } : {}),
    ...(h.kind === 'compaction_prompt' && typeof h.ref === 'number' ? { compaction: h.ref } : {}),
  });
}

export function SearchPage({ q, agent, kind }: { q: string; agent?: string; kind?: string }) {
  const r = useSearch({ q, ...(agent ? { agent } : {}), ...(kind ? { kind } : {}) });
  const pages = r.data?.pages ?? [];
  const hits = useMemo(() => pages.flatMap((p) => p.hits), [pages]);
  const sessions = useMemo(() => {
    const m = new Map<string, SessionSummary>();
    for (const p of pages) for (const s of p.sessions) m.set(s.id, s);
    return m;
  }, [pages]);
  const groups = useMemo(() => {
    const m = new Map<string, SearchHit[]>();
    for (const h of hits) m.set(h.sessionId, [...(m.get(h.sessionId) ?? []), h]);
    return [...m.entries()];
  }, [hits]);
  const go = (next: { agent?: string; kind?: string }) => {
    const f = { ...(agent ? { agent } : {}), ...(kind ? { kind } : {}), ...next };
    window.location.hash = searchHref(q, f);
  };
  return (
    <div className="h-full overflow-auto">
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-zinc-200 bg-white/90 px-3 py-2 text-sm backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
        <select
          aria-label="agent"
          className="rounded border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700"
          value={agent ?? ''}
          onChange={(e) => go({ agent: e.target.value })}
        >
          <option value="">all agents</option>
          <option value="claude-code">Claude Code</option>
          <option value="codex">Codex</option>
        </select>
        <select
          aria-label="kind"
          className="rounded border border-zinc-300 bg-transparent px-2 py-1 dark:border-zinc-700"
          value={kind ?? ''}
          onChange={(e) => go({ kind: e.target.value })}
        >
          <option value="">everything</option>
          <option value="block">text only</option>
          <option value="tool_call">tool calls only</option>
          <option value="compaction_prompt">压缩提示词</option>
        </select>
        <span className="text-xs text-zinc-500">
          {!q.trim()
            ? 'type a query in the search box'
            : r.isLoading
              ? 'searching…'
              : `${hits.length}${r.hasNextPage ? '+' : ''} hits in ${groups.length} sessions`}
          {r.error ? ` · ${(r.error as Error).message}` : ''}
        </span>
      </div>
      {groups.map(([sid, list]) => {
        const s = sessions.get(sid);
        return (
          <section key={sid} className="border-b border-zinc-100 dark:border-zinc-900">
            <a
              href={sessionHref(sid)}
              className="flex items-center gap-2 bg-zinc-50 px-3 py-1.5 text-sm dark:bg-zinc-900"
            >
              {s ? <AgentTag agent={s.agent} /> : null}
              {s ? <StatusBadge status={s.status} /> : null}
              <span className="truncate font-medium">{title(s, sid)}</span>
              <span className="ml-auto font-mono text-xs text-zinc-500">{s?.cwd}</span>
            </a>
            <ul>
              {list.map((h) => (
                <li key={h.cursor}>
                  <a
                    href={hitHref(h)}
                    className="flex gap-3 px-3 py-1.5 text-sm hover:bg-sky-50 dark:hover:bg-sky-950"
                  >
                    <span className="w-28 shrink-0 text-xs text-zinc-500">
                      {h.turnSeq !== undefined ? `turn ${h.turnSeq + 1}` : ''}
                      {h.stepSeq !== undefined ? ` · step ${h.stepSeq + 1}` : ''}
                    </span>
                    <Badge
                      className={
                        h.kind === 'tool_call'
                          ? 'bg-amber-100 dark:bg-amber-900/40'
                          : h.kind === 'compaction_prompt'
                            ? 'bg-violet-100 dark:bg-violet-900/40'
                            : 'bg-zinc-200 dark:bg-zinc-800'
                      }
                    >
                      {h.kind === 'tool_call'
                        ? 'tool'
                        : h.kind === 'compaction_prompt'
                          ? '压缩提示词'
                          : 'text'}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{h.snippet}</span>
                    <span className="shrink-0 text-xs text-zinc-400">{when(h.at)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {r.hasNextPage ? (
        <button
          type="button"
          className="m-3 rounded border border-zinc-300 px-3 py-1 text-sm dark:border-zinc-700"
          onClick={() => r.fetchNextPage()}
          disabled={r.isFetchingNextPage}
        >
          {r.isFetchingNextPage ? 'loading…' : 'More results'}
        </button>
      ) : null}
      {q.trim() && !r.isLoading && hits.length === 0 && !r.error ? (
        <p className="p-6 text-sm text-zinc-500">
          No matches. Search covers prompts, replies, reasoning summaries and tool calls; values of
          your account are never searchable.
        </p>
      ) : null}
    </div>
  );
}
