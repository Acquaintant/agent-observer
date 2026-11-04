import { useIngestProgress } from './api/client';
import { SessionList } from './pages/SessionList';
import { SessionView } from './pages/SessionView';
import { useRoute } from './router';

/** First import of a large history (e.g. ~1.4 GB of Codex rollouts) runs in the worker. */
function IngestProgress() {
  const q = useIngestProgress();
  const p = q.data?.ingest?.progress;
  if (p?.phase !== 'scan' || p.filesTotal === 0) return null;
  return (
    <span className="text-xs text-zinc-500" role="status">
      importing {p.filesDone}/{p.filesTotal} files…
    </span>
  );
}

export function App() {
  const route = useRoute();
  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-3 border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
        <a href="#/" className="font-semibold tracking-tight">
          agent-observer
        </a>
        <span className="text-xs text-zinc-500">local · read-only</span>
        <IngestProgress />
      </header>
      <main className="min-h-0 flex-1">
        {route.page === 'session' ? (
          <SessionView key={route.sessionId} sessionId={route.sessionId} />
        ) : (
          <SessionList />
        )}
      </main>
    </div>
  );
}
