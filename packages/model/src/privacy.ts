/**
 * Account fields never leave the store (design.md §6): keys are removed from JSON, and their
 * values are masked wherever they reappear inside text (e.g. Claude Code renders the user's
 * email into a `session_context` attachment).
 */
import { isRawJson } from './raw-request';

/** Keys whose values identify the user's account. */
export const PRIVATE_KEYS: ReadonlySet<string> = new Set([
  'creator_user_id',
  'creatorUserId',
  'creator_account_id',
  'creatorAccountId',
  'organizationUuid',
  'organization_uuid',
  'organizationId',
  'organization_id',
  'accountUuid',
  'account_uuid',
  'accountId',
  'account_id',
  'emailAddress',
  'email_address',
  'userEmail',
  'user_email',
  'oauthAccount',
  'oauth_account',
]);

/** Deep copy of `value` without private keys. */
export function stripPrivate<T>(value: T): T {
  const visit = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(visit);
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!PRIVATE_KEYS.has(k)) out[k] = visit(x);
    }
    return out;
  };
  return visit(value) as T;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Atomic account values inside one private field's string: e-mail addresses and UUIDs found in
 * it, or the whole string when it is a single token (an id). A sentence such as Claude's
 * `session_context.userEmail` ("The user's email address is …") yields just the address.
 */
export function atomicPrivateValues(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(EMAIL_RE)) out.add(m[0]);
  for (const m of text.matchAll(UUID_RE)) out.add(m[0]);
  const t = text.trim();
  if (out.size === 0 && t.length >= 6 && t.length <= 200 && !/\s/.test(t)) out.add(t);
  return [...out];
}

/** Account values (see `atomicPrivateValues`) held by private keys anywhere in `value`. */
export function privateValues(value: unknown, into: Set<string> = new Set()): Set<string> {
  const collect = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const a of atomicPrivateValues(v)) into.add(a);
    } else if (Array.isArray(v)) v.forEach(collect);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(collect);
  };
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (PRIVATE_KEYS.has(k)) collect(x);
        else visit(x);
      }
    }
  };
  visit(value);
  return into;
}

/** True when `text` may hold a private key (cheap pre-check before parsing / walking). */
export function mentionsPrivateKey(text: string): boolean {
  for (const k of PRIVATE_KEYS) if (text.includes(`"${k}"`)) return true;
  return false;
}

/** Local parts too generic to mask on their own. */
const COMMON_LOCAL_PARTS: ReadonlySet<string> = new Set([
  'admin',
  'info',
  'user',
  'test',
  'support',
  'contact',
  'hello',
  'noreply',
  'no-reply',
  'mail',
  'email',
  'root',
  'service',
  'office',
  // Agent names: they appear on their own in session ids (`claude:<uuid>`) and everywhere in
  // transcripts, so a user called e.g. claude@… must not mask them.
  'claude',
  'agent',
  'codex',
]);

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Matcher {
  re: RegExp;
  repl: string;
}

interface Matchers {
  full: Matcher[];
  local: Matcher[];
  /** Values whose cut-off start / end is masked at the ends of a string (`maskEdges`). */
  edges: Edge[];
}

interface Edge {
  value: string;
  ci: boolean;
  repl: string;
  /** An e-mail local part: the cut piece must also be word-bounded on its open side. */
  local: boolean;
}

/**
 * String lengths that mean "cut at a cap" (code units): prompt previews, input summaries and hook
 * previews (200), the first prompt (500), `PREVIEW_CHARS` (512), error text (2000), tool input
 * in search docs (2048), search doc bodies (16 Ki) and Codex extra output (64 Ki).
 */
export const CUT_LENGTHS: readonly number[] = [200, 500, 512, 2000, 2048, 16 * 1024, 64 * 1024];

/** Shortest cut-off piece of a value that is masked at a string end. */
const EDGE_MIN = 8;
/** Markers a cut string may end (start) with after (before) the piece. */
const CUT_MARKS = ['…', '...'];

/** A letter before `i` joins a local part to a word, as in the local-part matcher. */
function letterBefore(text: string, i: number): boolean {
  const c = text[i - 1];
  if (c === undefined || !/[A-Za-z]/.test(c)) return false;
  // `%2F<lp>`: the hex letter of a percent-escape does not count.
  return !(/[0-9A-Fa-f]/.test(c) && (text[i - 2] === '%' || text[i - 3] === '%'));
}

