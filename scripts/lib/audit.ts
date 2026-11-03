/**
 * Independent post-redaction checks. These deliberately do not reuse the redactor's decision
 * logic (and the secret scanner does not reuse its regex), so a bug in `redact.ts` cannot
 * silently disable the safety net.
 */

// Allow-lists are shared with the redactor on purpose: the audit checks that every kept value
// sits under one of them, not how the redactor decided.
import { LexNum } from './jsonl.ts';
import {
  CONTENT_ZONE_KEYS,
  CONTENT_ZONE_TOKEN_KEYS,
  KEEP_NUMBER_KEYS,
  KEEP_TOKEN_KEYS,
} from './redact.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Same explicit prefix list as the redactor's PREFIXED_ID_RE (copied as data on purpose, so a
 * change there does not silently widen the audit). Slugs like `feature-loginpage` do not match.
 */
const ID_PREFIXES = [
  'toolu',
  'srvtoolu',
  'msg',
  'req',
  'call',
  'resp',
  'rs',
  'fc',
  'fco',
  'ctc',
  'ctco',
  'amsg',
  'at',
  'retained',
  'exec',
  'item',
];
const PREFIXED = new RegExp(`^(?:${ID_PREFIXES.join('|')})[_-][A-Za-z0-9_-]{8,}$`);
const HEX = /^[0-9a-f]{16,128}(?:@v\d+)?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-][\d:]+)?)?$/;
const SHORT_TOKEN = /^[A-Za-z0-9_.:+-]{1,64}$/;
const MEDIA_TYPE = /^[a-z]+\/[a-z0-9.+-]+$/;
/** Canonical placeholders produced by the redactor (only matter when re-redacting a fixture). */
const CANONICAL =
  /^(?:user\d+@example\.com|host-\d+\.example|owner-\d+\/repo-\d+|https:\/\/host-\d+\.example\/owner-\d+\/repo-\d+\.git|project-\d+|user\d+)$/;
const FIXED_PHRASES = new Set([
  'Conversation compacted',
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
  'No response requested.',
  // Codex's fixed name for the top-level agent in multi-agent paths.
  '/root',
]);

function idShaped(v: string): boolean {
  return (
    UUID.test(v) ||
    DATE.test(v) ||
    (HEX.test(v) && (/[a-f]/i.test(v) || v.length >= 32)) ||
    PREFIXED.test(v)
  );
}

function inert(v: string): boolean {
  return !/[\p{L}\p{N}]/u.test(v);
}

/**
 * Numeric fields of agent-defined structures whose values may legitimately have six or more
 * digits (sizes, token counts, timestamps, window lengths). A kept number of that size under any
 * other key inside a content zone is reported: it may be an account / repository id.
 */
export const SCHEMA_NUMBER_KEYS: ReadonlySet<string> = new Set([
  // Claude Read result: image / file byte size
  'originalSize',
  'persistedOutputSize',
  // Codex rate limits: reset time (epoch seconds) and window length
  'resets_at',
  'window_minutes',
  // token counts in usage blocks and exec results
  'input_tokens',
  'output_tokens',
  'cached_input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'reasoning_output_tokens',
  'total_tokens',
  'original_token_count',
  'wall_time_seconds',
]);

/**
 * Digits of an integer lexeme (ids are integers); 0 for floats and exponent forms, whose long
 * fractional parts are measurements, not identifiers.
 */
function digitCount(text: string): number {
  return /^-?\d+$/.test(text) ? text.replace(/\D/g, '').length : 0;
}

export interface KeptViolation {
  path: string;
  /** Shape of the kept value (letters/digits masked), never the value itself. */
  masked: string;
}

export function mask(v: string): string {
  return v.replace(/[\p{L}\p{N}]/gu, 'x').slice(0, 40);
}

/**
 * Walks the original and redacted record in parallel. Every string (and object key) that
 * survived unchanged must be id-shaped, contain no letters/digits, be a fixed harness phrase,
 * or be a short token under an allow-listed key (outside content zones; CONTENT_ZONE_TOKEN_KEYS inside
 * them). Anything else is reported.
 */
