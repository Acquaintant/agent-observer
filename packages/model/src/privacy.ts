/**
 * Account fields never leave the store (design.md §6): keys are removed from JSON, and their
 * values are masked wherever they reappear inside text (e.g. Claude Code renders the user's
 * email into a `session_context` attachment).
 */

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
  /** Whole values: e-mail addresses, account ids, UUIDs. */
  full: Matcher[];
  /** An e-mail's distinctive local part on its own. */
  local: Matcher[];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let lastKey = '';
let lastMatchers: Matchers = { full: [], local: [] };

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
  for (const v of list) {
    if (v.includes('@')) {
      full.push({ re: new RegExp(escapeRe(v), 'gi'), repl: '[redacted:email]' });
      const lp = v.slice(0, v.indexOf('@'));
      if (lp.length >= 6 && !COMMON_LOCAL_PARTS.has(lp.toLowerCase())) {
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
    }
  }
  lastKey = key;
  lastMatchers = { full, local };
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
  // Whole addresses first, then bare local parts.
  const list = opts.localParts === false ? m.full : [...m.full, ...m.local];
  let out = text;
  for (const x of list) {
    x.re.lastIndex = 0;
    if (x.re.test(out)) {
      x.re.lastIndex = 0;
      out = out.replace(x.re, x.repl);
    }
  }
  return out;
}

const ID_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Claude subagent ids: `a` + 16 hex digits (older transcripts: 16 hex digits). */
const AGENT_ID = 'a?[0-9a-f]{16,17}';
const SESSION_RE = `(?:claude|codex):${ID_UUID}(?:/agent-${AGENT_ID})?`;
/**
 * Whole-value grammar of identifiers we generate or copy from the agents: session / entity ids
 * (`claude:<uuid>[/agent-x][#t3]`), list cursors (`<ms>|<session id>`), sha1 / sha256 hex, UUIDs
 * and native ids in the agents' real alphabets (`toolu_` / `msg_` / `req_` + 20–40 alphanumerics,
 * `agent-` + a subagent id).
 */
const ID_VALUE = new RegExp(
  `^(?:${SESSION_RE}(?:#[tbckxs]\\d+)?|\\d+\\|${SESSION_RE}|[0-9a-f]{40,64}|${ID_UUID}|(?:toolu|msg|req)_[A-Za-z0-9]{20,40}|agent-${AGENT_ID})$`,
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
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!PRIVATE_KEYS.has(k)) out[k] = visit(x);
    }
    return out;
  };
  return visit(value) as T;
}
