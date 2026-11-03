/** Tiny hash router: `#/` (session list) and `#/session/<id>`. */
import { useSyncExternalStore } from 'react';

export type Route = { page: 'list' } | { page: 'session'; sessionId: string };

function parse(hash: string): Route {
  const m = /^#\/session\/(.+)$/.exec(hash);
  if (m?.[1]) return { page: 'session', sessionId: decodeURIComponent(m[1]) };
  return { page: 'list' };
}

function subscribe(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parse(hash);
}

export function sessionHref(id: string): string {
  return `#/session/${encodeURIComponent(id)}`;
}
