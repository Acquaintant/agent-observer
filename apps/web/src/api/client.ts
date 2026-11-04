/** fetch wrappers + TanStack Query hooks for the server API (design.md §6). */
import type {
  ApiError,
  CompactionDetail,
  ContextCurve,
  ContextSnapshot,
  HeaderDiff,
  RequestHeader,
  SessionListResponse,
  SessionNode,
  Turn,
  TurnDetail,
} from '@agent-observer/model';
import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { accept: 'application/json' } });
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      msg = ((await r.json()) as ApiError).error.message;
    } catch {
      // keep the status text
    }
    throw new HttpError(r.status, msg);
  }
  return (await r.json()) as T;
}

const enc = encodeURIComponent;
/** Refresh interval while live updates over SSE are not implemented (M4). */
export const POLL_MS = 5_000;

export interface SessionQuery {
  agent?: string;
  status?: string;
  q?: string;
}

export function useSessions(filter: SessionQuery) {
  return useInfiniteQuery({
    queryKey: ['sessions', filter],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ limit: '100' });
      if (filter.agent) p.set('agent', filter.agent);
      if (filter.status) p.set('status', filter.status);
      if (filter.q) p.set('q', filter.q);
      if (pageParam) p.set('cursor', pageParam);
      return getJson<SessionListResponse>(`/api/sessions?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: POLL_MS,
  });
}

export function useSessionTree(id: string) {
  return useQuery({
    queryKey: ['tree', id],
    queryFn: () => getJson<SessionNode[]>(`/api/sessions/${enc(id)}/tree`),
    refetchInterval: POLL_MS,
  });
}

export function turnsQuery(id: string) {
  return {
    queryKey: ['turns', id],
    queryFn: () => getJson<Turn[]>(`/api/sessions/${enc(id)}/turns`),
    refetchInterval: POLL_MS,
  };
}

export function useTurnsOf(ids: string[]) {
  return useQueries({ queries: ids.map((id) => turnsQuery(id)) });
}

export function turnDetailQuery(turnId: string, live: boolean) {
  return {
    queryKey: ['turn', turnId],
    queryFn: () => getJson<TurnDetail>(`/api/turns/${enc(turnId)}`),
    // Closed turns never change; open ones are polled.
    staleTime: live ? 2_000 : Number.POSITIVE_INFINITY,
    refetchInterval: live ? POLL_MS : (false as const),
  };
}

export function useTurnDetails(items: { id: string; live: boolean }[]) {
  return useQueries({ queries: items.map((t) => turnDetailQuery(t.id, t.live)) });
}

export function useHeader(hash: string | undefined) {
  return useQuery({
    queryKey: ['header', hash],
    enabled: hash !== undefined,
    queryFn: () => getJson<RequestHeader>(`/api/headers/${hash}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useBlobText(hash: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['blob', hash],
    enabled: enabled && hash !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const r = await fetch(`/api/blobs/${hash}`);
      if (!r.ok) throw new HttpError(r.status, `blob ${r.status}`);
      const type = r.headers.get('content-type') ?? '';
      if (!type.startsWith('text/'))
        return { binary: true as const, size: (await r.arrayBuffer()).byteLength };
      return { binary: false as const, text: await r.text() };
    },
  });
}

export interface RawRefLike {
  fileId: number;
  offset: number;
  len: number;
  line: number;
}

export function useRaw(ref: RawRefLike | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['raw', ref?.fileId, ref?.offset, ref?.len],
    enabled: enabled && ref !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () =>
      getJson<{ json: unknown; unparsable?: boolean }>(
        `/api/raw?file=${ref?.fileId}&offset=${ref?.offset}&len=${ref?.len}&line=${ref?.line}`,
      ),
  });
}

export function useCurve(id: string) {
  return useQuery({
    queryKey: ['curve', id],
    queryFn: () => getJson<ContextCurve>(`/api/sessions/${enc(id)}/curve`),
    refetchInterval: POLL_MS,
  });
}

export function useCompaction(id: string | undefined) {
  return useQuery({
    queryKey: ['compaction', id],
    enabled: id !== undefined,
    queryFn: () => getJson<CompactionDetail>(`/api/compactions/${enc(id ?? '')}`),
    refetchInterval: POLL_MS,
  });
}

export function useContextAt(sessionId: string, stepSeq: number | undefined) {
  return useQuery({
    queryKey: ['context', sessionId, stepSeq],
    enabled: stepSeq !== undefined,
    queryFn: () =>
      getJson<ContextSnapshot>(`/api/sessions/${enc(sessionId)}/context?step=${stepSeq}`),
    staleTime: 30_000,
  });
}

export function useHeaderDiff(a: string | undefined, b: string | undefined) {
  return useQuery({
    queryKey: ['header-diff', a, b],
    enabled: a !== undefined && b !== undefined,
    queryFn: () => getJson<HeaderDiff>(`/api/headers/diff?a=${a}&b=${b}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** `/api/status` (only the fields the UI reads). */
export interface StatusResponse {
  ok: boolean;
  adapterVersions?: Record<string, number>;
  ingest?: {
    running?: boolean;
    progress?: { phase: 'scan' | 'idle'; filesDone: number; filesTotal: number } | null;
  } | null;
}

export function useStatus() {
  return useQuery({
    queryKey: ['status'],
    queryFn: () => getJson<StatusResponse>('/api/status'),
    staleTime: 60_000,
  });
}

/**
 * Ingest progress: polled every 2 s until the worker reports its first idle state (at startup
 * the progress is still null for a moment) and while a scan runs; every 30 s afterwards.
 */
export function useIngestProgress() {
  return useQuery({
    queryKey: ['status', 'progress'],
    queryFn: () => getJson<StatusResponse>('/api/status'),
    refetchInterval: (q) => {
      const ingest = q.state.data?.ingest;
      if (ingest === null) return 30_000; // no ingest in this server (--no-ingest)
      return ingest?.progress?.phase === 'idle' ? 30_000 : 2_000;
    },
  });
}
