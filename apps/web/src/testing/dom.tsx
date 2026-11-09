/**
 * Component-test harness (happy-dom; architecture.md §8): renders into a detached root with a
 * fresh QueryClient and answers the client's `fetch` calls from a path → JSON map. Never shipped:
 * only `*.dom.test.tsx` files import it.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface Rendered {
  container: HTMLElement;
  requests: string[];
  /** Every non-GET request, as sent. */
  posts: { path: string; method: string; headers: Record<string, string>; body: string }[];
  /** The page's QueryClient (tests push what an SSE event would). */
  client: QueryClient;
  unmount(): void;
}

/**
 * `routes`: request path (with query) → response body; a function may compute it, or return a
 * `Response` (an error status).
 */
export async function render(
  ui: ReactNode,
  routes: Record<string, unknown | ((url: URL) => unknown)>,
): Promise<Rendered> {
  const requests: string[] = [];
  const posts: Rendered['posts'] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const key = url.pathname + url.search;
    requests.push(key);
    const method = init?.method ?? 'GET';
    if (method !== 'GET')
      posts.push({
        path: key,
        method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === 'string' ? init.body : '',
      });
    const hit = key in routes ? routes[key] : routes[url.pathname];
    if (hit === undefined) return new Response('{"error":"not found"}', { status: 404 });
    const body = typeof hit === 'function' ? (hit as (u: URL) => unknown)(url) : hit;
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | undefined;
  await act(async () => {
    root = createRoot(container);
    root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  });
  await settle();
  return {
    container,
    requests,
    posts,
    client,
    unmount() {
      act(() => root?.unmount());
      container.remove();
      client.clear();
    },
  };
}

/** Lets pending queries resolve and React commit. */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

export async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error('nothing to click');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await settle();
}

export function byText(root: ParentNode, selector: string, text: string | RegExp): Element[] {
  return [...root.querySelectorAll(selector)].filter((e) =>
    typeof text === 'string'
      ? (e.textContent ?? '').includes(text)
      : text.test(e.textContent ?? ''),
  );
}
