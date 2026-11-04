/**
 * Configuration (architecture.md §6): `~/.agent-observer/config.json`, every field optional,
 * validated with zod, then overridden by command-line flags.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { expandHome } from '@agent-observer/source';
import { DEFAULT_RETENTION_POLICY, type RetentionPolicy } from '@agent-observer/storage';
import { z } from 'zod';

/** Default HTTP port (design.md Q10). */
export const DEFAULT_PORT: number = 3090;
/** The server only ever listens on loopback (design.md §6). */
export const LISTEN_HOST: string = '127.0.0.1';

/** `config.json` as written by the user; every field is optional (architecture.md §6). */
export interface ConfigFile {
  port?: number | undefined;
  storage?: { kind?: 'sqlite' | undefined; path?: string | undefined } | undefined;
  sources?:
    | {
        'claude-code'?: SourceConfig | undefined;
        codex?: SourceConfig | undefined;
      }
    | undefined;
  retention?: { pruneAfterDays?: number | undefined; maxDbBytes?: number | undefined } | undefined;
  ingest?: { pollIntervalMs?: number | undefined } | undefined;
  /**
   * Account values to mask in every API response in addition to those learned from account
   * fields (design.md §6), e.g. an e-mail address the user typed into a prompt. Never returned
   * by any API; `doctor` shows only their count.
   */
  privacy?: { extraValues?: string[] | undefined; claudeJsonPath?: string | undefined } | undefined;
}

export interface SourceConfig {
  enabled?: boolean | undefined;
  roots?: string[] | undefined;
}

const sourceSchema = z
  .object({ enabled: z.boolean().optional(), roots: z.array(z.string().min(1)).optional() })
  .strict();

const configSchema: z.ZodType<ConfigFile> = z
  .object({
    port: z.number().int().min(1).max(65_535).optional(),
    storage: z
      .object({ kind: z.literal('sqlite').optional(), path: z.string().min(1).optional() })
      .strict()
      .optional(),
    sources: z
      .object({ 'claude-code': sourceSchema.optional(), codex: sourceSchema.optional() })
      .strict()
      .optional(),
    retention: z
      .object({
        pruneAfterDays: z.number().positive().optional(),
        maxDbBytes: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    ingest: z
      .object({ pollIntervalMs: z.number().int().min(250).optional() })
      .strict()
      .optional(),
    privacy: z
      .object({
        extraValues: z.array(z.string().trim().min(4).max(500)).max(1000).optional(),
        claudeJsonPath: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Command-line overrides. */
export interface ConfigFlags {
  port?: number;
  db?: string;
  configPath?: string;
}

export interface ResolvedConfig {
  port: number;
  dbPath: string;
  claudeRoots: string[];
  codexRoots: string[];
  /** `~/.claude/sessions` next to each Claude projects root (liveness). */
  claudeSessionsDirs: string[];
  pollIntervalMs: number;
  retention: RetentionPolicy;
  /** `privacy.extraValues` (masked in API responses; never served). */
  extraPrivateValues: string[];
  /** Claude account file read by the Claude account source (default ~/.claude.json). */
  claudeJsonPath: string;
  /** Where the config was read from, or null when the defaults were used. */
  configPath: string | null;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export function defaultConfigPath(home: string = homedir()): string {
  return join(home, '.agent-observer', 'config.json');
}

/** "invalid JSON at line L column C (position N)": located by our own scan, not the message. */
function jsonErrorWhere(text: string): string {
  const pos = jsonErrorPosition(text);
  const before = text.slice(0, pos);
  const line = before.split('\n').length;
  const col = pos - before.lastIndexOf('\n');
  return `invalid JSON at line ${line} column ${col} (position ${pos})`;
}

/** Offset of the first syntax error of `text` (which JSON.parse rejected). */
function jsonErrorPosition(text: string): number {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i] as string)) i++;
  };
  const fail = (): never => {
    throw i;
  };
  const lit = (w: string) => {
    for (const ch of w) {
      if (text[i] !== ch) fail();
      i++;
    }
  };
  const str = () => {
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined || c < ' ') fail();
      i++;
      if (c === '"') return;
      if (c === '\\') {
        const d = text[i];
        if (d === 'u') {
          i++;
          for (let k = 0; k < 4; k++)
            if (!/[0-9a-fA-F]/.test(text[i] ?? '')) fail();
            else i++;
        } else if (d !== undefined && '"\\/bfnrt'.includes(d)) i++;
        else fail();
      }
    }
  };
  const value = (): void => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        str();
        ws();
        if (text[i] !== ':') fail();
        i++;
        value();
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === '}') {
          i++;
          return;
        } else fail();
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value();
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === ']') {
          i++;
          return;
        } else fail();
      }
    }
    if (c === '"') {
      str();
      return;
    }
    const word = c === 't' ? 'true' : c === 'f' ? 'false' : c === 'n' ? 'null' : undefined;
    if (word) {
      lit(word);
      return;
    }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) fail();
    i += (m as RegExpExecArray)[0].length;
  };
  try {
    value();
    ws();
    return Math.min(i, text.length);
  } catch (p) {
    return Math.min(p as number, text.length);
  }
}

