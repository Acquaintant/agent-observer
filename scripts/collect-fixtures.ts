/**
 * Collects sample sessions from this machine, redacts them and writes them to `fixtures/`
 * (design.md Q11, architecture.md §8).
 *
 *   node scripts/collect-fixtures.ts [options]
 *
 * Options:
 *   --claude-root <dir>        default ~/.claude/projects
 *   --codex-root <dir>         repeatable; default ~/.codex/sessions and ~/.codex/archived_sessions
 *   --out <dir>                default <repo>/fixtures
 *   --claude-compaction <uuid> pick this Claude session for the compaction fixture
 *   --claude-subagent <uuid>   pick this Claude session for the subagent fixture
 *   --claude-compaction-full <uuid>
 *                              pick this Claude session for the compaction-full fixture (the
 *                              whole transcript, so the pre-compaction context is complete)
 *   --only <agent/name,...>    write only these fixtures (e.g. claude-code/compaction-full);
 *                              the others are neither selected nor rewritten
 *   --claude-raw-bodies <uuid> the Claude session of the raw-bodies fixture (required for it)
 *   --raw-bodies-dir <dir>     the directory Claude Code wrote that session's raw API bodies to
 *                              (\`OTEL_LOG_RAW_API_BODIES=file:<dir>\`): its index lines and body
 *                              files for that session are redacted into the fixture
 *   --codex <uuid>             pick this Codex thread for the Codex fixture
 *   --max-bytes <n>            size budget per fixture (default 2000000)
 *   --max-full-bytes <n>       size budget of compaction-full (default 3000000)
 *   --dry-run                  select and verify, but write nothing
 *
 * Environment:
 *   FIXTURE_SALT               secret that makes placeholders reproducible. Keep it private:
 *                              store it outside the repository in a file with mode 600, never
 *                              commit it. Without the same salt, regenerating rewrites every file.
 *
 * Selection (unless overridden): sessions modified in the last 15 minutes are skipped (they
 * may be live); among the rest the most recent eligible session is used, trimmed to a window
 * that fits the budget. Every output line is redacted with `FixtureRedactor`, then verified:
 * its JSON shape must match the original and no sensitive needle (home path, user name, host
 * name, git e-mail, cwd values, account ids, e-mails, secret-shaped strings found in the input)
 * may survive. Any failure aborts before anything is written.
 *
 * compaction-full keeps every line of the transcript except `api-request-blob` records (request
 * message-chain blobs the adapter ignores) and shortens inline base64 media payloads to 64
 * characters before redaction, so a whole session with screenshots fits the budget. The smallest
 * eligible session (with a compact boundary and its summary) is chosen unless one is given.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { auditKept, findProse, scanSecrets } from './lib/audit.ts';
import {
  byteLength,
  get,
  parseLine,
  parseLineLossless,
  readLines,
  str,
  walkFiles,
} from './lib/jsonl.ts';
import {
  ALWAYS_REDACT_KEYS,
  compareShape,
  FixtureRedactor,
  findLeaks,
  findSecrets,
} from './lib/redact.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = homedir();
const LIVE_WINDOW_MS = 15 * 60 * 1000;

const USAGE = `usage: node scripts/collect-fixtures.ts [--claude-root <dir>] [--codex-root <dir>]...
       [--out <dir>] [--claude-compaction <uuid>] [--claude-subagent <uuid>] [--codex <uuid>]
       [--claude-compaction-full <uuid>] [--only <agent/name,...>]
       [--max-bytes <n>] [--max-full-bytes <n>] [--dry-run]
The placeholder salt is read from the FIXTURE_SALT environment variable only (there is no --salt).`;

function parseCli() {
  try {
    return parseArgs({
      options: {
        'claude-root': { type: 'string', default: join(HOME, '.claude', 'projects') },
        'codex-root': {
          type: 'string',
          multiple: true,
          default: [join(HOME, '.codex', 'sessions'), join(HOME, '.codex', 'archived_sessions')],
        },
        out: { type: 'string', default: join(REPO, 'fixtures') },
        'claude-compaction': { type: 'string' },
        'claude-subagent': { type: 'string' },
        'claude-compaction-full': { type: 'string' },
        'claude-raw-bodies': { type: 'string' },
        'raw-bodies-dir': { type: 'string' },
        codex: { type: 'string' },
        only: { type: 'string' },
        'max-bytes': { type: 'string', default: '2000000' },
        'max-full-bytes': { type: 'string', default: '3000000' },
        'dry-run': { type: 'boolean', default: false },
      },
    }).values;
  } catch (e) {
    process.stderr.write(`collect-fixtures: ${(e as Error).message}\n${USAGE}\n`);
    process.exit(2);
  }
}

const args = parseCli();
const MAX_BYTES = Number(args['max-bytes']);
const MAX_FULL_BYTES = Number(args['max-full-bytes']);
const ONLY = args.only
  ? new Set(
      args.only
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
  : null;
/** Salt for deterministic placeholders; never written anywhere. Random when not given. */
const SALT = process.env.FIXTURE_SALT;

type Rec = Record<string, unknown>;

interface Window {
  /** 0-based inclusive line ranges, in order. */
  ranges: [number, number][];
  note: string;
}

interface SourceFile {
  /** Path relative to the fixture directory. */
  outPath: string;
  lines: string[];
  window: Window;
  kind:
    | 'claude-main'
    | 'claude-subagent'
    | 'claude-meta'
    | 'codex'
    /** `raw-bodies/index.jsonl` and the body files next to it (design.md §4.4). */
    | 'claude-raw-index'
    | 'claude-raw-body';
  /** Applied to each parsed record before redaction (and before the shape / leak checks). */
  transform?: (rec: Rec) => Rec;
}

interface Fixture {
  name: string;
  agent: 'claude-code' | 'codex';
  title: string;
  files: SourceFile[];
  /** Native ids for the README / fixture.json (not sensitive: random UUIDs). */
  sessions: string[];
  /** Claude project directory name (sensitive; replaced by a canonical `project-N`). */
  projectDir?: string;
  /** Size budget of this fixture (default MAX_BYTES). */
  maxBytes?: number;
  /** Extra README notes. */
  notes?: string[];
}

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function isRecent(path: string): boolean {
  return Date.now() - statSync(path).mtimeMs < LIVE_WINDOW_MS;
}

