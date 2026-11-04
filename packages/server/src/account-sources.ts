/**
 * Account sources (design.md §6): where the server learns account values to mask besides the
 * account fields ingest finds in transcripts. Each source returns atomic values (e-mail
 * addresses, ids); the union is merged into the in-memory mask set and is never logged,
 * stored or served.
 *
 *  - `privacy.extraValues` from config.json (e.g. the Codex account e-mail, which no local
 *    file states in a form we read).
 *  - Claude account: `oauthAccount` of ~/.claude.json (`privacy.claudeJsonPath`), whichever
 *    sources are enabled, so a Codex-only database is covered too. Only `emailAddress`,
 *    `accountUuid` and `organizationUuid` are kept; the rest of the file is dropped as soon as
 *    it is parsed. Re-read only when the file's mtime changes.
 *
 * ~/.codex/auth.json is deliberately never read: it holds OAuth / API tokens, and reading a
 * credential file to mask an e-mail is not worth the exposure.
 */
import { readFile, stat } from 'node:fs/promises';
import { atomicPrivateValues } from '@agent-observer/model';
import type { ResolvedConfig } from './config';

export interface AccountSource {
  /** Short name for `doctor` (never the values). */
  readonly name: string;
  values(): Promise<readonly string[]> | readonly string[];
  /** For `doctor`: whether the source's file exists (sources without a file omit it). */
  found?(): Promise<boolean>;
}

/** File access of account sources (injectable so tests can see every path opened). */
export interface AccountFs {
  readFile(path: string): Promise<string>;
  mtimeMs(path: string): Promise<number | null>;
}

const nodeFs: AccountFs = {
  readFile: (p) => readFile(p, 'utf8'),
  mtimeMs: async (p) => {
    try {
      return (await stat(p)).mtimeMs;
    } catch {
      return null;
    }
  },
};

/** `privacy.extraValues` from config.json. */
export function configAccountSource(
  config: Pick<ResolvedConfig, 'extraPrivateValues'>,
): AccountSource {
  return { name: 'config privacy.extraValues', values: () => config.extraPrivateValues };
}

const CLAUDE_FIELDS = ['emailAddress', 'accountUuid', 'organizationUuid'] as const;

/**
 * The Claude account (`oauthAccount` of ~/.claude.json). A missing file yields no values,
 * silently. The file is re-read only when its mtime changes; a read or parse error (e.g. a
 * torn write) keeps the previous values and does not advance the mtime, so the next call
 * retries.
 */
export function claudeAccountSource(path: string, fs: AccountFs = nodeFs): AccountSource {
  let mtime: number | null = null;
  let cached: string[] = [];
  return {
    name: 'claude account source',
    found: async () => (await fs.mtimeMs(path)) !== null,
    values: async () => {
      const m = await fs.mtimeMs(path);
      if (m === null) {
        mtime = null;
        cached = [];
        return cached;
      }
      if (m === mtime) return cached;
      let account: unknown;
      try {
        account = (JSON.parse(await fs.readFile(path)) as { oauthAccount?: unknown }).oauthAccount;
      } catch {
        // unreadable or not JSON (a torn write?): keep the previous values, retry next time
        return cached;
      }
      const out = new Set<string>();
      if (account && typeof account === 'object') {
        for (const k of CLAUDE_FIELDS) {
          const v = (account as Record<string, unknown>)[k];
          if (typeof v === 'string') for (const a of atomicPrivateValues(v)) out.add(a);
        }
      }
      mtime = m;
      cached = [...out];
      return cached;
    },
  };
}

/** Every account source for this configuration. */
export function accountSources(config: ResolvedConfig, fs: AccountFs = nodeFs): AccountSource[] {
  return [configAccountSource(config), claudeAccountSource(config.claudeJsonPath, fs)];
}

/**
 * Values of every source, split into atomic values the same way account fields are (a whole
 * entry is kept too, so a phrase can be masked as typed). A failing source is skipped (only
 * its name is reported); the rest still mask.
 */
export async function learnAccountValues(
  sources: readonly AccountSource[],
  onError?: (source: string) => void,
): Promise<{ values: string[]; counts: Record<string, number> }> {
  const out = new Set<string>();
  const counts: Record<string, number> = {};
  for (const s of sources) {
    try {
      const vs = await s.values();
      counts[s.name] = vs.length;
      for (const v of vs) {
        const t = v.trim();
        if (t.length === 0) continue;
        out.add(t);
        for (const a of atomicPrivateValues(t)) out.add(a);
      }
    } catch {
      onError?.(s.name);
    }
  }
  return { values: [...out], counts };
}
