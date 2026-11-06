/**
 * Opt-in browser smoke test (architecture.md §8): `pnpm build && pnpm smoke:browser`.
 * Not part of `pnpm test`: it needs a local Chrome / Chromium and the built CLI + web bundle.
 *
 * Starts `agent-observer serve` on a temp home whose projects / sessions roots hold copies of
 * `fixtures/`, on a free port (never 3090), then drives headless Chrome over the DevTools
 * protocol (no Playwright download; Node's built-in WebSocket): open the session list, a
 * session, its compaction detail, and run a search. Chrome: `$CHROME`, else the usual paths.
 *
 * Exit code 0 = all checks passed; the server, Chrome and the temp dir are always cleaned up.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const cli = join(repo, 'apps/cli/dist/main.mjs');
const TIMEOUT_MS = 20_000;

function chromePath(): string {
  const candidates = [
    process.env.CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const p = candidates.find((c) => c && existsSync(c));
  if (!p) throw new Error('no Chrome found: set CHROME=/path/to/chrome');
  return p;
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (typeof a === 'object' && a ? ok(a.port) : fail(new Error('no port'))));
    });
  });
}

function waitForLine(p: ChildProcess, re: RegExp, what: string): Promise<RegExpMatchArray> {
  return new Promise((ok, fail) => {
    let buf = '';
    const t = setTimeout(() => fail(new Error(`${what}: timed out; output:\n${buf}`)), TIMEOUT_MS);
    const on = (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(re);
      if (m) {
        clearTimeout(t);
        ok(m);
      }
    };
    p.stdout?.on('data', on);
    p.stderr?.on('data', on);
    p.once('exit', (code) => fail(new Error(`${what} exited (${code}); output:\n${buf}`)));
  });
}

/** Minimal CDP client over one page target. */
class Page {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (m.id === undefined) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p?.fail(new Error(m.error.message));
      else p?.ok(m.result);
    });
  }
  static async open(debugPort: number): Promise<Page> {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
    const t = (await r.json()) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((ok, fail) => {
      ws.addEventListener('open', ok, { once: true });
      ws.addEventListener('error', fail, { once: true });
    });
    return new Page(ws);
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, fail) => this.#pending.set(id, { ok, fail }));
  }
  async eval<T>(expr: string): Promise<T> {
    const r = (await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })) as { result: { value: T }; exceptionDetails?: { text: string } };
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.text}`);
    return r.result.value;
  }
  /** Polls `expr` (a JS expression) until it is truthy. */
  async waitFor<T>(expr: string, what: string): Promise<T> {
    const end = Date.now() + TIMEOUT_MS;
    for (;;) {
      const v = await this.eval<T>(expr).catch(() => undefined);
      if (v) return v;
      if (Date.now() > end) {
        const body = await this.eval<string>('document.body.innerText.slice(0, 2000)');
        throw new Error(`timed out waiting for ${what}; page:\n${body}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  close(): void {
    this.#ws.close();
  }
}

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(`check failed: ${what}`);
  process.stdout.write(`ok  ${what}\n`);
}

