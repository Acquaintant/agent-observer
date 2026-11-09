import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useState } from 'react';
import { useCleanup, useIngestProgress } from './api/client';
import { useEventStream } from './api/live';
import { IngestControls, IngestNotice } from './components/IngestControls';
import { RawBodiesPage } from './components/RawBody';
import { SearchPage } from './pages/SearchPage';
import { SessionList } from './pages/SessionList';
import { SessionView } from './pages/SessionView';
import { searchHref, sessionHref, useRoute } from './router';

/** First import of a large history (e.g. ~1.4 GB of Codex rollouts) runs in the worker. */
function IngestProgress() {
  const q = useIngestProgress();
  const p = q.data?.ingest?.progress;
  // A requested scan shows its progress on the button (IngestControls).
  if (q.data?.job?.state === 'running') return null;
  if (p?.phase !== 'scan' || p.filesTotal === 0) return null;
  return (
    <span className="text-xs text-zinc-500" role="status">
      importing {p.filesDone}/{p.filesTotal} files…
    </span>
  );
}

/** Claude Code deletes old transcripts (cleanupPeriodDays); the archive keeps them (§5.6). */
function CleanupBanner() {
  const q = useCleanup();
  const r = q.data;
  const [open, setOpen] = useState(false);
  if (!r || (r.expiring.length === 0 && r.sourceMissing === 0)) return null;
  const soon = r.expiring.filter((e) => e.deletesAt > Date.now());
  const due = r.expiring.length - soon.length;
  return (
    <div className="border-b border-amber-200 bg-amber-50 px-4 py-1 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      <button type="button" className="text-left" onClick={() => setOpen(!open)}>
        Claude Code 清理提醒（cleanupPeriodDays = {r.cleanupPeriodDays}
        {r.source === 'default' ? '，默认值' : ''}）：
        {soon.length > 0 ? ` ${soon.length} 个会话的源文件将在 ${r.warnDays} 天内被删除；` : ''}
        {due > 0 ? ` ${due} 个已过期，Claude Code 下次启动时删除；` : ''}
        {r.sourceMissing > 0 ? ` ${r.sourceMissing} 个已删除；` : ''}
        归档中的内容会保留。{r.expiring.length > 0 ? (open ? '▾' : '▸') : ''}
      </button>
      {open ? (
        <ul className="mt-1 max-h-32 overflow-auto">
          {r.expiring.map((e) => (
            <li key={e.sessionId}>
              <a
                className="font-mono text-sky-700 dark:text-sky-400"
                href={sessionHref(e.sessionId)}
              >
                {e.sessionId}
              </a>{' '}
              · {new Date(e.deletesAt).toLocaleDateString()}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Retention would free space but automatic pruning is off (design.md §5.6). */
function RetentionNotice() {
  const r = useCleanup().data?.retention;
  if (!r || r.autoPrune || r.sessions === 0) return null;
  return (
    <div className="border-b border-zinc-200 bg-zinc-50 px-4 py-1 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
      清理可释放 {(r.bytes / 1024 / 1024).toFixed(1)} MiB（{r.sessions} 个会话）— 在配置中开启
      retention.auto 或运行 agent-observer prune
    </div>
  );
}

function SearchBox({ initial }: { initial: string }) {
  const [text, setText] = useState(initial);
  useEffect(() => setText(initial), [initial]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) window.location.hash = searchHref(text.trim());
  };
  return (
    <form onSubmit={submit} className="ml-auto">
      <input
        type="search"
        aria-label="search all sessions"
        className="w-80 rounded border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700"
        placeholder="Search prompts, replies, tool calls…"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </form>
  );
}

export function App() {
  const route = useRoute();
  useEventStream(useQueryClient());
  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-3 border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
        <a href="#/" className="font-semibold tracking-tight">
          agent-observer
        </a>
        <span className="text-xs text-zinc-500">local</span>
        <IngestControls />
        <IngestProgress />
        <a href="#/raw-bodies" className="text-xs text-sky-700 dark:text-sky-400">
          原始请求
        </a>
        <SearchBox initial={route.page === 'search' ? route.q : ''} />
      </header>
      <IngestNotice />
      <CleanupBanner />
      <RetentionNotice />
      <main className="min-h-0 flex-1">
        {route.page === 'session' ? (
          <SessionView
            key={route.sessionId}
            sessionId={route.sessionId}
            {...(route.jump ? { jump: route.jump } : {})}
          />
        ) : route.page === 'raw-bodies' ? (
          <RawBodiesPage />
        ) : route.page === 'search' ? (
          <SearchPage
            q={route.q}
            {...(route.agent ? { agent: route.agent } : {})}
            {...(route.kind ? { kind: route.kind } : {})}
          />
        ) : (
          <SessionList />
        )}
      </main>
    </div>
  );
}