export function parseConfig(text: string, source = 'config.json'): ConfigFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Never the parser's message: V8 quotes the text around the error, which may be an
    // account value from privacy.extraValues (design.md §6). Only the position.
    throw new ConfigError(`${source}: ${jsonErrorWhere(text)}`);
  }
  const r = configSchema.safeParse(json);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new ConfigError(`${source}: ${issues.join('; ')}`);
  }
  return r.data;
}

export function resolveConfig(
  file: ConfigFile,
  flags: ConfigFlags = {},
  home: string = homedir(),
): ResolvedConfig {
  const claude = file.sources?.['claude-code'];
  const codex = file.sources?.codex;
  const claudeRoots =
    claude?.enabled === false
      ? []
      : (claude?.roots ?? ['~/.claude/projects']).map((r) => expandHome(r, home));
  const codexRoots =
    codex?.enabled === false
      ? []
      : (codex?.roots ?? ['~/.codex/sessions', '~/.codex/archived_sessions']).map((r) =>
          expandHome(r, home),
        );
  return {
    port: flags.port ?? file.port ?? DEFAULT_PORT,
    dbPath: expandHome(flags.db ?? file.storage?.path ?? '~/.agent-observer/observer.db', home),
    claudeRoots,
    codexRoots,
    claudeSessionsDirs: [...new Set(claudeRoots.map((r) => join(dirname(r), 'sessions')))],
    pollIntervalMs: file.ingest?.pollIntervalMs ?? 3000,
    retention: {
      pruneAfterDays: file.retention?.pruneAfterDays ?? DEFAULT_RETENTION_POLICY.pruneAfterDays,
      maxDbBytes: file.retention?.maxDbBytes ?? DEFAULT_RETENTION_POLICY.maxDbBytes,
    },
    extraPrivateValues: [...new Set(file.privacy?.extraValues ?? [])],
    claudeJsonPath: expandHome(file.privacy?.claudeJsonPath ?? '~/.claude.json', home),
    configPath: null,
  };
}

/** Reads the config file (missing file = defaults) and applies the flags. */
export function loadConfig(flags: ConfigFlags = {}, home: string = homedir()): ResolvedConfig {
  const path = flags.configPath ? expandHome(flags.configPath, home) : defaultConfigPath(home);
  let text: string | null = null;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || flags.configPath) {
      throw new ConfigError(`cannot read ${path}: ${(e as Error).message}`);
    }
  }
  const file = text === null ? {} : parseConfig(text, path);
  return { ...resolveConfig(file, flags, home), configPath: text === null ? null : path };
}
