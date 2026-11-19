/**
 * Opt-in browser smoke test (architecture.md §8): `pnpm build && pnpm smoke:browser`.
 * Not part of `pnpm test`: it needs a local Chrome / Chromium and the built CLI + web bundle.
 *
 * Starts `agent-observer serve` on a temp home whose projects / sessions roots hold copies of
 * `fixtures/`, on a free port (never 3090), then drives headless Chrome over the DevTools
 * protocol (no Playwright download; Node's built-in WebSocket): open the session list, a
 * session, its compaction detail, run a search, click 立即扫描 once, and open the raw request of
 * a step and the raw-bodies setup page.
 *
 * Browser: `$CHROME` when set; else a separate bundle when one is installed (chrome-headless-shell
 * on PATH, Chrome for Testing in /Applications, or either in the puppeteer / playwright caches;
 * nothing is downloaded); else the regular Chrome / Chromium. Chrome runs with the real
 * environment (under the temp HOME, Chrome 157 never answers Page.navigate) and a temp
 * --user-data-dir, so no profile data is touched; but the regular Chrome still updates its
 * Crashpad files (`~/Library/Application Support/Google/Chrome/Crashpad/`) under the real HOME,
 * and the script says so when it falls back to it.
 *
 * Exit code 0 = all checks passed; the server, Chrome and the temp dir are always cleaned up.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import {
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const cli = join(repo, 'apps/cli/dist/main.mjs');
const TIMEOUT_MS = 20_000;
/** Every DevTools command must answer within this (a hung Page.navigate fails, not stalls). */
const CDP_TIMEOUT_MS = 15_000;

const executable = (p: string | undefined): p is string => {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** File names of a separate (non-everyday) browser bundle's executable. */
const SEPARATE_NAMES = new Set([
  'chrome-headless-shell',
  'headless_shell',
  'Google Chrome for Testing',
]);

/** Newest-first matches of `SEPARATE_NAMES` up to `depth` levels below `dir`. */
function findIn(dir: string, depth: number): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))) {
    const p = join(dir, e.name);
    if (e.isFile() && SEPARATE_NAMES.has(e.name)) out.push(p);
    else if (e.isDirectory() && depth > 0) out.push(...findIn(p, depth - 1));
  }
  return out;
}

interface Browser {
  path: string;
  /** chrome-headless-shell is headless already and takes no --headless flag. */
  shell: boolean;
  /** The user's everyday Chrome / Chromium (its Crashpad files under the real HOME get updated). */
  regular: boolean;
}

/** Browsers to try, in order: `$CHROME` alone, else separate bundles, then the regular one. */
function browsers(): Browser[] {
  const of = (path: string, regular: boolean): Browser => ({
    path,
    shell: /headless.shell$/.test(path),
    regular,
  });
  if (process.env.CHROME) {
    if (!executable(process.env.CHROME))
      throw new Error(`CHROME=${process.env.CHROME} is not a file`);
    return [of(process.env.CHROME, false)];
  }
  const home = homedir();
  const separate = [
    ...(process.env.PATH ?? '').split(delimiter).map((d) => join(d, 'chrome-headless-shell')),
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    ...findIn(join(home, '.cache', 'puppeteer'), 6),
    ...findIn(join(home, 'Library', 'Caches', 'ms-playwright'), 6),
    ...findIn(join(home, '.cache', 'ms-playwright'), 6),
  ].filter(executable);
  const regular = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(executable);
  const all = [
    ...[...new Set(separate)].map((p) => of(p, false)),
    ...regular.slice(0, 1).map((p) => of(p, true)),
  ];
  if (all.length === 0) throw new Error('no Chrome found: set CHROME=/path/to/chrome');
  return all;
}

/**
 * Starts `b` and checks that its DevTools endpoint answers (an old cached bundle can crash on
 * a newer OS); resolves the debugging port, or rejects after killing it.
 */
