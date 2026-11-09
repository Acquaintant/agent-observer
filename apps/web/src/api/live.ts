/**
 * Live updates (design.md §5.5, §7): one EventSource on `/api/stream`. `change` events
 * invalidate exactly the queries of the sessions they name (the list at most once a second),
 * `resync` invalidates everything, `progress` replaces the cached ingest progress (and the
 * ingest mode and requested job it carries). While the
 * stream is down the queries fall back to polling (`pollInterval()`); the browser reconnects on
 * its own and resumes from the last event id.
 */
import type { IngestJobState, IngestMode, StreamChange, TurnDetail } from '@agent-observer/model';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';

/** Fallback refresh interval while the event stream is not connected. */
export const POLL_MS = 5_000;

let connected = false;
const listeners = new Set<() => void>();
function setConnected(v: boolean): void {
  if (connected === v) return;
  connected = v;
  for (const l of listeners) l();
}

/** `refetchInterval` for live data: off while SSE pushes changes, polling otherwise. */
export function pollInterval(): number | false {
  return connected ? false : POLL_MS;
}

export function useLiveConnected(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => connected,
  );
}

/** Refetches the raw-record queries that are showing an error. */
export function retryFailedRaw(client: QueryClient): void {
  client.invalidateQueries({
    predicate: (q) => q.queryKey[0] === 'raw' && q.state.status === 'error',
  });
}

/** Applies one `change` event to the query cache. */
export function applyChange(client: QueryClient, change: StreamChange): void {
  // A raw record that could not be shown (its source file had changed since the last import)
  // may be readable now that ingest wrote something: ask again.
  retryFailedRaw(client);
  for (const s of change.sessions) {
    const id = s.id;
    client.invalidateQueries({ queryKey: ['turns', id] });
    client.invalidateQueries({ queryKey: ['curve', id] });
    // Trees are keyed by the session the view opened (a root or a subagent): match by member.
    client.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === 'tree' &&
        (q.queryKey[1] === id ||
          (Array.isArray(q.state.data) &&
            (q.state.data as { session: { id: string } }[]).some((n) => n.session.id === id))),
    });
    const turns = new Set(s.turns ?? []);
    const prefix = `${id}#t`;
    client.invalidateQueries({
      predicate: (q) => {
        const key = q.queryKey[1];
        if (q.queryKey[0] !== 'turn' || typeof key !== 'string' || !key.startsWith(prefix))
          return false;
        const seq = Number(key.slice(prefix.length));
        // Named turns, and any still-open turn of the session (its steps may have grown).
        return turns.has(seq) || (q.state.data as TurnDetail | undefined)?.turn.status === 'open';
      },
    });
    if (s.kinds.includes('compaction'))
      client.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === 'compaction' &&
          typeof q.queryKey[1] === 'string' &&
          q.queryKey[1].startsWith(`${id}#`),
      });
  }
}

/** Connects the event stream for the app's lifetime. */
export function useEventStream(client: QueryClient): void {
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/stream');
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshList = () => {
      if (listTimer) return;
      listTimer = setTimeout(() => {
        listTimer = undefined;
        client.invalidateQueries({ queryKey: ['sessions'] });
      }, 1_000);
    };
    es.onopen = () => {
      const was = connected;
      setConnected(true);
      // Coming back from polling: one refresh catches what the stream did not replay.
      if (!was) client.invalidateQueries();
    };
    es.onerror = () => {
      if (es.readyState !== EventSource.OPEN && connected) {
        setConnected(false);
        // Re-arm the polling intervals of every live query.
        client.invalidateQueries();
      }
    };
    es.addEventListener('change', (e) => {
      try {
        applyChange(client, JSON.parse((e as MessageEvent<string>).data) as StreamChange);
        refreshList();
      } catch {
        // a malformed frame is ignored; the next resync or poll repairs the view
      }
    });
    es.addEventListener('resync', () => {
      client.invalidateQueries();
    });
    es.addEventListener('progress', (e) => {
      try {
        // The event also carries the ingest mode and the requested job (design.md §5.5).
        const progress = JSON.parse((e as MessageEvent<string>).data) as {
          phase?: string;
          mode?: IngestMode;
          job?: IngestJobState | null;
        } | null;
        client.setQueryData(['status', 'progress'], (old: object | undefined) => ({
          ok: true,
          ...old,
          ...(progress?.mode ? { ingestMode: progress.mode } : {}),
          ...(progress && 'job' in progress ? { job: progress.job } : {}),
          ingest: { ...(old as { ingest?: object } | undefined)?.ingest, progress },
        }));
        // An import pass finished: its sessions are in the list now.
        if (progress?.phase === 'idle') refreshList();
      } catch {
        // ignore
      }
    });
    return () => {
      es.close();
      if (listTimer) clearTimeout(listTimer);
      setConnected(false);
    };
  }, [client]);
}
