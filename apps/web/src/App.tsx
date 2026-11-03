import { SessionList } from './pages/SessionList';
import { SessionView } from './pages/SessionView';
import { useRoute } from './router';

export function App() {
  const route = useRoute();
  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-3 border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
        <a href="#/" className="font-semibold tracking-tight">
          agent-observer
        </a>
        <span className="text-xs text-zinc-500">local · read-only</span>
      </header>
      <main className="min-h-0 flex-1">
        {route.page === 'session' ? <SessionView sessionId={route.sessionId} /> : <SessionList />}
      </main>
    </div>
  );
}