function sameText(a: string, b: string, ci: boolean): boolean {
  return ci ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Masks a value cut off by truncation (a preview, a capped body, a snippet): the string ends
 * with a start of the value (≥ `EDGE_MIN` chars, before an optional `…`), or starts with an end
 * of one (after an optional `…`). Only at the string ends, so an unrelated run that merely
 * resembles the start of a value elsewhere in the text stays.
 */
function maskEdges(text: string, edges: readonly Edge[], which: 'full' | 'local'): string {
  let out = text;
  for (const e of edges) {
    if (e.local !== (which === 'local')) continue;
    const v = e.value;
    const at$ = v.indexOf('@');
    // A start of the value at the end.
    const mark = CUT_MARKS.find((m) => out.endsWith(m)) ?? '';
    const end = out.length - mark.length;
    // A cut local part alone is masked only where the string looks cut (a marker or a known cap
    // length): `see jane.roe.d` mid-sentence is more likely another word. A start of an e-mail
    // that stops before the `@` is such a local part, so it waits for the local pass.
    const startOk = !e.local || mark !== '' || CUT_LENGTHS.includes(out.length);
    const minStart = at$ >= 0 && !e.local ? at$ + 1 : EDGE_MIN;
    for (let k = Math.min(v.length - 1, end); startOk && k >= Math.max(EDGE_MIN, minStart); k--) {
      const at = end - k;
      // Cheap first: the last character must be the piece's last one.
      if (!sameText(out[end - 1] ?? '', v[k - 1] ?? '', e.ci)) continue;
      if (!sameText(out.slice(at, end), v.slice(0, k), e.ci)) continue;
      if (e.local && letterBefore(out, at)) continue;
      out = `${out.slice(0, at)}${e.repl}${out.slice(end)}`;
      break;
    }
    // An end of the value at the start. For an e-mail it must reach back past the `@` into the
    // local part (`e.dev@corp.example`): a bare domain (`corp.example…`) is not the address.
    if (e.local) continue;
    const lead = CUT_MARKS.find((m) => out.startsWith(m)) ?? '';
    const start = lead.length;
    const minEnd = at$ >= 0 ? v.length - at$ + 1 : EDGE_MIN;
    for (let k = Math.min(v.length - 1, out.length - start); k >= Math.max(EDGE_MIN, minEnd); k--) {
      if (!sameText(out[start] ?? '', v[v.length - k] ?? '', e.ci)) continue;
      if (!sameText(out.slice(start, start + k), v.slice(v.length - k), e.ci)) continue;
      out = `${out.slice(0, start)}${e.repl}${out.slice(start + k)}`;
      break;
    }
  }
  return out;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let lastKey = '';
let lastMatchers: Matchers = { full: [], local: [], edges: [] };

/**
 * Patterns for `values`: e-mails and UUIDs case-insensitively; an e-mail's local part on its own
 * too (word-bounded, ≥ 6 chars, not a common word), since it is a distinctive handle.
 */
function matchersFor(values: Iterable<string>): Matchers {
  const list = [...values].filter((v) => v.length > 0);
  const key = list.join('\u0000');
  if (key === lastKey) return lastMatchers;
  const full: Matcher[] = [];
  const local: Matcher[] = [];
  const edges: Edge[] = [];
  for (const v of list) {
    if (v.includes('@')) {
      full.push({ re: new RegExp(escapeRe(v), 'gi'), repl: '[redacted:email]' });
      edges.push({ value: v, ci: true, repl: '[redacted:email]', local: false });
      const lp = v.slice(0, v.indexOf('@'));
      if (lp.length >= 6 && !COMMON_LOCAL_PARTS.has(lp.toLowerCase())) {
        edges.push({ value: lp, ci: true, repl: '[redacted:email]', local: true });
        local.push({
          // Only an adjacent ASCII letter joins it to a word (`x<lp>`, `<lp>x` stay); digits,
          // punctuation, `+`, `%` and a percent-escape (`%2F<lp>`, whose hex letter does not
          // count) are boundaries. Real ids are kept by the identifier grammar (`isIdValue`).
          re: new RegExp(`(?<!(?<!%[0-9A-Fa-f]?)[A-Za-z])${escapeRe(lp)}(?![A-Za-z])`, 'gi'),
          repl: '[redacted:email]',
        });
      }
    } else {
      full.push({
        re: new RegExp(escapeRe(v), UUID_ONLY_RE.test(v) ? 'gi' : 'g'),
        repl: '[redacted:account]',
      });
      edges.push({ value: v, ci: UUID_ONLY_RE.test(v), repl: '[redacted:account]', local: false });
    }
  }
  lastKey = key;
  lastMatchers = { full, local, edges };
  return lastMatchers;
}

export interface RedactOptions {
  /**
   * Also mask an e-mail's bare local part (default true). Off for identifier fields
   * (`isIdValue`): a local part that happens to equal a segment of an id must not break it.
   */
  localParts?: boolean;
}

/**
 * Replaces each of `values` in `text` with `[redacted:email]` / `[redacted:account]`: e-mails and
 * UUIDs case-insensitively, plus an e-mail's distinctive local part on its own.
 */
export function redactValues(
  text: string,
  values: Iterable<string>,
  opts: RedactOptions = {},
): string {
  const m = matchersFor(values);
  const apply = (list: readonly Matcher[], from: string) => {
    let out = from;
    for (const x of list) {
      x.re.lastIndex = 0;
      if (x.re.test(out)) {
        x.re.lastIndex = 0;
        out = out.replace(x.re, x.repl);
      }
    }
    return out;
  };
  // Whole values, then whole values cut off at a string end (truncated previews and bodies:
  // `jane.roe.dev@co`), before bare local parts would mask only the part before the `@`.
  let out = maskEdges(apply(m.full, text), m.edges, 'full');
  if (opts.localParts === false) return out;
  out = apply(m.local, out);
  return maskEdges(out, m.edges, 'local');
}

const ID_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Claude subagent ids: `a` + 16 hex digits (older transcripts: 16 hex digits). */
const AGENT_ID = 'a?[0-9a-f]{16,17}';
const SESSION_RE = `(?:claude|codex):${ID_UUID}(?:/agent-${AGENT_ID})?`;
/**
 * Whole-value grammar of identifiers we generate or copy from the agents: session / entity ids
 * (`claude:<uuid>[/agent-x][#t3]`), list and search cursors (`<ms>|<session id>[#b3]`), sha1 / sha256 hex, UUIDs
 * and native ids in the agents' real alphabets (`toolu_` / `msg_` / `req_` + 20–40 alphanumerics,
 * `agent-` + a subagent id).
 */
const ID_VALUE = new RegExp(
  `^(?:${SESSION_RE}(?:#[tbckxs]\\d+)?|\\d+\\|${SESSION_RE}(?:#[tbckxs]\\d+)?|[0-9a-f]{40,64}|${ID_UUID}|(?:toolu|msg|req)_[A-Za-z0-9]{20,40}|agent-${AGENT_ID})$`,
  'i',
);

/**
 * True when the whole string has the shape of an identifier (see `ID_VALUE`). Such strings are
 * not masked for e-mail local parts, so ids and links keep working (design.md §6); the decision
 * is by value shape, never by key, because keys like `id` also occur in tool input and raw JSON.
 */
export function isIdValue(text: string): boolean {
  return ID_VALUE.test(text);
}

/** True when `text` contains any of `values` (matched like `redactValues`). */
export function containsPrivateValue(text: string, values: Iterable<string>): boolean {
  const m = matchersFor(values);
  return [...m.full, ...m.local].some((x) => {
    x.re.lastIndex = 0;
    return x.re.test(text);
  });
}

export interface ScrubOptions {
  /**
   * In identifier-shaped strings (`isIdValue`) mask only whole account values (no bare e-mail
   * local parts), so ids and links keep working; every other string is masked as usual.
   */
  keepIds?: boolean;
}

/** Deep copy of `value` with private keys removed and their values masked in every string. */
export function scrubPrivate<T>(value: T, extra?: Iterable<string>, opts: ScrubOptions = {}): T {
  const values = privateValues(value, new Set(extra ?? []));
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (values.size === 0) return v;
      if (opts.keepIds && isIdValue(v)) return redactValues(v, values, { localParts: false });
      return redactValues(v, values);
    }
    if (Array.isArray(v)) return v.map(visit);
    // A number kept as its source text (`parseJsonExact`) goes out as it is.
    if (v === null || typeof v !== 'object' || isRawJson(v)) return v;
    // `fromEntries` defines own properties: a key named `__proto__` (JSON may have one) stays
    // data, where an assignment would set the copy's prototype and lose the key.
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => !PRIVATE_KEYS.has(k))
        .map(([k, x]) => [k, visit(x)]),
    );
  };
  return visit(value) as T;
}
