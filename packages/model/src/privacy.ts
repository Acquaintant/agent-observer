/**
 * Account fields never leave the store (design.md §6): keys are removed from JSON, and their
 * values are masked wherever they reappear inside text (e.g. Claude Code renders the user's
 * email into a `session_context` attachment).
 */

/** Keys whose values identify the user's account. */
export const PRIVATE_KEYS: ReadonlySet<string> = new Set([
  'creator_user_id',
  'creatorUserId',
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
]);

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Matcher {
  re: RegExp;
  repl: string;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let lastKey = '';
let lastMatchers: Matcher[] = [];

/**
 * Patterns for `values`: e-mails and UUIDs case-insensitively; an e-mail's local part on its own
 * too (word-bounded, ≥ 6 chars, not a common word), since it is a distinctive handle.
 */
function matchersFor(values: Iterable<string>): Matcher[] {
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
          re: new RegExp(`(?<![A-Za-z0-9._%+-])${escapeRe(lp)}(?![A-Za-z0-9_-])`, 'gi'),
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
  lastMatchers = [...full, ...local]; // whole addresses first, then bare local parts
  return lastMatchers;
}

/**
 * Replaces each of `values` in `text` with `[redacted:email]` / `[redacted:account]`: e-mails and
 * UUIDs case-insensitively, plus an e-mail's distinctive local part on its own.
 */
export function redactValues(text: string, values: Iterable<string>): string {
  let out = text;
  for (const m of matchersFor(values)) {
    m.re.lastIndex = 0;
    if (m.re.test(out)) {
      m.re.lastIndex = 0;
      out = out.replace(m.re, m.repl);
    }
  }
  return out;
}

/** True when `text` contains any of `values` (matched like `redactValues`). */
export function containsPrivateValue(text: string, values: Iterable<string>): boolean {
  return matchersFor(values).some((m) => {
    m.re.lastIndex = 0;
    return m.re.test(text);
  });
}

/** Deep copy of `value` with private keys removed and their values masked in every string. */
export function scrubPrivate<T>(value: T, extra?: Iterable<string>): T {
  const values = privateValues(value, new Set(extra ?? []));
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') return values.size > 0 ? redactValues(v, values) : v;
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