export function auditKept(original: unknown, redacted: unknown): KeptViolation[] {
  const out: KeptViolation[] = [];
  const visit = (a: unknown, b: unknown, key: string | undefined, zone: boolean, path: string) => {
    if (typeof a === 'string') {
      if (typeof b === 'string' && /^[[{]/.test(a)) {
        // Embedded JSON: audit the parsed structures instead of the serialised string.
        let pa: unknown;
        let pb: unknown;
        try {
          pa = JSON.parse(a);
          pb = JSON.parse(b);
        } catch {
          pa = undefined;
        }
        if (pa !== null && typeof pa === 'object') {
          visit(pa, pb, undefined, true, `${path}<json>`);
          return;
        }
      }
      if (
        a !== b ||
        a === '' ||
        idShaped(a) ||
        inert(a) ||
        FIXED_PHRASES.has(a) ||
        CANONICAL.test(a)
      )
        return;
      const tokenKey =
        key !== undefined &&
        (CONTENT_ZONE_TOKEN_KEYS.has(key) || (!zone && KEEP_TOKEN_KEYS.has(key)));
      if (tokenKey && SHORT_TOKEN.test(a)) return;
      if (
        key !== undefined &&
        ['type', 'media_type', 'mediaType'].includes(key) &&
        MEDIA_TYPE.test(a)
      ) {
        return;
      }
      out.push({ path, masked: mask(a) });
      return;
    }
    const numA = a instanceof LexNum ? a.source : typeof a === 'number' ? String(a) : undefined;
    if (numA !== undefined) {
      const numB = b instanceof LexNum ? b.source : typeof b === 'number' ? String(b) : undefined;
      if (
        zone &&
        numA === numB &&
        digitCount(numA) >= 6 &&
        !(key !== undefined && (KEEP_NUMBER_KEYS.has(key) || SCHEMA_NUMBER_KEYS.has(key)))
      ) {
        out.push({ path, masked: `<number ${digitCount(numA)} digits>` });
      }
      return;
    }
    if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') return;
    if (Array.isArray(a)) {
      a.forEach((x, i) => {
        visit(x, (b as unknown[])[i], key, zone, `${path}[${i}]`);
      });
      return;
    }
    const eb = Object.entries(b as Record<string, unknown>);
    Object.entries(a as Record<string, unknown>).forEach(([k, v], i) => {
      const pair = eb[i];
      if (!pair) return;
      if (pair[0] === k && !/^[A-Za-z_$][\w$.-]{0,63}$/.test(k) && !idShaped(k)) {
        out.push({ path: `${path}.<key>`, masked: mask(k) });
      }
      visit(v, pair[1], k, zone || CONTENT_ZONE_KEYS.has(k), `${path}.${k}`);
    });
  };
  visit(original, redacted, undefined, false, '$');
  return out;
}

// ---------------------------------------------------------------------------
// Secret scanner (second implementation: prefix search, no shared regex)
// ---------------------------------------------------------------------------

const SECRET_PREFIXES = [
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'xoxb-',
  'xoxp-',
  'xoxa-',
  'xoxs-',
  'AKIA',
  'ASIA',
  'AIza',
  'eyJ',
];

const isTokenChar = (c: string | undefined): boolean =>
  c !== undefined &&
  ((c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '_' ||
    c === '-' ||
    c === '.');

/** Positions of secret-looking tokens: known prefix at a token start, ≥ 16 token chars after. */
export function scanSecrets(text: string): { index: number; masked: string }[] {
  const hits: { index: number; masked: string }[] = [];
  for (const prefix of SECRET_PREFIXES) {
    let from = 0;
    for (;;) {
      const i = text.indexOf(prefix, from);
      if (i < 0) break;
      from = i + 1;
      const before = text[i - 1];
      if (before !== undefined && /[A-Za-z0-9]/.test(before)) continue;
      let j = i + prefix.length;
      while (isTokenChar(text[j])) j++;
      if (j - i - prefix.length >= 16)
        hits.push({ index: i, masked: `${prefix}${'x'.repeat(4)}…` });
    }
  }
  if (text.includes('PRIVATE KEY-----'))
    hits.push({ index: text.indexOf('PRIVATE KEY-----'), masked: 'PRIVATE KEY' });
  return hits;
}

// ---------------------------------------------------------------------------
// Prose detector: real natural-language text should never survive redaction
// ---------------------------------------------------------------------------

const EN_STOPWORDS = new Set(
  'the and you that this with for are not have was but what all can will your from they there would should which their been into could when then than them these some about just more also'.split(
    ' ',
  ),
);
const CJK_FREQUENT = new Set([...'的了是在我你这有个不人一们和就到要会也说上他们对']);

/**
 * True when `text` reads like real English or Chinese: a high share of common function words /
 * characters, which random placeholders essentially never produce.
 */
export function looksLikeProse(text: string): boolean {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length >= 8) {
    const stop = words.filter((w) => EN_STOPWORDS.has(w)).length;
    if (stop / words.length > 0.12) return true;
  }
  const cjk = [...text].filter((c) => /\p{Script=Han}/u.test(c));
  if (cjk.length >= 20) {
    const freq = cjk.filter((c) => CJK_FREQUENT.has(c)).length;
    if (freq / cjk.length > 0.04) return true;
  }
  return false;
}

/** Paths of string values (and keys) in a record that look like real prose. */
export function findProse(record: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown, path: string) => {
    if (typeof v === 'string') {
      if (looksLikeProse(v)) out.push(path);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (looksLikeProse(k)) out.push(`${path}.<key>`);
        visit(x, `${path}.${k}`);
      }
    }
  };
  visit(record, '$');
  return out;
}
