/**
 * Serves the web build (production): files under `dir`, falling back to index.html (SPA) for
 * app routes; misses under `assets/` are 404.
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Context } from 'hono';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

async function file(path: string): Promise<Uint8Array | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
    return new Uint8Array(await readFile(path));
  } catch {
    return null;
  }
}

export function staticHandler(dir: string) {
  const root = resolve(dir);
  return async (c: Context): Promise<Response> => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.text('bad request', 400);
    }
    const rel = normalize(path).replace(/^([/\\])+/, '');
    const target = resolve(join(root, rel));
    const inside = target === root || target.startsWith(root + sep);
    let body = inside && rel !== '' ? await file(target) : null;
    let type = TYPES[extname(target)] ?? 'application/octet-stream';
    // Missing build assets are real 404s; only app routes fall back to index.html (SPA).
    if (!body && (rel.startsWith('assets/') || rel.startsWith(`assets${sep}`))) {
      return c.text('not found', 404);
    }
    if (!body) {
      body = await file(join(root, 'index.html'));
      type = TYPES['.html'] as string;
    }
    if (!body) return c.text('web UI not built (run pnpm build)', 404);
    const cache = rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return new Response(body, { headers: { 'content-type': type, 'cache-control': cache } });
  };
}