async function main(): Promise<void> {
  if (!existsSync(cli)) throw new Error(`${cli} missing: run pnpm build first`);
  const home = mkdtempSync(join(tmpdir(), 'ao-smoke-'));
  const procs: ChildProcess[] = [];
  try {
    // Fixtures laid out like a real home (copies; the repo is never written).
    const projects = join(home, '.claude', 'projects');
    for (const [fixture, project] of [
      ['compaction-full', 'project-1'],
      ['subagent', 'project-2'],
    ] as const)
      cpSync(join(repo, 'fixtures/claude-code', fixture, project), join(projects, project), {
        recursive: true,
      });
    const sessions = join(home, '.codex', 'sessions');
    cpSync(join(repo, 'fixtures/codex/subagent-compaction/sessions'), sessions, {
      recursive: true,
    });
    mkdirSync(join(home, '.agent-observer'), { recursive: true });
    const config = join(home, '.agent-observer', 'config.json');
    writeFileSync(
      config,
      JSON.stringify({
        storage: { path: join(home, '.agent-observer', 'observer.db') },
        sources: { 'claude-code': { roots: [projects] }, codex: { roots: [sessions] } },
        privacy: { claudeJsonPath: join(home, '.claude.json') },
      }),
    );
    const port = await freePort();
    if (port === 3090) throw new Error('refusing port 3090');
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const server = spawn(
      process.execPath,
      [cli, 'serve', '--port', String(port), '--config', config, '--no-open'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    procs.push(server);
    await waitForLine(server, /listening on/, 'server');
    const base = `http://127.0.0.1:${port}`;
    // Wait for the fixtures to be imported.
    const end = Date.now() + TIMEOUT_MS;
    let list: { sessions: { id: string; stats: { compactionCount: number } }[] } = {
      sessions: [],
    };
    while (Date.now() < end) {
      list = (await (await fetch(`${base}/api/sessions?limit=50`)).json()) as typeof list;
      if (list.sessions.length >= 3) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    check(
      list.sessions.length >= 3,
      `server imported the fixtures (${list.sessions.length} roots)`,
    );
    const withCompaction = list.sessions.find((s) => s.stats.compactionCount > 0);
    if (!withCompaction) throw new Error('no fixture session with a compaction');

    const chrome = spawn(
      chromePath(),
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${join(home, 'chrome')}`,
        '--remote-debugging-port=0',
        'about:blank',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    procs.push(chrome);
    const m = await waitForLine(chrome, /DevTools listening on ws:\/\/[^:]+:(\d+)\//, 'chrome');
    const page = await Page.open(Number(m[1]));
    try {
      await page.send('Page.enable');
      await page.send('Runtime.enable');

      // 1. session list
      await page.send('Page.navigate', { url: `${base}/#/` });
      const rows = await page.waitFor<number>(
        `document.querySelectorAll('a[href^="#/session/"]').length`,
        'session list rows',
      );
      check(rows >= 3, `session list shows ${rows} session links`);

      // 2. a session: curve + ledger
      const href = `#/session/${encodeURIComponent(withCompaction.id)}`;
      await page.send('Page.navigate', { url: `${base}/${href}` });
      await page.waitFor(
        `!!document.querySelector('[role="slider"][aria-label^="Context tokens"]')`,
        'context curve',
      );
      await page.waitFor(
        `!!document.querySelector('[role="tree"][aria-label="session ledger"] [style*="translateY"]')`,
        'ledger rows',
      );
      check(true, 'session view shows the context curve and ledger rows');

      // 3. its compaction detail
      await page.eval(
        `[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('Compactions ('))?.click()`,
      );
      const tabs = await page.waitFor<string[]>(
        `(() => { const t = [...document.querySelectorAll('[role="tab"]')].map((x) => x.textContent); return t.length === 4 ? t : null; })()`,
        'compaction tabs',
      );
      check(
        tabs.join('|') === '触发|被压掉的内容|摘要|前后对比',
        `compaction detail tabs: ${tabs.join(' / ')}`,
      );
      await page.eval(
        `[...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === '前后对比').click()`,
      );
      await page.waitFor(
        `document.querySelector('[role="tabpanel"]')?.textContent.includes('estimate')`,
        'compare tab',
      );
      check(true, 'compaction compare tab renders');

      // 4. search (a tool name every fixture has)
      const api = (await (await fetch(`${base}/api/search?q=Bash&limit=50`)).json()) as {
        hits: unknown[];
      };
      await page.send('Page.navigate', { url: `${base}/#/search?q=Bash` });
      const shown = await page.waitFor<number>(
        `document.querySelectorAll('section li a').length`,
        'search hits',
      );
      check(
        shown > 0 && shown === Math.min(api.hits.length, 50),
        `search page shows ${shown} hits (API: ${api.hits.length})`,
      );
      await page.eval(`document.querySelector('section li a').click()`);
      await page.waitFor(`location.hash.startsWith('#/session/')`, 'jump from a hit');
      check(true, 'a search hit opens its session');
    } finally {
      page.close();
    }
  } finally {
    for (const p of procs) p.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
}

main().then(
  () => process.stdout.write('browser smoke: all checks passed\n'),
  (e: unknown) => {
    process.stderr.write(`browser smoke failed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
