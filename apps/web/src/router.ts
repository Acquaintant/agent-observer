/**
 * Tiny hash router: `#/` (session list), `#/search?q=…` (full-text search) and
 * `#/session/<id>` with an optional jump target `?turn=<seq>&step=<seq>&call=<native id>`.
 */
import { useSyncExternalStore } from 'react';

export interface JumpTarget {
  turn: number;
  step?: number;
  call?: string;
  /** A compaction listed in the turn (a search hit in its prompt). */
  compaction?: number;
}

export type Route =
  | { page: 'list' }
  | { page: 'search'; q: string; agent?: string; kind?: string }
  /** The raw-bodies setup page (design.md §7). */
  | { page: 'raw-bodies' }
  | { page: 'session'; sessionId: string; jump?: JumpTarget };

function num(v: string | null): number | undefined {
  return v !== null && /^\d{1,9}$/.test(v) ? Number(v) : undefined;
}

export function parseRoute(hash: string): Route {
  const [path = '', query = ''] = hash.split('?', 2);
  const params = new URLSearchParams(query);
  if (path === '#/search') {
    const agent = params.get('agent');
    const kind = params.get('kind');
    return {
      page: 'search',
      q: params.get('q') ?? '',
      ...(agent ? { agent } : {}),
      ...(kind ? { kind } : {}),
    };
  }
  if (path === '#/raw-bodies') return { page: 'raw-bodies' };
  const m = /^#\/session\/(.+)$/.exec(path);
  if (m?.[1]) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(m[1]);
    } catch {
      return { page: 'list' };
    }
    const turn = num(params.get('turn'));
    if (turn === undefined) return { page: 'session', sessionId };
    const step = num(params.get('step'));
    const call = params.get('call');
    const compaction = num(params.get('compaction'));
    return {
      page: 'session',
      sessionId,
      jump: {
        turn,
        ...(step !== undefined ? { step } : {}),
        ...(call ? { call } : {}),
        ...(compaction !== undefined ? { compaction } : {}),
      },
    };
  }
  return { page: 'list' };
}

function subscribe(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}

export function sessionHref(id: string, jump?: JumpTarget): string {
  const base = `#/session/${encodeURIComponent(id)}`;
  if (!jump) return base;
  const p = new URLSearchParams({ turn: String(jump.turn) });
  if (jump.step !== undefined) p.set('step', String(jump.step));
  if (jump.call) p.set('call', jump.call);
  if (jump.compaction !== undefined) p.set('compaction', String(jump.compaction));
  return `${base}?${p}`;
}

export function searchHref(
  q: string,
  filter: { agent?: string | undefined; kind?: string | undefined } = {},
): string {
  const p = new URLSearchParams({ q });
  if (filter.agent) p.set('agent', filter.agent);
  if (filter.kind) p.set('kind', filter.kind);
  return `#/search?${p}`;
}