/** A Claude session is possibly live when its transcript or any subagent file changed recently. */
function claudeIsRecent(s: ClaudeSession): boolean {
  return isRecent(s.path) || walkFiles(join(dirname(s.path), s.uuid)).some(isRecent);
}

function windowLines(lines: string[], w: Window): string[] {
  return w.ranges.flatMap(([a, b]) => lines.slice(a, b + 1));
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

interface ClaudeSession {
  uuid: string;
  path: string;
  projectDir: string;
  subagents: { id: string; path: string; metaPath?: string }[];
}

function discoverClaude(root: string): ClaudeSession[] {
  const out: ClaudeSession[] = [];
  for (const f of walkFiles(root)) {
    const rel = relative(root, f).split('/');
    const m = rel.length === 2 ? /^([0-9a-f-]{36})\.jsonl$/.exec(rel[1] as string) : null;
    if (!m) continue;
    const uuid = m[1] as string;
    const subDir = join(dirname(f), uuid, 'subagents');
    const subagents = walkFiles(subDir)
      .map((p) => /agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(basename(p)))
      .filter((x): x is RegExpExecArray => x !== null)
      .map((x) => {
        const id = x[1] as string;
        const metaPath = join(subDir, `agent-${id}.meta.json`);
        let hasMeta = false;
        try {
          hasMeta = statSync(metaPath).isFile();
        } catch {}
        return {
          id,
          path: join(subDir, x[0]),
          ...(hasMeta ? { metaPath } : {}),
        };
      });
    out.push({ uuid, path: f, projectDir: rel[0] as string, subagents });
  }
  return out.sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs);
}

const isTurnStart = (r: Rec | null): boolean =>
  r?.type === 'user' && typeof r.promptSource === 'string';
const isTurnEnd = (r: Rec | null): boolean => r?.type === 'system' && r.subtype === 'turn_duration';

function claudePrelude(recs: (Rec | null)[]): number {
  return Math.max(0, recs.findIndex(isTurnStart));
}

/** Last turn before the first compact boundary through the end of the following turn. */
function claudeCompactionWindow(recs: (Rec | null)[]): Window | null {
  const b = recs.findIndex((r) => r?.type === 'system' && r.subtype === 'compact_boundary');
  if (b < 0) return null;
  const hasSummary = recs.slice(b + 1, b + 5).some((r) => r?.isCompactSummary === true);
  if (!hasSummary) return null;
  let start = b;
  for (let i = b; i >= 0; i--) {
    if (isTurnStart(recs[i] ?? null)) {
      start = i;
      break;
    }
  }
  let end = recs.length - 1;
  const nextTurn = recs.findIndex((r, i) => i > b && isTurnStart(r));
  if (nextTurn >= 0) {
    const close = recs.findIndex((r, i) => i > nextTurn && isTurnEnd(r));
    end = close >= 0 ? close : recs.length - 1;
  }
  const pre = claudePrelude(recs);
  const ranges: [number, number][] =
    pre > 0 && pre < start
      ? [
          [0, pre - 1],
          [start, end],
        ]
      : [[0, end]];
  return {
    ranges,
    note: 'session prelude + the turn that hit the compaction through the end of the next turn',
  };
}

function selectClaudeCompaction(sessions: ClaudeSession[], want?: string): Fixture | null {
  for (const s of sessions) {
    if (want ? s.uuid !== want : claudeIsRecent(s)) continue;
    if (!readFileSync(s.path, 'utf8').includes('"compact_boundary"')) continue;
    const lines = readLines(s.path);
    const w = claudeCompactionWindow(lines.map(parseLine));
    if (!w) continue;
    if (byteLength(windowLines(lines, w)) > MAX_BYTES) {
      log(`claude compaction: ${s.uuid} window exceeds budget, skipping`);
      continue;
    }
    return {
      name: 'compaction',
      agent: 'claude-code',
      title: 'Claude Code session with an automatic compaction',
      sessions: [s.uuid],
      projectDir: s.projectDir,
      files: [{ outPath: '', lines, window: w, kind: 'claude-main' }],
    };
  }
  return null;
}

/** Inline base64 media shorter than this is kept as is. */
const MEDIA_KEEP_CHARS = 256;
/** Length a longer base64 payload is cut to (a multiple of 4, so it still decodes). */
const MEDIA_SHRUNK_CHARS = 64;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;

/**
 * Shortens inline base64 media (`source.data` of image / document blocks, `toolUseResult.file
 * .base64`) in place. Only the payload length changes; the record shape stays the same.
 */
function shrinkMedia(rec: Rec): Rec {
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(visit);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    const o = v as Rec;
    for (const [k, x] of Object.entries(o)) {
      if (
        (k === 'data' || k === 'base64') &&
        typeof x === 'string' &&
        x.length > MEDIA_KEEP_CHARS &&
        BASE64_RE.test(x.slice(0, 4096))
      ) {
        o[k] = x.slice(0, MEDIA_SHRUNK_CHARS);
      } else visit(x);
    }
  };
  visit(rec);
  return rec;
}

/** Every line except `api-request-blob` records, as contiguous ranges. */
function withoutRequestBlobs(recs: (Rec | null)[]): [number, number][] {
  const ranges: [number, number][] = [];
  recs.forEach((r, i) => {
    if (r?.type === 'api-request-blob') return;
    const last = ranges.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else ranges.push([i, i]);
  });
  return ranges;
}

/**
 * `metadata.user_id` of a request body is a JSON string holding the device id, the account
 * uuid and the session id. The first two are account identifiers that look like plain ids
 * (hex, UUID), which the redactor keeps: they are replaced here, shape kept; the keys and the
 * session id stay (it is the session's public id everywhere else in the fixture), and
 * `redactFixture` puts this value back after the generic redaction, which would scramble the
 * string as text.
 */
const HEX = '0123456789abcdef';

function redactUserId(redactor: FixtureRedactor, originals: Set<string>) {
  return (rec: Rec): Rec => {
    const meta = rec.metadata as Rec | undefined;
    const raw = meta && typeof meta.user_id === 'string' ? meta.user_id : null;
    if (raw === null) return rec;
    let next = redactor.scramble(raw, 'user-id');
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(o)) {
        if (k === 'session_id' || typeof v !== 'string') continue;
        originals.add(v);
        const placeholder = redactor.scramble(v, `user-id.${k}`);
        // A hex id or UUID stays one (the scramble draws from all letters and digits).
        o[k] = /^[0-9a-f-]+$/.test(v)
          ? [...placeholder]
              .map((ch) => (ch === '-' ? ch : HEX[(ch.codePointAt(0) as number) % 16]))
              .join('')
          : placeholder;
      }
      next = JSON.stringify(o);
    } catch {
      originals.add(raw);
    }
    return { ...rec, metadata: { ...meta, user_id: next } };
  };
}