async function launch(b: Browser, userDataDir: string, procs: ChildProcess[]): Promise<number> {
  const chrome = spawn(
    b.path,
    [
      ...(b.shell ? [] : ['--headless=new']),
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  procs.push(chrome);
  try {
    const m = await waitForLine(chrome, /DevTools listening on ws:\/\/[^:]+:(\d+)\//, 'chrome');
    const port = Number(m[1]);
    const end = Date.now() + 3000;
    for (;;) {
      if (chrome.exitCode !== null || chrome.signalCode !== null)
        throw new Error(`exited (${chrome.exitCode ?? chrome.signalCode})`);
      const ok = await fetch(`http://127.0.0.1:${port}/json/version`).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) {
        // still alive a moment later (the crash comes from its first child process)
        await new Promise((r) => setTimeout(r, 500));
        if (chrome.exitCode === null && chrome.signalCode === null) return port;
        throw new Error(`exited (${chrome.exitCode ?? chrome.signalCode})`);
      }
      if (Date.now() > end) throw new Error('DevTools endpoint does not answer');
      await new Promise((r) => setTimeout(r, 100));
    }
  } catch (e) {
    chrome.kill('SIGKILL');
    throw e;
  }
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
    return new Promise((ok, fail) => {
      const t = setTimeout(() => {
        this.#pending.delete(id);
        fail(
          new Error(
            `CDP ${method} got no answer within ${CDP_TIMEOUT_MS / 1000} s (params: ${JSON.stringify(params)})`,
          ),
        );
      }, CDP_TIMEOUT_MS);
      this.#pending.set(id, {
        ok: (v) => {
          clearTimeout(t);
          ok(v);
        },
        fail: (e) => {
          clearTimeout(t);
          fail(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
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
    // A session with its raw API bodies (design.md §4.4): the transcript under the root, the
    // bodies where Claude Code would have written them.
    const RAW = 'fixtures/claude-code/raw-bodies';
    cpSync(join(repo, RAW, 'project-1'), join(projects, 'project-3'), { recursive: true });
    const rawBodies = join(home, '.agent-observer', 'raw-bodies');
    cpSync(join(repo, RAW, 'raw-bodies'), rawBodies, { recursive: true });
    mkdirSync(join(home, '.agent-observer'), { recursive: true });
    const config = join(home, '.agent-observer', 'config.json');
    writeFileSync(
      config,
      JSON.stringify({
        storage: { path: join(home, '.agent-observer', 'observer.db') },
        sources: {
          'claude-code': { roots: [projects], rawBodiesDir: rawBodies },
          codex: { roots: [sessions] },
        },
        privacy: { claudeJsonPath: join(home, '.claude.json') },
        // The fixture's bodies do not age out of the smoke test.
        retention: { rawBodies: { maxAgeDays: 36500 } },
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

    // Chrome gets the real environment: under the temp HOME, Chrome 157 on macOS never answers
    // Page.navigate. The profile still stays out of the user's: --user-data-dir is a temp dir.
    let debugPort: number | undefined;
    for (const [i, b] of browsers().entries()) {
      try {
        debugPort = await launch(b, join(home, `chrome-${i}`), procs);
      } catch (e) {
        process.stdout.write(
          `skip ${b.path}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}\n`,
        );
        continue;
      }
      process.stdout.write(`browser: ${b.path}\n`);
      if (b.regular)
        process.stdout.write(
          'note: using your regular Chrome; its Crashpad files under your real HOME get updated (set CHROME= or install chrome-headless-shell / Chrome for Testing to avoid that)\n',
        );
      break;
    }
    if (debugPort === undefined) throw new Error('no browser started: set CHROME=/path/to/chrome');
    const page = await Page.open(debugPort);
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

      // A step link in the compaction detail opens the ledger on that step, in view.
      await page.eval(
        `[...document.querySelectorAll('[role="tabpanel"] button')].find((b) => /· step \\d+ ↗$/.test(b.textContent)).click()`,
      );
      const inView = await page.waitFor<string>(
        `(() => {
          const tree = document.querySelector('[role="tree"][aria-label="session ledger"]');
          const row = tree?.querySelector('[role="treeitem"].bg-sky-50');
          if (!row) return '';
          const t = tree.getBoundingClientRect();
          const b = row.getBoundingClientRect();
          return b.top >= t.top && b.bottom <= t.bottom ? row.textContent : '';
        })()`,
        'the selected step in view in the ledger',
      );
      check(true, `step link from a compaction opens the ledger: ${inView.slice(0, 40)}`);
      await page.eval(
        `[...document.querySelectorAll('button')].find((b) => b.textContent.startsWith('Compactions ('))?.click()`,
      );
      await page.waitFor(
        `[...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === '前后对比' && t.offsetParent)?.getAttribute('aria-selected') === 'true'`,
        'the same detail tab after coming back',
      );
      check(true, 'back on Compactions the detail is where it was');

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

      // 5. scan now (design.md §5.4 step 8): the header button, then its result
      const scanButton = `[...document.querySelectorAll('header button')].find((b) => /立即扫描|扫描中/.test(b.textContent))`;
      await page.waitFor(`${scanButton}?.textContent === '立即扫描'`, 'the scan button');
      await page.eval(`${scanButton}.click()`);
      const result = await page.waitFor<string>(
        `(() => { const s = [...document.querySelectorAll('header [role="status"]')].find((x) => x.textContent.startsWith('已导入')); return s && !${scanButton}.disabled ? s.textContent : null; })()`,
        'the scan result',
      );
      check(/^已导入 0 · 未变 \d+ · 错误 0$/.test(result), `scan now: ${result}`);
      const st = (await (await fetch(`${base}/api/status`)).json()) as {
        ingestMode: string;
        job: { kind: string; state: string } | null;
      };
      check(
        st.ingestMode === 'live' && st.job?.kind === 'scan' && st.job.state === 'done',
        `status reports the mode (${st.ingestMode}) and the finished scan`,
      );

      // 6. raw API bodies: a step's request, then the setup page
      const rawSession = 'claude:81ef124f-c95f-4fde-8182-b1b52230c0ce';
      await page.send('Page.navigate', {
        url: `${base}/#/session/${encodeURIComponent(rawSession)}`,
      });
      const stepRow = `[...document.querySelectorAll('[role="tree"][aria-label="session ledger"] [role="treeitem"]')].find((r) => r.textContent.startsWith('Step 1'))`;
      await page.waitFor(`!!${stepRow}`, 'a step row of the raw-bodies session');
      await page.eval(`${stepRow}.click()`);
      const section = `[...document.querySelectorAll('section')].find((x) => x.querySelector('h3')?.textContent === '原始请求')`;
      const req = await page.waitFor<string>(
        `(() => { const s = ${section}; return s && s.textContent.includes('query_source') ? s.textContent : null; })()`,
        'the raw request of the step',
      );
      check(
        /KiB/.test(req) && /tools：12 项/.test(req),
        'step inspector shows the raw request (size, 12 tools)',
      );
      await page.eval(
        `[...${section}.querySelectorAll('button')].find((b) => b.textContent === '显示原始 JSON').click()`,
      );
      await page.waitFor(
        `${section}.querySelector('pre')?.textContent.includes('"messages"')`,
        'the raw request JSON',
      );
      check(true, 'the whole raw request opens as JSON');
      await page.send('Page.navigate', { url: `${base}/#/raw-bodies` });
      const state = await page.waitFor<string>(
        `document.querySelector('[data-testid="raw-bodies-state"]')?.textContent`,
        'the raw-bodies setup page',
      );
      check(/正在接收（已读 6 条索引）/.test(state), `setup page: ${state}`);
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
