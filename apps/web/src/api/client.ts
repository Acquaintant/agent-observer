/** fetch wrappers + TanStack Query hooks for the server API (design.md §6). */

import type {
  ApiError,
  CleanupReminder,
  CompactionDetail,
  ContextCurve,
  ContextSnapshot,
  HeaderDiff,
  IngestJobResponse,
  IngestJobState,
  IngestMode,
  RawBodiesStatus,
  RawBodyResponse,
  RequestHeader,
  SearchResponse,
  SessionListResponse,
  SessionNode,
  Turn,
  TurnDetail,
} from '@agent-observer/model';
import { parseJsonExact } from '@agent-observer/model';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { pollInterval } from './live';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * `exact`: numbers JavaScript cannot hold keep their text (raw request bodies; where the
 * browser has no `JSON.rawJSON` they are rounded as usual).
 */
async function getJson<T>(path: string, exact = false): Promise<T> {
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
  return (exact ? parseJsonExact(await r.text()) : await r.json()) as T;
}

/**
 * The mutating routes (design.md §6): JSON plus the custom header. A page from another origin
 * cannot send either without a CORS preflight, which the server never grants.
 */
async function postJson<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-agent-observer': '1',
    },
    body: JSON.stringify(body),
  });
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
/** Live data refetches only while the event stream is down (design.md §5.5). */
const live = () => pollInterval();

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
    refetchInterval: live,
  });
}

export function useSessionTree(id: string) {
  return useQuery({
    queryKey: ['tree', id],
    queryFn: () => getJson<SessionNode[]>(`/api/sessions/${enc(id)}/tree`),
    refetchInterval: live,
  });
}

export function turnsQuery(id: string) {
  return {
    queryKey: ['turns', id],
    queryFn: () => getJson<Turn[]>(`/api/sessions/${enc(id)}/turns`),
    refetchInterval: live,
  };
}

export function useTurnsOf(ids: string[]) {
  return useQueries({ queries: ids.map((id) => turnsQuery(id)) });
}

export function turnDetailQuery(turnId: string, open: boolean) {
  return {
    queryKey: ['turn', turnId],
    queryFn: () => getJson<TurnDetail>(`/api/turns/${enc(turnId)}`),
    // Closed turns change only through a re-parse (pushed as a change event); open ones are
    // invalidated by events, or polled while the stream is down.
    staleTime: open ? 2_000 : Number.POSITIVE_INFINITY,
    refetchInterval: open ? live : (false as const),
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
    // 404 (source deleted) and 409 (source changed since the last import) do not get better by
    // asking again at once; a change event, a finished scan or the retry button asks again.
    retry: false,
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
    refetchInterval: live,
  });
}

export function useCompaction(id: string | undefined) {
  return useQuery({
    queryKey: ['compaction', id],
    enabled: id !== undefined,
    queryFn: () => getJson<CompactionDetail>(`/api/compactions/${enc(id ?? '')}`),
    refetchInterval: live,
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

/** The raw request / response of a step, when Claude Code's raw bodies captured it. */
export function useStepRawBody(sessionId: string, stepSeq: number, enabled = true) {
  return useQuery({
    queryKey: ['raw-body', sessionId, stepSeq],
    enabled,
    queryFn: () =>
      getJson<RawBodyResponse>(`/api/sessions/${enc(sessionId)}/steps/${stepSeq}/raw-body`, true),
  });
}

/** The whole request (put back together) or response as JSON; `base` is the raw-body URL. */
export function useRawBodyJson(base: string, which: string, enabled: boolean) {
  return useQuery({
    queryKey: ['raw-body-json', base, which],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => getJson<{ json: unknown }>(`${base}/${which}`, true),
  });
}

/**
 * `/api/raw-bodies/status`. The setup page polls it; the session pages only ask whether
 * anything was ever captured (`poll: false`: once a minute at most, no interval).
 */
export function useRawBodiesStatus(poll = true) {
  return useQuery({
    queryKey: ['raw-bodies-status'],
    queryFn: () => getJson<RawBodiesStatus>('/api/raw-bodies/status'),
    ...(poll ? { refetchInterval: 10_000 } : { staleTime: 60_000, retry: false }),
  });
}

/** `/api/status` (only the fields the UI reads). */
export interface StatusResponse {
  ok: boolean;
  adapterVersions?: Record<string, number>;
  /** `live` (watching) or `manual` (scan on request); design.md §5.4 step 8. */
  ingestMode?: IngestMode;
  /** The scan or import that is running, or the last one that finished. */
  job?: IngestJobState | null;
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
      if (ingest === null) return 30_000; // a server without ingest status
      // Progress is pushed over the event stream while it is connected.
      if (pollInterval() === false) return 30_000;
      if (q.state.data?.job?.state === 'running') return 1_000;
      // A manual-mode server has no progress until a scan is asked for.
      if (q.state.data?.ingestMode === 'manual') return 30_000;
      return ingest?.progress?.phase === 'idle' ? 30_000 : 2_000;
    },
  });
}

type StatusPatch = Pick<StatusResponse, 'ingestMode' | 'job'>;

function patchStatus(client: ReturnType<typeof useQueryClient>, patch: StatusPatch): void {
  client.setQueryData(['status', 'progress'], (old: StatusResponse | undefined) => ({
    ok: true,
    ...old,
    ...patch,
  }));
}

/** `POST /api/ingest/scan`: one full scan now (design.md §5.4 step 8). */
export function useScanNow() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => postJson<IngestJobResponse>('/api/ingest/scan', {}),
    onSuccess: (r) => patchStatus(client, { job: r.job }),
  });
}

/** `POST /api/ingest/mode`: live ↔ manual, for this run of the server only. */
export function useSetIngestMode() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mode: IngestMode) => postJson<{ mode: IngestMode }>('/api/ingest/mode', { mode }),
    onSuccess: (r) => patchStatus(client, { ingestMode: r.mode }),
  });
}

export interface SearchQuery {
  q: string;
  agent?: string;
  kind?: string;
  session?: string;
}

/** `GET /api/search`, paged by cursor (design.md §6). */
export function useSearch(query: SearchQuery) {
  return useInfiniteQuery({
    queryKey: ['search', query],
    enabled: query.q.trim().length > 0,
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ q: query.q, limit: '50' });
      if (query.agent) p.set('agent', query.agent);
      if (query.kind) p.set('kind', query.kind);
      if (query.session) p.set('session', query.session);
      if (pageParam) p.set('cursor', pageParam);
      return getJson<SearchResponse>(`/api/search?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 30_000,
  });
}

/** Claude cleanup reminder (design.md §5.6); absent when the server has none. */
export function useCleanup() {
  return useQuery({
    queryKey: ['cleanup'],
    queryFn: () => getJson<CleanupReminder>('/api/cleanup'),
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    retry: false,
  });
}