/** Account values taken out of request bodies: checked against every output file. */
const RAW_BODY_ACCOUNT_VALUES = new Set<string>();

/**
 * A short session captured with `OTEL_LOG_RAW_API_BODIES=file:<dir>`: its whole transcript
 * (without `api-request-blob` records), and from the directory the index lines of that session
 * with the request / response files they name.
 */
function selectClaudeRawBodies(
  sessions: ClaudeSession[],
  redactor: () => FixtureRedactor,
  want?: string,
  dir?: string,
): Fixture | null {
  if (!want || !dir) {
    log('claude raw-bodies: needs --claude-raw-bodies <uuid> and --raw-bodies-dir <dir>');
    return null;
  }
  const s = sessions.find((x) => x.uuid === want);
  if (!s) return null;
  const lines = readLines(s.path);
  const recs = lines.map(parseLine);
  const index = readLines(join(dir, 'index.jsonl')).filter(
    (l) => str(parseLine(l)?.session_id) === want,
  );
  const files: SourceFile[] = [
    {
      outPath: '',
      lines,
      window: {
        ranges: withoutRequestBlobs(recs),
        note: 'the whole transcript except `api-request-blob` records',
      },
      kind: 'claude-main',
      transform: shrinkMedia,
    },
    {
      outPath: 'index.jsonl',
      lines: index,
      window: { ranges: [[0, index.length - 1]], note: 'every index line of the session' },
      kind: 'claude-raw-index',
    },
  ];
  const fixUserId = (rec: Rec) => redactUserId(redactor(), RAW_BODY_ACCOUNT_VALUES)(rec);
  for (const l of index) {
    const e = parseLine(l);
    for (const key of ['request_file', 'response_file'] as const) {
      const name = str(e?.[key]);
      if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(request|response)\.json$/.test(name)) continue;
      // One JSON document per file: a single "line".
      const doc = JSON.stringify(JSON.parse(readFileSync(join(dir, name), 'utf8')));
      files.push({
        outPath: name,
        lines: [doc],
        window: { ranges: [[0, 0]], note: 'the whole file' },
        kind: 'claude-raw-body',
        ...(key === 'request_file' ? { transform: fixUserId } : {}),
      });
    }
  }
  return {
    name: 'raw-bodies',
    agent: 'claude-code',
    title: 'Short Claude Code session with its raw API request / response bodies and a /compact',
    sessions: [s.uuid],
    projectDir: s.projectDir,
    notes: [
      'Captured with `OTEL_LOG_RAW_API_BODIES=file:<dir>` set on the command line only (`claude -p`, then `--resume` for a second turn, `/compact` and one more turn). `raw-bodies/` is that directory: `index.jsonl` and one `.request.json` / `.response.json` per API call.',
      'The joins hold after redaction: `message_uuid` = transcript record `uuid`, `message_id` = `message.id`, `request_id` = `requestId`; the `compact` call matches no transcript record and is paired with the compaction by time.',
      '`metadata.user_id` of the request bodies had its device id and account uuid replaced (same shape); the session id in it is kept.',
    ],
    files,
  };
}

/** The smallest whole Claude session with a compaction (boundary + summary) that fits. */
function selectClaudeCompactionFull(sessions: ClaudeSession[], want?: string): Fixture | null {
  const candidates: { s: ClaudeSession; lines: string[]; w: Window; bytes: number }[] = [];
  for (const s of sessions) {
    if (want ? s.uuid !== want : claudeIsRecent(s)) continue;
    if (!readFileSync(s.path, 'utf8').includes('"compact_boundary"')) continue;
    const lines = readLines(s.path);
    const recs = lines.map(parseLine);
    const b = recs.findIndex((r) => r?.type === 'system' && r.subtype === 'compact_boundary');
    if (b < 0 || !recs.slice(b + 1, b + 5).some((r) => r?.isCompactSummary === true)) continue;
    const w: Window = {
      ranges: withoutRequestBlobs(recs),
      note: 'the whole transcript except `api-request-blob` records; inline base64 media shortened',
    };
    const bytes = byteLength(
      windowLines(lines, w).map((l) => {
        const r = parseLineLossless(l);
        return r ? JSON.stringify(shrinkMedia(r)) : l;
      }),
    );
    if (bytes > MAX_FULL_BYTES) {
      log(`claude compaction-full: ${s.uuid} is ${bytes} bytes after trimming, skipping`);
      continue;
    }
    candidates.push({ s, lines, w, bytes });
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const c = candidates[0];
  if (!c) return null;
  return {
    name: 'compaction-full',
    agent: 'claude-code',
    title:
      'Whole Claude Code session with an automatic compaction (complete pre-compaction context)',
    sessions: [c.s.uuid],
    projectDir: c.s.projectDir,
    maxBytes: MAX_FULL_BYTES,
    notes: [
      '`api-request-blob` records were dropped (the adapter ignores them); every other record of the session is present, so the context before the compaction is complete.',
      `Inline base64 media longer than ${MEDIA_KEEP_CHARS} characters (\`source.data\`, \`toolUseResult.file.base64\`) was cut to ${MEDIA_SHRUNK_CHARS} characters before redaction, so image blocks are much smaller than in the original. Image token estimates come from the dimensions in the image header (PNG, GIF and WebP headers fit in the 64 characters that are kept; JPEG falls back to a flat estimate), so they are not affected.`,
    ],
    files: [
      { outPath: '', lines: c.lines, window: c.w, kind: 'claude-main', transform: shrinkMedia },
    ],
  };
}

function selectClaudeSubagent(sessions: ClaudeSession[], want?: string): Fixture | null {
  for (const s of sessions) {
    if (want ? s.uuid !== want : claudeIsRecent(s)) continue;
    const subs = s.subagents.filter((a) => a.metaPath);
    if (subs.length === 0) continue;
    const lines = readLines(s.path);
    for (const n of [subs.length, 1]) {
      const chosen = subs.slice(0, n);
      const needles = chosen.flatMap((a) => {
        const meta = parseLine(readFileSync(a.metaPath as string, 'utf8'));
        const toolUseId = str(meta?.toolUseId);
        return toolUseId ? [a.id, toolUseId] : [a.id];
      });
      let last = -1;
      lines.forEach((l, i) => {
        if (needles.some((x) => l.includes(x))) last = i;
      });
      if (last < 0) continue;
      const recs = lines.map(parseLine);
      const close = recs.findIndex((r, i) => i >= last && isTurnEnd(r));
      const end = close >= 0 ? close : lines.length - 1;
      const w: Window = {
        ranges: [[0, end]],
        note: 'session start through the end of the last turn that references the subagent(s)',
      };
      const files: SourceFile[] = [{ outPath: '', lines, window: w, kind: 'claude-main' }];
      for (const a of chosen) {
        const sl = readLines(a.path);
        files.push({
          outPath: `subagents/agent-${a.id}.jsonl`,
          lines: sl,
          window: { ranges: [[0, sl.length - 1]], note: 'complete subagent transcript' },
          kind: 'claude-subagent',
        });
        const ml = readLines(a.metaPath as string);
        files.push({
          outPath: `subagents/agent-${a.id}.meta.json`,
          lines: ml,
          window: { ranges: [[0, ml.length - 1]], note: 'subagent metadata' },
          kind: 'claude-meta',
        });
      }
      const total = files.reduce((t, f) => t + byteLength(windowLines(f.lines, f.window)), 0);
      if (total > MAX_BYTES) continue;
      return {
        name: 'subagent',
        agent: 'claude-code',
        title: 'Claude Code session that launches a subagent',
        sessions: [s.uuid, ...chosen.map((a) => `agent-${a.id}`)],
        projectDir: s.projectDir,
        files,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

interface CodexRollout {
  uuid: string;
  path: string;
  /** Path relative to its root (e.g. 2026/10/20/rollout-….jsonl.zst). */
  rel: string;
  stamp: string;
}

function discoverCodex(roots: string[]): Map<string, CodexRollout> {
  const byId = new Map<string, CodexRollout>();
  for (const root of roots) {
    for (const f of walkFiles(root)) {
      const m =
        /^rollout-(\S+?)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/.exec(
          basename(f),
        );
      if (!m) continue;
      const uuid = m[2] as string;
      const prev = byId.get(uuid);
      // Prefer the plain .jsonl when both exist (identical content, cheaper to read).
      if (prev && !prev.path.endsWith('.zst')) continue;
      byId.set(uuid, { uuid, path: f, rel: relative(root, f), stamp: m[1] as string });
    }
  }
  return byId;
}

const codexType = (r: Rec | null): string =>
  r
    ? `${String(r.type)}${get(r, 'payload', 'type') ? `:${String(get(r, 'payload', 'type'))}` : ''}`
    : '';

function codexTurnBounds(recs: (Rec | null)[], at: number): [number, number] {
  let start = at;
  for (let i = at; i >= 0; i--) {
    if (codexType(recs[i] ?? null) === 'event_msg:task_started') {
      start = i;
      break;
    }
  }
  let end = recs.length - 1;
  for (let i = at; i < recs.length; i++) {
    const t = codexType(recs[i] ?? null);
    if (t === 'event_msg:task_complete' || t === 'event_msg:turn_aborted') {
      end = i;
      break;
    }
  }
  return [start, end];
}

function outRel(r: CodexRollout): string {
  const name = basename(r.path).replace(/\.zst$/, '');
  const parts = r.rel.split('/');
  return parts.length >= 4
    ? `sessions/${parts.slice(-4, -1).join('/')}/${name}`
    : `sessions/${name}`;
}

function selectCodex(rollouts: Map<string, CodexRollout>, want?: string): Fixture | null {
  const candidates = [...rollouts.values()]
    .filter((r) => (want ? r.uuid === want : !isRecent(r.path)))
    .sort((a, b) => b.stamp.localeCompare(a.stamp));
  let fallback: Fixture | null = null;
  for (const r of candidates) {
    const lines = readLines(r.path);
    const size = byteLength(lines);
    if (size > MAX_BYTES) continue;
    const recs = lines.map(parseLine);
    if (!recs.some((x) => x?.type === 'compacted')) continue;
    const self: SourceFile = {
      outPath: outRel(r),
      lines,
      window: { ranges: [[0, lines.length - 1]], note: 'complete rollout' },
      kind: 'codex',
    };
    const meta = recs.find((x) => x?.type === 'session_meta');
    const parentId = str(get(meta, 'payload', 'parent_thread_id'));
    const parent = parentId ? rollouts.get(parentId) : undefined;
    const base: Fixture = {
      name: 'compaction',
      agent: 'codex',
      title: 'Codex rollout with a `compacted` record',
      sessions: [r.uuid],
      files: [self],
    };
    if (!parent) {
      fallback ??= base;
      if (want) return base;
      continue;
    }
    // Parent window: header + the turn that spawned this thread (extended back to a preceding
    // `compacted` record when that still fits the budget).
    const pl = readLines(parent.path);
    const pr = pl.map(parseLine);
    const mention = pl.findIndex((l) => l.includes(r.uuid));
    if (mention < 0) {
      fallback ??= base;
      continue;
    }
    const firstTurn = pr.findIndex((x) => codexType(x) === 'event_msg:task_started');
    const header: [number, number] = [0, Math.max(0, firstTurn - 1)];
    const [turnStart, end] = codexTurnBounds(pr, mention);
    const prevCompacted = pr.findLastIndex((x, i) => i < turnStart && x?.type === 'compacted');
    // Include the token_usage_record of the compaction call itself (linked by
    // compaction_response_id), which Codex writes just before the `compacted` record.
    const compactionId = str(get(pr[prevCompacted], 'payload', 'compaction_response_id'));
    const usageIdx =
      prevCompacted < 0 || !compactionId
        ? -1
        : pr.findLastIndex(
            (x, i) =>
              i < prevCompacted &&
              i >= prevCompacted - 50 &&
              x?.type === 'token_usage_record' &&
              get(x, 'payload', 'response_id') === compactionId,
          );
    const compactedStart = usageIdx >= 0 ? usageIdx : prevCompacted;
    const budget = MAX_BYTES - size;
    const sizeOf = (ranges: [number, number][]) =>
      byteLength(windowLines(pl, { ranges, note: '' }));
    const starts = compactedStart > header[1] ? [compactedStart, turnStart] : [turnStart];
    const headers: [number, number][] = [header, [0, 0]];
    let ranges: [number, number][] | undefined;
    let start = turnStart;
    for (const s of starts) {
      for (const h of headers) {
        if (!ranges && sizeOf([h, [s, end]]) <= budget) {
          ranges = [h, [s, end]];
          start = s;
        }
      }
    }
    if (!ranges) {
      fallback ??= base;
      continue;
    }
    return {
      name: 'subagent-compaction',
      agent: 'codex',
      title:
        'Codex sub-agent thread with a `compacted` record, plus the parent turn that spawned it',
      sessions: [r.uuid, parent.uuid],
      files: [
        self,
        {
          outPath: outRel(parent),
          lines: pl,
          window: {
            ranges,
            note:
              start === compactedStart
                ? 'parent header + from the preceding compaction (its token_usage_record and `compacted` record) through the end of the spawning turn'
                : 'parent header + the turn that spawned the sub-agent',
          },
          kind: 'codex',
        },
      ],
    };
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Redaction, verification, output
// ---------------------------------------------------------------------------

/**
 * Every git `user.name` that may appear in session output (used only in memory): the effective
 * one for this directory plus the global and system ones, since conditional includes
 * (`includeIf`) make sessions in other directories print a different name.
 */
function gitUserNames(): string[] {
  const names = new Set<string>();
  for (const scope of [[], ['--global'], ['--system']]) {
    try {
      const out = execFileSync('git', ['config', ...scope, '--get-all', 'user.name'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const n of out.split('\n').map((x) => x.trim())) if (n) names.add(n);
    } catch {}
  }
  return [...names];
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function sensitiveNeedles(fixtures: Fixture[]): Set<string> {
  const needles = new Set<string>([HOME, userInfo().username, hostname().split('.')[0] ?? '']);
  for (const name of gitUserNames()) if (name.length >= 3) needles.add(name);
  try {
    const email = execFileSync('git', ['config', '--get', 'user.email'], {
      encoding: 'utf8',
    }).trim();
    if (email) needles.add(email);
  } catch {}
  // GitHub login and numeric id, when the gh CLI is logged in. Used only in memory.
  try {
    const out = execFileSync('gh', ['api', 'user', '--jq', '.login + "\\n" + (.id|tostring)'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
    });
    for (const v of out.split('\n').map((x) => x.trim())) if (v) needles.add(v);
  } catch {}
  const visit = (v: unknown, key?: string): void => {
    if (typeof v === 'string') {
      if (key && ALWAYS_REDACT_KEYS.has(key) && v.length >= 6) needles.add(v);
      if (
        (key === 'cwd' || key === 'gitBranch' || key === 'remote' || key === 'repository_url') &&
        v.length >= 6
      ) {
        needles.add(v);
      }
      for (const m of v.matchAll(EMAIL_RE)) {
        if (!/@(?:anthropic\.com|openai\.com|example\.com)$/i.test(m[0])) needles.add(m[0]);
      }
      for (const s of findSecrets(v)) needles.add(s);
      return;
    }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) visit(x, Array.isArray(v) ? key : k);
    }
  };
  for (const fx of fixtures) {
    if (fx.projectDir) needles.add(fx.projectDir);
    for (const f of fx.files) for (const l of windowLines(f.lines, f.window)) visit(parseLine(l));
  }
  needles.delete('');
  return needles;
}

/** JSON paths (not values) of strings / keys that contain any of the leaked needles. */
function leakPaths(text: string, leaks: string[]): string[] {
  const lower = leaks.map((l) => l.toLowerCase());
  const hit = (s: string) => lower.some((l) => s.toLowerCase().includes(l));
  const out: string[] = [];
  const visit = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (hit(v)) out.push(path);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) visit(x, `${path}.${hit(k) ? '<key>' : k}`);
    }
  };
  text.split('\n').forEach((l, i) => {
    if (l) visit(parseLine(l), `line${i}`);
  });
  return out;
}

interface Output {
  fixture: Fixture;
  files: {
    outPath: string;
    text: string;
    lines: number;
    bytes: number;
    kind: SourceFile['kind'];
  }[];
  claudeProjectDir?: string;
}

function redactFixture(fx: Fixture, redactor: FixtureRedactor, problems: string[]): Output {
  const files: Output['files'] = [];
  let claudeProjectDir: string | undefined;
  for (const f of fx.files) {
    const outLines: string[] = [];
    const src = windowLines(f.lines, f.window);
    src.forEach((line, i) => {
      const parsed = parseLineLossless(line);
      const rec = parsed && f.transform ? f.transform(parsed) : parsed;
      if (!rec) {
        problems.push(
          `${fx.agent}/${fx.name}: line ${i} of ${f.outPath || 'main'} is not a JSON object`,
        );
        return;
      }
      const red = redactor.redactRecord(rec);
      const where = `${fx.agent}/${fx.name}: ${f.outPath || 'main'} line ${i}`;
      const diffs = compareShape(rec, red, { lengthChanged: redactor.lengthChanged });
      if (diffs.length > 0) {
        problems.push(`${where}: shape changed at ${diffs[0]?.path} (${diffs[0]?.reason})`);
      }
      for (const v of auditKept(rec, red).slice(0, 3)) {
        problems.push(
          `${where}: kept value not allow-listed at ${v.path} (${JSON.stringify(v.masked)})`,
        );
      }
      for (const p of findProse(red).slice(0, 3)) {
        problems.push(`${where}: prose-like text survived at ${p}`);
      }
      if (f.kind === 'claude-raw-index') {
        // The names of the body files are ids plus a fixed suffix (the files are written
        // under these names), and `query_source` is an enum of Claude Code's (`sdk`,
        // `compact`, …): the index must keep them.
        for (const k of ['request_file', 'response_file', 'query_source'] as const) {
          if (typeof rec[k] === 'string') (red as Rec)[k] = rec[k];
        }
      }
      if (f.kind === 'claude-raw-body') {
        // `metadata.user_id` is JSON inside a string. The transform has already replaced the
        // device id and the account uuid in it by placeholders of the same shape; the generic
        // redaction would then scramble the string as text (its keys and the session id too).
        // The embedded JSON keeps its structure: keys as they are, and the session id, which
        // is the session's public id everywhere else in the fixture.
        const meta = rec.metadata as Rec | undefined;
        const out = (red as Rec).metadata as Rec | undefined;
        if (meta && out && typeof meta.user_id === 'string') out.user_id = meta.user_id;
      }
      outLines.push(JSON.stringify(red));
    });
    const text = f.kind === 'claude-meta' ? `${outLines.join('\n')}\n` : `${outLines.join('\n')}\n`;
    files.push({
      outPath: f.outPath,
      text,
      lines: outLines.length,
      bytes: Buffer.byteLength(text),
      kind: f.kind,
    });
  }
  if (fx.projectDir) claudeProjectDir = redactor.canonical('project', fx.projectDir);
  return { fixture: fx, files, ...(claudeProjectDir ? { claudeProjectDir } : {}) };
}

function resolveOutPath(o: Output, f: Output['files'][number]): string {
  if (o.fixture.agent === 'codex') return f.outPath;
  const project = o.claudeProjectDir ?? 'project';
  const uuid = o.fixture.sessions[0] as string;
  if (f.kind === 'claude-raw-index' || f.kind === 'claude-raw-body')
    return `raw-bodies/${f.outPath}`;
  return f.kind === 'claude-main' ? `${project}/${uuid}.jsonl` : `${project}/${uuid}/${f.outPath}`;
}

// ---------------------------------------------------------------------------
// Coverage summary (README / fixture.json)
// ---------------------------------------------------------------------------

function countBy<T>(items: T[], key: (t: T) => string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) {
    const k = key(it);
    if (k !== undefined) out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function coverage(o: Output): Record<string, unknown> {
  const perFile = o.files.map((f) => {
    const recs = f.text
      .split('\n')
      .filter(Boolean)
      .map(parseLine)
      .filter((r): r is Rec => r !== null);
    if (f.kind === 'claude-meta')
      return { file: resolveOutPath(o, f), kind: f.kind, meta: recs[0] ?? null };
    if (f.kind === 'claude-raw-index' || f.kind === 'claude-raw-body')
      return { file: resolveOutPath(o, f), kind: f.kind, lines: f.lines, bytes: f.bytes };
    if (o.fixture.agent === 'claude-code') {
      const contentBlocks = recs.flatMap((r) => {
        const c = get(r, 'message', 'content');
        return Array.isArray(c) ? (c as Rec[]) : [];
      });
      const boundary = recs.find((r) => r.subtype === 'compact_boundary');
      return {
        file: resolveOutPath(o, f),
        kind: f.kind,
        lines: f.lines,
        bytes: f.bytes,
        versions: [...new Set(recs.map((r) => str(r.version)).filter(Boolean))],
        models: [...new Set(recs.map((r) => str(get(r, 'message', 'model'))).filter(Boolean))],
        recordTypes: countBy(
          recs,
          (r) => `${String(r.type)}${r.subtype ? `/${String(r.subtype)}` : ''}`,
        ),
        attachmentTypes: countBy(recs, (r) => str(get(r, 'attachment', 'type'))),
        turnStarts: countBy(recs, (r) => (isTurnStart(r) ? str(r.promptSource) : undefined)),
        turnEnds: recs.filter(isTurnEnd).length,
        steps: new Set(
          recs
            .map((r) => (r.type === 'assistant' ? str(get(r, 'message', 'id')) : undefined))
            .filter(Boolean),
        ).size,
        contentBlockTypes: countBy(contentBlocks, (b) => str(b.type)),
        toolUses: countBy(contentBlocks, (b) => (b.type === 'tool_use' ? str(b.name) : undefined)),
        hookEvents: countBy(recs, (r) =>
          get(r, 'attachment', 'type') === 'hook_success'
            ? str(get(r, 'attachment', 'hookEvent'))
            : undefined,
        ),
        compaction: boundary
          ? {
              trigger: get(boundary, 'compactMetadata', 'trigger') ?? null,
              preTokens: get(boundary, 'compactMetadata', 'preTokens') ?? null,
              postTokens: get(boundary, 'compactMetadata', 'postTokens') ?? null,
              durationMs: get(boundary, 'compactMetadata', 'durationMs') ?? null,
              hasLogicalParentUuid: typeof boundary.logicalParentUuid === 'string',
              preservedMessages:
                (
                  get(boundary, 'compactMetadata', 'preservedMessages', 'uuids') as
                    | unknown[]
                    | undefined
                )?.length ?? 0,
              compactSummaryRecords: recs.filter((r) => r.isCompactSummary === true).length,
            }
          : null,
      };
    }
    const types = countBy(recs, (r) => codexType(r));
    const meta = recs.filter((r) => r.type === 'session_meta');
    const usageIds = new Set(
      recs.map((r) =>
        r.type === 'token_usage_record' ? str(get(r, 'payload', 'response_id')) : undefined,
      ),
    );
    const compacted = recs.filter((r) => r.type === 'compacted');
    return {
      file: resolveOutPath(o, f),
      kind: f.kind,
      lines: f.lines,
      bytes: f.bytes,
      cliVersions: [
        ...new Set(meta.map((m) => str(get(m, 'payload', 'cli_version'))).filter(Boolean)),
      ],
      sessionMeta: meta.map((m) => ({
        id: get(m, 'payload', 'id'),
        threadSource: get(m, 'payload', 'thread_source') ?? null,
        hasParentThreadId: typeof get(m, 'payload', 'parent_thread_id') === 'string',
        hasForkedFromId: typeof get(m, 'payload', 'forked_from_id') === 'string',
        hasBaseInstructions: get(m, 'payload', 'base_instructions') !== undefined,
      })),
      recordTypes: types,
      functionCalls: countBy(recs, (r) =>
        codexType(r) === 'response_item:function_call' ? str(get(r, 'payload', 'name')) : undefined,
      ),
      customToolCalls: countBy(recs, (r) =>
        codexType(r) === 'response_item:custom_tool_call'
          ? str(get(r, 'payload', 'name'))
          : undefined,
      ),
      itemCompletedTypes: countBy(recs, (r) =>
        codexType(r) === 'event_msg:item_completed'
          ? str(get(r, 'payload', 'item', 'type'))
          : undefined,
      ),
      compacted: compacted.map((c) => {
        const id = str(get(c, 'payload', 'compaction_response_id'));
        const hist = get(c, 'payload', 'replacement_history');
        return {
          replacementHistoryItems: Array.isArray(hist) ? hist.length : 0,
          hasCompactionResponseId: id !== undefined,
          compactionUsageInWindow: id !== undefined && usageIds.has(id),
        };
      }),
    };
  });
  return {
    name: o.fixture.name,
    agent: o.fixture.agent,
    title: o.fixture.title,
    sessions: o.fixture.sessions,
    files: perFile,
  };
}

function windowsOf(
  o: Output,
): { file: string; ranges: [number, number][]; originalLines: number; note: string }[] {
  return o.fixture.files.map((f, i) => ({
    file: resolveOutPath(o, o.files[i] as Output['files'][number]),
    ranges: f.window.ranges,
    originalLines: f.lines.length,
    note: f.window.note,
  }));
}

function fmt(obj: Record<string, number>): string {
  const e = Object.entries(obj);
  return e.length ? e.map(([k, v]) => `\`${k}\` ×${v}`).join(', ') : '—';
}

function readme(o: Output, cov: Record<string, unknown>): string {
  const files = cov.files as Record<string, unknown>[];
  const out: string[] = [
    `# ${o.fixture.agent}/${o.fixture.name}`,
    '',
    `${o.fixture.title}. Collected from a real local session by \`scripts/collect-fixtures.ts\` and redacted (see \`../../README.md\`).`,
    '',
    `Native ids: ${o.fixture.sessions.map((s) => `\`${s}\``).join(', ')}`,
    '',
    '## Window',
    '',
    ...windowsOf(o).map(
      (w) =>
        `- \`${w.file}\`: lines ${w.ranges.map(([a, b]) => `${a}–${b}`).join(' + ')} of ${w.originalLines} (0-based, inclusive) — ${w.note}`,
    ),
    '',
    '## Coverage',
    '',
  ];
  for (const f of files) {
    out.push(`### \`${String(f.file)}\``, '');
    if (f.kind === 'claude-meta') {
      out.push('Subagent `.meta.json` (links the transcript to the parent `toolUseId`).', '');
      continue;
    }
    if (f.kind === 'claude-raw-index' || f.kind === 'claude-raw-body') {
      out.push(
        `- ${f.kind === 'claude-raw-index' ? 'raw-bodies index' : 'raw API body'}, ${String(f.bytes)} bytes`,
        '',
      );
      continue;
    }
    out.push(`- ${String(f.lines)} lines, ${String(f.bytes)} bytes`);
    if (o.fixture.agent === 'claude-code') {
      out.push(
        `- CLI versions: ${(f.versions as string[]).join(', ') || '—'}; models: ${(f.models as string[]).join(', ') || '—'}`,
        `- Record types: ${fmt(f.recordTypes as Record<string, number>)}`,
        `- Attachment types: ${fmt(f.attachmentTypes as Record<string, number>)}`,
        `- Turn starts (by promptSource): ${fmt(f.turnStarts as Record<string, number>)}; turn_duration records: ${String(f.turnEnds)}`,
        `- Steps (distinct assistant message.id): ${String(f.steps)}`,
        `- Content block types: ${fmt(f.contentBlockTypes as Record<string, number>)}`,
        `- Tool uses: ${fmt(f.toolUses as Record<string, number>)}`,
        `- Hook runs (hook_success): ${fmt(f.hookEvents as Record<string, number>)}`,
      );
      if (f.compaction) out.push(`- Compaction: \`${JSON.stringify(f.compaction)}\``);
    } else {
      out.push(
        `- CLI versions: ${(f.cliVersions as string[]).join(', ') || '—'}`,
        `- session_meta: \`${JSON.stringify(f.sessionMeta)}\``,
        `- Record types: ${fmt(f.recordTypes as Record<string, number>)}`,
        `- function_call: ${fmt(f.functionCalls as Record<string, number>)}; custom_tool_call: ${fmt(f.customToolCalls as Record<string, number>)}`,
        `- item_completed: ${fmt(f.itemCompletedTypes as Record<string, number>)}`,
        `- compacted: \`${JSON.stringify(f.compacted)}\``,
      );
    }
    out.push('');
  }
  out.push(
    '## Notes',
    '',
    '- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.',
    '- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.',
    '- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.',
    ...(o.fixture.notes ?? []).map((n) => `- ${n}`),
    '',
  );
  return out.join('\n');
}

const TOP_README = `# Fixtures

Redacted samples of real Claude Code and Codex sessions, used by the adapter, ingest and storage
contract tests (design.md Q11, architecture.md §8). Regenerate with:

    FIXTURE_SALT="$(cat /path/to/private/fixture-salt)" node scripts/collect-fixtures.ts

Layout mirrors the agents' own directories so the source layer can be pointed at a fixture:

- \`claude-code/<fixture>/<project-dir>/<session>.jsonl\` (+ \`<session>/subagents/agent-*.jsonl\`
  and \`.meta.json\`)
- \`codex/<fixture>/sessions/YYYY/MM/DD/rollout-*.jsonl\`
- \`claude-code/raw-bodies/raw-bodies/\`: the directory Claude Code writes raw API bodies to
  (\`index.jsonl\`, \`<id>.request.json\`, \`<request id>.response.json\`), next to that session's
  transcript under \`project-N/\`

Each fixture has a \`README.md\` (what it covers) and a \`fixture.json\` (the same, machine-readable).
\`--only claude-code/compaction-full\` (comma-separated) selects and writes just the named fixtures and
leaves the others untouched. \`claude-code/compaction-full\` is a whole session (every record except
\`api-request-blob\`, inline base64 media shortened), so the context before its compaction is complete;
\`claude-code/compaction\` is a window around the same compaction.
\`claude-code/raw-bodies\` is one short session captured for the purpose with
\`OTEL_LOG_RAW_API_BODIES=file:<dir>\` set on the command line; it is written only when asked for:
\`--only claude-code/raw-bodies --claude-raw-bodies <session uuid> --raw-bodies-dir <dir>\`. Its
index keeps \`request_file\`, \`response_file\` and \`query_source\` as they are (file names made of
ids, and an enum). \`metadata.user_id\` of the request bodies is JSON inside a string: its keys
(\`device_id\`, \`account_uuid\`, \`session_id\`) and the session id are kept, the device id and the
account uuid are replaced by placeholders of the same shape.

## Redaction

\`scripts/lib/redact.ts\` replaces every string with a placeholder of the same length (same UTF-16
length and UTF-8 byte length; letters, digits and CJK replaced, whitespace and punctuation kept)
unless the string is structural:

- kept: record/type tags and enums, ids (UUIDs, \`toolu_\`/\`msg_\`/\`call_\`/\`resp_\`… ids, hex hashes),
  timestamps, model names, versions, built-in tool names, field names and numbers outside
  content, booleans;
- always redacted: prompts, assistant text, thinking, tool inputs and outputs, file contents,
  system prompts and tool descriptions, paths (segment by segment, so shared prefixes stay shared),
  git branches, account identifiers (\`creator_user_id\`, \`organizationUuid\`, …), signatures,
  encrypted content, anything secret-shaped; MCP server/tool names are scrambled after the
  \`mcp__\` prefix;
- inside content (tool inputs/outputs, embedded JSON, file contents) numbers are scrambled
  (same digit count) and field names are scrambled unless they are built-in tool parameters;
- canonical placeholders that do not keep the original length: e-mails → \`userN@example.com\`
  (one placeholder per address, case-insensitive, whether it appears bare, inside text or inside
  a sentence stored in an e-mail field such as Claude's \`session_context.userEmail\`),
  hosts → \`host-N.example\`, git remotes → \`owner-N/repo-N\`, home directories → \`userN\`,
  Claude project directories → \`project-N\`, personal names (every git \`user.name\`) →
  \`User N\`, URL schemes other than http(s)/file/ws/ssh/git/… → \`scheme-N\`.

Placeholders are deterministic for a given salt (HMAC), so equal strings stay equal and linkage
between records survives. The salt comes only from the \`FIXTURE_SALT\` environment variable. Keep it
private: in a file readable only by you (mode 600) outside the repository, never committed or
passed on a command line. Without it a random salt is used. **Regenerating without the same salt rewrites
every placeholder in every file**, so the whole fixture diff changes.

The script refuses to write anything if a record's shape changed; if a value survived unchanged
that is not an id, a short token under an allow-listed key, or a fixed harness phrase; if
prose-like text survived; if either secret scanner fires; or if a sensitive value from the input
(home path, user name, host name, git e-mail, GitHub login/id, cwd, project directory, account
ids, e-mails, secret-shaped strings) appears in the output.
`;

function main(): number {
  const claude = discoverClaude(args['claude-root'] as string);
  const codex = discoverCodex(args['codex-root'] as string[]);
  log(`found ${claude.length} Claude sessions, ${codex.size} Codex rollouts`);

  const wanted = (name: string) => ONLY === null || ONLY.has(name);
  const redactor = SALT !== undefined ? new FixtureRedactor(SALT) : new FixtureRedactor();
  const fixtures = [
    // Only on request: it needs a session captured for it and the directory of its bodies.
    wanted('claude-code/raw-bodies') && (ONLY !== null || args['claude-raw-bodies'])
      ? selectClaudeRawBodies(
          claude,
          () => redactor,
          args['claude-raw-bodies'],
          args['raw-bodies-dir'],
        )
      : null,
    wanted('claude-code/compaction')
      ? selectClaudeCompaction(claude, args['claude-compaction'])
      : null,
    wanted('claude-code/subagent') ? selectClaudeSubagent(claude, args['claude-subagent']) : null,
    wanted('codex/subagent-compaction') || wanted('codex/compaction')
      ? selectCodex(codex, args.codex)
      : null,
    wanted('claude-code/compaction-full')
      ? selectClaudeCompactionFull(claude, args['claude-compaction-full'])
      : null,
  ].filter((f): f is Fixture => f !== null && wanted(`${f.agent}/${f.name}`));
  for (const f of fixtures) log(`selected ${f.agent}/${f.name}: ${f.sessions.join(', ')}`);
  const expected = ONLY?.size ?? 4;
  if (fixtures.length < expected) log('warning: not every fixture kind could be selected');

  redactor.addNames(gitUserNames());
  if (SALT === undefined)
    log('FIXTURE_SALT not set: using a random salt (all placeholders change)');
  const problems: string[] = [];
  const outputs = fixtures.map((f) => redactFixture(f, redactor, problems));

  const needles = sensitiveNeedles(fixtures);
  for (const v of RAW_BODY_ACCOUNT_VALUES) if (v.length >= 6) needles.add(v);
  for (const o of outputs) {
    for (const f of o.files) {
      const leaks = findLeaks(f.text, needles);
      if (leaks.length > 0) {
        const where = leakPaths(f.text, leaks).slice(0, 5).join(', ');
        if (process.env.DEBUG_LEAKS) {
          // Masked: shows only the shape of each leaked value, never the value itself.
          log(
            `leaks: ${leaks.map((l) => `${JSON.stringify(l.replace(/[A-Za-z0-9]/g, 'x').slice(0, 60))}/${l.length}`).join(' ')}`,
          );
        }
        problems.push(
          `${o.fixture.agent}/${o.fixture.name}/${resolveOutPath(o, f)}: ${leaks.length} sensitive value(s) survived at ${where}`,
        );
      }
      const secrets = scanSecrets(f.text);
      if (secrets.length > 0) {
        problems.push(
          `${resolveOutPath(o, f)}: ${secrets.length} secret-shaped token(s), e.g. ${secrets[0]?.masked}`,
        );
      }
      if (f.bytes > (o.fixture.maxBytes ?? MAX_BYTES))
        problems.push(`${resolveOutPath(o, f)} exceeds the size budget`);
    }
  }
  log(`redaction: ${JSON.stringify(redactor.stats)}; ${needles.size} sensitive needles checked`);
  if (problems.length > 0) {
    for (const p of problems.slice(0, 50)) log(`problem: ${p}`);
    log(`${problems.length} problem(s); nothing written`);
    return 1;
  }
  if (args['dry-run']) {
    log('dry run: nothing written');
    return 0;
  }

  const outDir = args.out as string;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'README.md'), TOP_README);
  for (const o of outputs) {
    const dir = join(outDir, o.fixture.agent, o.fixture.name);
    rmSync(dir, { recursive: true, force: true });
    for (const f of o.files) {
      const p = join(dir, resolveOutPath(o, f));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.text);
    }
    const cov = coverage(o);
    writeFileSync(
      join(dir, 'fixture.json'),
      `${JSON.stringify({ ...cov, windows: windowsOf(o) }, null, 2)}\n`,
    );
    writeFileSync(join(dir, 'README.md'), readme(o, cov));
    log(`wrote ${relative(REPO, dir)} (${o.files.reduce((n, f) => n + f.bytes, 0)} bytes)`);
  }
  return 0;
}

process.exitCode = main();
