/**
 * Structure-preserving redaction for fixture collection (design.md Q11, architecture.md §8).
 *
 * Every string is replaced by a placeholder of the same length (same UTF-16 length, same UTF-8
 * byte length, same character classes) unless it is provably structural: a type tag, an id, a
 * timestamp, a model name, … Identifying values whose *shape* would leak (e-mails, host names,
 * git remotes, user / project directory names) get canonical placeholders instead
 * (`user1@example.com`, `host-1.example`, `owner-1/repo-1`, `user1`, `project-1`).
 *
 * Outside content zones, field names, numbers, booleans, nulls and array lengths are kept.
 * Inside content zones (tool inputs/outputs, file contents, environment context, embedded
 * JSON) numbers are scrambled (same digit count) and field names are scrambled unless they are
 * well-known structural / built-in tool parameter names.
 *
 * Replacement is deterministic for a given salt, so equal inputs map to equal outputs and
 * id / hash / path linkage survives. When in doubt, a string is redacted.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { LexNum, parseJsonLossless } from './jsonl.ts';

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/**
 * Keys whose string values are kept when they look like a short token (no whitespace, no path,
 * no '@'). These carry type tags, ids, enums, model names and versions — never free text.
 */
export const KEEP_TOKEN_KEYS: ReadonlySet<string> = new Set([
  // record / content discriminators and enums
  'type',
  'subtype',
  'role',
  'kind',
  'status',
  'level',
  'operation',
  'phase',
  'mode',
  'permissionMode',
  'promptSource',
  'turnOrigin',
  'commandMode',
  'contextRendering',
  'renderedRole',
  'userType',
  'entrypoint',
  'decision',
  'source',
  'reasonType',
  'reasonCode',
  'grantScope',
  'ruleSource',
  'trigger',
  'stop_reason',
  'stopReason',
  'hookEvent',
  'hookName',
  'effort',
  'perTurnEffort',
  'reasoning_effort',
  'reasoning_summary',
  'thinkingDisplay',
  'display',
  'media_type',
  'mediaType',
  'service_tier',
  'speed',
  'inference_geo',
  'querySource',
  'requestShape',
  'copy',
  'ttl',
  'scope',
  'format',
  'syntax',
  'namespace',
  'collaboration_mode_kind',
  // Codex exec-result chunk ids (short random tokens)
  'chunk_id',
  'turn_trigger',
  'approval_policy',
  'approvals_reviewer',
  'personality',
  'history_mode',
  'multi_agent_version',
  'thread_source',
  'agent_role',
  'model_provider',
  'model_provider_id',
  'limit_id',
  'content_item_kinds',
  'platform',
  'shell',
  'betas',
  // models and versions
  'model',
  'requestedModel',
  'advisorModel',
  'resolvedModel',
  'version',
  'cli_version',
  // tool / agent names (MCP names are partially redacted, see redactToolName)
  'name',
  'tool_name',
  'tools',
  'toolsUsedDelta',
  'addedNames',
  'surfacedNames',
  'preCompactDiscoveredTools',
  'agentType',
  'attributionAgent',
  'subagent_type',
  // ids, hashes and timestamps (also matched by value pattern, listed for clarity)
  'id',
  'uuid',
  'parentUuid',
  'logicalParentUuid',
  'leafUuid',
  'sessionId',
  'session_id',
  'agentId',
  'promptId',
  'requestId',
  'requestRef',
  'serverClassifierRequest',
  'request',
  'sourceToolAssistantUUID',
  'toolUseID',
  'toolUseId',
  'tool_use_id',
  'messageId',
  'snapshotMessageId',
  'commandUuid',
  'deliveryId',
  'delivery_id',
  'source_uuid',
  'anchorUuid',
  'headUuid',
  'tailUuid',
  'allUuids',
  'uuids',
  'base',
  'tail',
  'digests',
  'hash',
  'shapeHash',
  'requestDigest',
  'backupFileName',
  'timestamp',
  'backupTime',
  'call_id',
  'response_id',
  'compaction_response_id',
  'message_id',
  'turn_id',
  'root_turn_id',
  'parent_turn_id',
  'first_turn_id',
  'last_started_turn_id',
  'thread_id',
  'agent_thread_id',
  'parent_thread_id',
  'forked_from_id',
  'window_id',
  'first_window_id',
  'previous_window_id',
  'comp_hash',
  'compaction_model_hash',
  'revision',
]);

/** Keys whose values are always redacted, even when they look like ids (account identifiers). */
export const ALWAYS_REDACT_KEYS: ReadonlySet<string> = new Set([
  'creator_user_id',
  'creator_account_id',
  'user_id',
  'userId',
  'userID',
  'account_id',
  'accountId',
  'accountUuid',
  'organizationUuid',
  'organization_id',
  'orgId',
  'chatgpt_account_id',
  'email',
  'emailAddress',
  'userEmail',
  'repository_url',
  'commit_hash',
  'signature',
  'encrypted_content',
  'api_key',
  'apiKey',
  'token',
  'access_token',
  'refresh_token',
  'authorization',
]);

/**
 * Agent-schema zones: structures whose shape the agent defines (Claude `toolUseResult` and its
 * file / patch metadata, file-history snapshots, classifier context, Codex rate limits, thread
 * settings, item_completed details, tool-output envelopes). Identifier-shaped keys and numbers
 * are kept; only string values are redacted.
 */
export const SCHEMA_ZONE_KEYS: ReadonlySet<string> = new Set([
  'toolUseResult',
  'structuredPatch',
  'bashEditDiff',
  'file',
  'snapshot',
  'context',
  'serverClassifierContext',
  'git_state',
  'permissions',
  'agents_md',
  'environments',
  'rate_limits',
  'thread_settings',
  'parsed_cmd',
  'changes',
  'output',
  'aggregated_output',
  'formatted_output',
  'stdout',
  'stderr',
  'function_call_output',
  'custom_tool_call_output',
]);

/**
 * User-content zones: shapes defined by users or their tools (custom tool inputs / arguments,
 * file contents, diffs, AskUserQuestion questions and answers) and any JSON embedded in free text.
 * Keys (except built-in tool parameters) and numbers are scrambled too.
 */
export const USER_ZONE_KEYS: ReadonlySet<string> = new Set([
  'input',
  'arguments',
  'wireToolInputs',
  'wireIngestContext',
  'questions',
  'answers',
  'originalFile',
  'unified_diff',
]);

/** Every key that opens a content zone (agent-schema or user). */
export const CONTENT_ZONE_KEYS: ReadonlySet<string> = new Set([
  ...SCHEMA_ZONE_KEYS,
  ...USER_ZONE_KEYS,
]);

/** Numbers under these keys are never scrambled (durations, exit codes, counts, offsets). */
export const KEEP_NUMBER_KEYS: ReadonlySet<string> = new Set([
  'exit_code',
  'exitCode',
  'durationMs',
  'duration_ms',
  'duration_seconds',
  'numLines',
  'totalLines',
  'startLine',
  'totalDurationMs',
  'totalTokens',
  'offset',
  'limit',
  'timeout',
]);

/**
 * Top-level keys of Claude Code's built-in tool results (`toolUseResult`), as seen in real
 * sessions (Agent, AskUserQuestion, Bash, Edit, Read, Write, SendMessage, Skill, ToolSearch,
 * SubagentHandback) plus the documented Grep / Glob / WebFetch / WebSearch / TodoWrite / Task
 * results. A `toolUseResult` is an agent-schema zone only when every top-level key is in this
 * list; MCP and other non-built-in tools store their own structured results there, which are
 * user content.
 */
export const BUILTIN_RESULT_KEYS: ReadonlySet<string> = new Set([
  // Bash
  'stdout',
  'stderr',
  'interrupted',
  'isImage',
  'noOutputExpected',
  'backgroundTaskId',
  'bashEditDiff',
  'gitOperation',
  'persistedOutputPath',
  'persistedOutputSize',
  'returnCodeInterpretation',
  'staleReadFileStateHint',
  'subagentCapApplied',
  'timedOutAfterMs',
  // Read / Edit / Write
  'type',
  'file',
  'filePath',
  'content',
  'structuredPatch',
  'originalFile',
  'oldString',
  'newString',
  'replaceAll',
  'userModified',
  'contentNotInModelContext',
  // Grep / Glob
  'mode',
  'filenames',
  'numFiles',
  'numLines',
  'numMatches',
  'appliedLimit',
  'appliedOffset',
  'durationMs',
  'truncated',
  // Agent / Task
  'agentId',
  'agentType',
  'status',
  'prompt',
  'description',
  'isAsync',
  'outputFile',
  'canContinueAgent',
  'canReadOutputFile',
  'resolvedModel',
  'totalDurationMs',
  'totalTokens',
  'totalToolUseCount',
  'usage',
  // AskUserQuestion (questions / answers stay user zones)
  'questions',
  'answers',
  'annotations',
  // SendMessage / SubagentHandback / Skill / ToolSearch
  'message',
  'pin',
  'resumedAgentId',
  'revivedAgentId',
  'success',
  'commandName',
  'matches',
  'query',
  'total_deferred_tools',
  // WebFetch / WebSearch / TodoWrite
  'bytes',
  'code',
  'codeText',
  'result',
  'url',
  'results',
  'durationSeconds',
  'oldTodos',
  'newTodos',
]);

/** Whether a `toolUseResult` value has the shape of a built-in tool result. */
export function isBuiltinToolResult(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((k) => BUILTIN_RESULT_KEYS.has(k));
}

/** Keys of a tool-output envelope (`{"output": …, "metadata": {…}}`) printed by the agent. */
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'output',
  'metadata',
  'success',
  'error',
  'exit_code',
  'duration_seconds',
]);

/** Keys of Codex's exec / write_stdin result (`{chunk_id, wall_time_seconds, …, output}`). */
const EXEC_RESULT_KEYS: ReadonlySet<string> = new Set([
  'chunk_id',
  'wall_time_seconds',
  'exit_code',
  'original_token_count',
  'session_id',
  'output',
]);

/** Keys of a code-mode wrapper around an exec result (`{i?, status, value: {…}}`). */
const EXEC_WRAPPER_KEYS: ReadonlySet<string> = new Set(['i', 'status', 'value']);

const onlyKeys = (o: Record<string, unknown>, keys: ReadonlySet<string>): boolean =>
  Object.keys(o).length > 0 && Object.keys(o).every((k) => keys.has(k));

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** An exec result printed by Codex: a string `output` plus `chunk_id` and `wall_time_seconds`. */
function isExecResult(v: unknown): boolean {
  return (
    isObject(v) &&
    onlyKeys(v, EXEC_RESULT_KEYS) &&
    typeof v.output === 'string' &&
    'chunk_id' in v &&
    'wall_time_seconds' in v
  );
}

/**
 * Whether JSON embedded in a string (under `key`) is an agent-printed envelope rather than user
 * content. Detection is strict so user JSON that happens to use the same keys is not trusted:
 * - tool-output envelope under `output`: envelope keys only, and `metadata` or a string `output`;
 * - Codex exec result (any key, e.g. `output[].text`), or a `{i?, status, value}` wrapper of one.
 */
export function isAgentEnvelope(parsed: unknown, key: string | undefined): boolean {
  if (!isObject(parsed)) return false;
  if (
    key === 'output' &&
    onlyKeys(parsed, ENVELOPE_KEYS) &&
    ('metadata' in parsed || typeof parsed.output === 'string')
  ) {
    return true;
  }
  if (isExecResult(parsed)) return true;
  return onlyKeys(parsed, EXEC_WRAPPER_KEYS) && isExecResult(parsed.value);
}

/**
 * Zones while walking: `schema` (agent-defined: keep keys and numbers, redact strings), `user`
 * (scramble keys and numbers too) and `definition` (tool definitions' `input_schema` /
 * `parameters`: like `schema`, and user-zone keys inside do not switch to `user`, because there
 * they are property names of the agent's tool schema).
 */
export type Zone = 'none' | 'schema' | 'user' | 'definition';

/** Keys whose subtree is a tool definition's parameter schema. */
const DEFINITION_KEYS: ReadonlySet<string> = new Set(['input_schema', 'inputSchema']);

/**
 * Field names kept inside content zones: structural tags and the parameter names of the agents'
 * public built-in tools. Every other key inside a content zone is scrambled.
 */
export const CONTENT_ZONE_KEEP_KEYS: ReadonlySet<string> = new Set([
  // SendMessage / Read parameters
  'to',
  'summary',
  'allow_large',
  'type',
  'status',
  'id',
  'name',
  'text',
  'content',
  'is_error',
  'isError',
  'exit_code',
  'exitCode',
  'stdout',
  'stderr',
  'output',
  'interrupted',
  'isImage',
  // Claude Code built-in tool parameters
  'command',
  'description',
  'timeout',
  'run_in_background',
  'file_path',
  'path',
  'pattern',
  'glob',
  'offset',
  'limit',
  'old_string',
  'new_string',
  'replace_all',
  'prompt',
  'subagent_type',
  'url',
  'query',
  'todos',
  'activeForm',
  // Codex built-in tool parameters
  'cmd',
  'workdir',
  'task_name',
  'message',
  'target',
]);

/** Keys whose values get a canonical, non-length-preserving placeholder. */
const CANONICAL_KEYS: Readonly<Record<string, CanonicalKind>> = {
  email: 'email',
  emailAddress: 'email',
  userEmail: 'email',
  repository_url: 'repourl',
  remote: 'remote',
  host: 'host',
  hostname: 'host',
};

export type CanonicalKind =
  | 'email'
  | 'host'
  | 'remote'
  | 'repourl'
  | 'user'
  | 'project'
  | 'name'
  | 'scheme';

/** Enum-like keys that are kept (as short tokens) even inside content zones. */
export const CONTENT_ZONE_TOKEN_KEYS: ReadonlySet<string> = new Set(['type', 'status', 'chunk_id']);

/** URL schemes kept verbatim; any other scheme (`vless://`, …) gets a `scheme-N` placeholder. */
const KEEP_URL_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'file',
  'ws',
  'wss',
  'ssh',
  'git',
  'ftp',
  'data',
  'mailto',
]);

/** Path segments that identify nothing about the user and help keep paths recognisable. */
const KEEP_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '',
  '.',
  '..',
  '~',
  'Users',
  'home',
  'private',
  'tmp',
  'var',
  'opt',
  'usr',
  'bin',
  'etc',
  'root',
  '.claude',
  '.codex',
  'projects',
  'sessions',
  'archived_sessions',
  'subagents',
  'tool-results',
  'file:',
  'http:',
  'https:',
]);

/** Harness markup kept verbatim inside otherwise redacted text (adapters key off these). */
const KEEP_TAGS: ReadonlySet<string> = new Set([
  'system-reminder',
  'command-name',
  'command-message',
  'command-args',
  'command-contents',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'task-notification',
  'task-id',
  'tool-use-id',
  'output-file',
  'status',
  'summary',
  'result',
  'usage',
  'agent-message',
  'user-prompt-submit-hook',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'tool_use_error',
  'persisted-output',
  'environment_context',
  'user_instructions',
  'user_shell_command',
  'turn_aborted',
  'subagent_notification',
  'multi_agent_role',
  'skill',
  'collaboration_mode',
  'filesystem',
  'workspace_roots',
]);

/** Whole strings that are fixed harness messages, kept verbatim. */
const KEEP_PHRASES: ReadonlySet<string> = new Set([
  'Conversation compacted',
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
  'No response requested.',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_ID_RE =
  /^(?:toolu|srvtoolu|msg|req|call|resp|rs|fc|fco|ctc|ctco|amsg|at|retained|exec|item)[_-][A-Za-z0-9_-]{8,}$/;
const HEX_RE = /^([0-9a-f]{16,128})(?:@v\d+)?$/i;
const DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** Short token without path separators, whitespace or '@'. */
const TOKEN_RE = /^[A-Za-z0-9_.:+-]{1,80}$/;
const MEDIA_TYPE_RE = /^[a-z]+\/[a-z0-9.+-]+$/;
const MEDIA_TYPE_KEYS: ReadonlySet<string> = new Set(['media_type', 'mediaType', 'type']);
const SECRET_RE =
  /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
/** Harness tags, git remotes, e-mails and URL hosts inside free text. */
const SPECIAL_RE =
  /<\/?([a-z][a-z0-9_-]{0,40})(?=[\s>/])|git@([A-Za-z0-9.-]+):|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:?#'"`<>()[\]{}]+)/g;
const MCP_NAME_RE = /mcp__[A-Za-z0-9_-]+/g;
const BARE_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function isHexId(value: string): boolean {
  const m = HEX_RE.exec(value);
  if (!m) return false;
  const core = m[1] as string;
  return /[a-f]/i.test(core) || core.length >= 32;
}

export function isIdLike(value: string): boolean {
  return UUID_RE.test(value) || PREFIXED_ID_RE.test(value) || isHexId(value) || DATE_RE.test(value);
}

export function looksSecret(value: string): boolean {
  return SECRET_RE.test(value);
}

/** Keep-candidate check for allow-listed keys (see KEEP_TOKEN_KEYS). */
export function isKeepableToken(value: string, key?: string): boolean {
  if (key !== undefined && MEDIA_TYPE_KEYS.has(key) && MEDIA_TYPE_RE.test(value)) return true;
  return TOKEN_RE.test(value) && !value.startsWith('.') && !looksSecret(value);
}

/** True when the string has no letters or digits, i.e. scrambling cannot change it. */
export function isInert(value: string): boolean {
  return !/[\p{L}\p{N}\p{M}]/u.test(value);
}

// ---------------------------------------------------------------------------
// Deterministic same-shape placeholders
// ---------------------------------------------------------------------------

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGIT = '0123456789';

/** Small deterministic PRNG (sfc32) seeded from a 16-byte digest. */
function prng(seed: Buffer): () => number {
  let a = seed.readUInt32LE(0);
  let b = seed.readUInt32LE(4);
  let c = seed.readUInt32LE(8);
  let d = seed.readUInt32LE(12);
  return () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    const t = (a + b + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

function pick(chars: string, rnd: () => number): string {
  return chars[Math.floor(rnd() * chars.length)] as string;
}

/** A replacement code point with the same UTF-8 width (and therefore the same UTF-16 width). */
/** Frequent Chinese function characters (same list as audit.ts CJK_FREQUENT). */
const CJK_FUNCTION_CHARS: ReadonlySet<string> = new Set([
  ...'的了是在我你这有个不人一们和就到要会也说上他们对',
]);

function replacementFor(cp: number, rnd: () => number): string {
  if (cp >= 0x30 && cp <= 0x39) return pick(DIGIT, rnd);
  if (cp >= 0x41 && cp <= 0x5a) return pick(UPPER, rnd);
  if (cp >= 0x61 && cp <= 0x7a) return pick(LOWER, rnd);
  if (cp < 0x80) return pick(LOWER, rnd);
  if (cp < 0x800) return String.fromCodePoint(0x430 + Math.floor(rnd() * 32)); // Cyrillic а-я
  if (cp < 0x10000) {
    // CJK, avoiding the most frequent function characters, so placeholders never look like
    // real Chinese to the prose detector (audit.ts CJK_FREQUENT).
    let c = String.fromCodePoint(0x4e00 + Math.floor(rnd() * 0x5000));
    while (CJK_FUNCTION_CHARS.has(c)) c = String.fromCodePoint(0x4e00 + Math.floor(rnd() * 0x5000));
    return c;
  }
  return String.fromCodePoint(0x20000 + Math.floor(rnd() * 0xa000)); // CJK Ext. B
}

const KEEP_CHAR_RE = /[\p{P}\p{S}\p{Z}\p{Cc}\s]/u;

/** Turns any salt input (hex, passphrase, bytes) into 32 key bytes. */
export function saltFrom(input: string | Uint8Array): Buffer {
  if (typeof input !== 'string') return Buffer.from(input);
  if (/^[0-9a-f]{64}$/i.test(input)) return Buffer.from(input, 'hex');
  return createHash('sha256').update(input, 'utf8').digest();
}

export interface RedactStats {
  stringsSeen: number;
  stringsKept: number;
  stringsRedacted: number;
  keysRedacted: number;
  numbersScrambled: number;
  canonical: number;
  embeddedJson: number;
  paths: number;
}

export class FixtureRedactor {
  readonly stats: RedactStats = {
    stringsSeen: 0,
    stringsKept: 0,
    stringsRedacted: 0,
    keysRedacted: 0,
    numbersScrambled: 0,
    canonical: 0,
    embeddedJson: 0,
    paths: 0,
  };
  /**
   * Output strings whose length legitimately differs from the input (re-serialised embedded
   * JSON, canonical placeholders). Shape verification only tolerates length changes for these.
   */
  readonly lengthChanged: Set<string> = new Set();
  readonly #salt: Buffer;
  readonly #cache = new Map<string, string>();
  readonly #canon = new Map<CanonicalKind, Map<string, string>>();

  #names: RegExp | null = null;

  constructor(salt: Uint8Array | string = randomBytes(32)) {
    this.#salt = saltFrom(salt);
  }

  /**
   * Personal names (e.g. the git `user.name`) that get a canonical `User N` placeholder wherever
   * they appear in free text, instead of a same-shape scramble that keeps their length pattern.
   */
  addNames(names: Iterable<string>): void {
    const list = [...names].map((x) => x.trim()).filter((x) => x.length >= 3);
    if (list.length === 0) return;
    const escaped = list
      .sort((a, b) => b.length - a.length)
      .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    this.#names = new RegExp(
      `(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})(?![\\p{L}\\p{N}])`,
      'giu',
    );
  }

  #rnd(domain: string, text: string): () => number {
    return prng(createHmac('sha256', this.#salt).update(`${domain}\u0000${text}`).digest());
  }

  /** Same-shape placeholder: letters/digits replaced, whitespace and punctuation kept. */
  scramble(text: string, domain = 't'): string {
    const cacheKey = `${domain}\u0000${text}`;
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) return cached;
    // Re-draw when the placeholder happens to equal the input (likely for 1–2 character
    // strings), so no scrambled value ever survives verbatim.
    let out = text;
    for (let attempt = 0; attempt < 16 && out === text; attempt++) {
      const rnd = this.#rnd(attempt === 0 ? domain : `${domain}#${attempt}`, text);
      out = '';
      for (const ch of text) {
        out += KEEP_CHAR_RE.test(ch) ? ch : replacementFor(ch.codePointAt(0) as number, rnd);
      }
    }
    this.#cache.set(cacheKey, out);
    return out;
  }

  /**
   * Same type, same number of characters, same sign / decimal point; deterministic per value.
   * Returns a `LexNum` when the scrambled text would not survive a number round trip.
   */
  scrambleNumber(n: number | LexNum): number | LexNum {
    const src = typeof n === 'number' ? String(n) : n.source;
    if (typeof n === 'number' && (!Number.isFinite(n) || n === 0)) return n;
    if (!/[1-9]/.test(src)) return n;
    const mantissaEnd = src.search(/e/i);
    const mant = mantissaEnd < 0 ? src : src.slice(0, mantissaEnd);
    const rest = mantissaEnd < 0 ? '' : src.slice(mantissaEnd);
    let out = mant;
    for (let attempt = 0; attempt < 16 && out === mant; attempt++) {
      const rnd = this.#rnd(attempt === 0 ? 'num' : `num#${attempt}`, src);
      let first = true;
      out = '';
      for (const ch of mant) {
        if (ch >= '0' && ch <= '9') {
          // Keep a leading zero (0.x); otherwise use 1-9 so no leading/trailing zero appears
          // and the printed form keeps its exact length.
          out += first && ch === '0' ? '0' : pick('123456789', rnd);
          first = false;
        } else out += ch;
      }
    }
    const text = out + rest;
    const v = Number(text);
    if (!Number.isFinite(v)) return n;
    this.stats.numbersScrambled++;
    return String(v) === text ? v : new LexNum(text);
  }

  /** Canonical placeholder (`user1@example.com`, `host-1.example`, `owner-1/repo-1`, …). */
  canonical(kind: CanonicalKind, value: string): string {
    let map = this.#canon.get(kind);
    if (!map) {
      map = new Map();
      this.#canon.set(kind, map);
    }
    // E-mail addresses and host names are case-insensitive: one placeholder per address.
    const k = kind === 'email' || kind === 'host' ? value.toLowerCase() : value;
    let out = map.get(k);
    if (out === undefined) {
      const n = map.size + 1;
      switch (kind) {
        case 'email':
          out = `user${n}@example.com`;
          break;
        case 'host':
          out = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(value) ? value : `host-${n}.example`;
          break;
        case 'remote':
          out = `owner-${n}/repo-${n}`;
          break;
        case 'repourl': {
          const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)[:/]/i.exec(value);
          out = `https://${this.canonical('host', m?.[1] ?? value)}/${this.canonical('remote', value)}.git`;
          break;
        }
        case 'user':
          out = `user${n}`;
          break;
        case 'project':
          out = `project-${n}`;
          break;
        case 'name':
          out = `User ${n}`;
          break;
        case 'scheme':
          out = `scheme-${n}`;
          break;
      }
      map.set(k, out);
    }
    this.stats.canonical++;
    if (out.length !== value.length) this.lengthChanged.add(out);
    return out;
  }

  /**
   * Free text: keeps known harness tags and phrases, canonicalises e-mails, URL hosts and git
   * remotes, scrambles everything else.
   */
  redactText(text: string): string {
    if (text.length === 0) return text;
    if (KEEP_PHRASES.has(text)) return text;
    return this.#redactTextPart(text);
  }

  /** Scrambles plain text, giving configured personal names their canonical placeholder. */
  #scrambleText(text: string): string {
    if (!this.#names || text.length === 0) return this.scramble(text);
    let out = '';
    let last = 0;
    for (const m of text.matchAll(this.#names)) {
      const start = m.index as number;
      out += this.scramble(text.slice(last, start));
      out += this.canonical('name', m[0].toLowerCase());
      last = start + m[0].length;
    }
    return last === 0 ? this.scramble(text) : out + this.scramble(text.slice(last));
  }

  #redactTextPart(text: string): string {
    if (text.length === 0) return text;
    let out = '';
    let last = 0;
    for (const m of text.matchAll(SPECIAL_RE)) {
      const start = m.index as number;
      let replacement: string;
      if (m[1] !== undefined) {
        if (!KEEP_TAGS.has(m[1])) continue;
        replacement = m[0];
      } else if (m[2] !== undefined) {
        replacement = `git@${this.canonical('host', m[2])}:`;
      } else if (m[3] !== undefined) {
        replacement = `${this.#redactScheme(m[3].slice(0, -3))}://${this.canonical('host', m[4] as string)}`;
      } else {
        replacement = this.canonical('email', m[0]);
      }
      out += this.#scrambleText(text.slice(last, start));
      out += replacement;
      last = start + m[0].length;
    }
    out += this.#scrambleText(text.slice(last));
    if (out.length !== text.length) this.lengthChanged.add(out);
    return out;
  }

  /** Keeps well-known URL schemes; others are private-ish (`vless`, custom apps) → `scheme-N`. */
  #redactScheme(scheme: string): string {
    return KEEP_URL_SCHEMES.has(scheme.toLowerCase()) ? scheme : this.canonical('scheme', scheme);
  }

  /**
   * Paths and URLs: each segment scrambled independently so shared prefixes stay shared; the
   * user directory, Claude project directories and URL hosts get canonical names.
   */
  redactPath(value: string): string {
    this.stats.paths++;
    const parts = value.split('/');
    let changed = false;
    const isUrl =
      /^[a-z][a-z0-9+.-]*:$/i.test(parts[0] ?? '') && parts[1] === '' && parts.length > 2;
    const out = parts
      .map((seg, i) => {
        const prev = parts[i - 1];
        if (isUrl && i === 0) {
          const scheme = this.#redactScheme(seg.slice(0, -1));
          if (`${scheme}:` !== seg) changed = true;
          return `${scheme}:`;
        }
        if (isUrl && i === 2 && seg !== '') {
          changed = true;
          return this.canonical('host', seg);
        }
        if (KEEP_PATH_SEGMENTS.has(seg)) return seg;
        if (seg.includes('@') && /^[^@]+@[^@]+\.[a-z]{2,}$/i.test(seg)) {
          changed = true;
          return this.canonical('email', seg);
        }
        if ((prev === 'Users' || prev === 'home') && (i === 2 || isUrl)) {
          changed = true;
          return this.canonical('user', seg);
        }
        if (prev === 'projects' && seg.startsWith('-')) {
          changed = true;
          return this.canonical('project', seg);
        }
        const isLast = i === parts.length - 1;
        const dot = seg.lastIndexOf('.');
        if (isLast && dot > 0) {
          const ext = seg.slice(dot + 1);
          if (/^[A-Za-z0-9]{1,5}$/.test(ext))
            return `${this.scramble(seg.slice(0, dot), 'p')}.${ext}`;
        }
        return this.scramble(seg, 'p');
      })
      .join('/');
    if (changed && out.length !== value.length) this.lengthChanged.add(out);
    return out;
  }

  /**
   * `mcp__server__tool` names (MCP server names can be private): keeps the `mcp__` marker and
   * `__` separators, scrambles the server and tool names, leaves the rest of the token as is.
   */
  redactToolName(value: string): string {
    return value.replace(
      MCP_NAME_RE,
      (m) =>
        `mcp__${m
          .slice(5)
          .split('__')
          .map((p) => this.scramble(p, 'n'))
          .join('__')}`,
    );
  }

  #redactLeafString(value: string, key?: string): string {
    if (/^[[{]/.test(value) && /[\]}]\s*$/.test(value)) {
      try {
        const parsed: unknown = parseJsonLossless(value);
        if (parsed !== null && typeof parsed === 'object') {
          this.stats.embeddedJson++;
          // An agent's tool-output envelope keeps its schema; anything else printed as JSON
          // (by a user tool, `gh api`, …) is user content.
          const envelope = isAgentEnvelope(parsed, key);
          const out = JSON.stringify(this.#walk(parsed, [], envelope ? 'schema' : 'user'));
          if (out.length !== value.length) this.lengthChanged.add(out);
          return out;
        }
      } catch {
        // not JSON; fall through
      }
    }
    if (!/\s/.test(value) && value.includes('/')) return this.redactPath(value);
    return this.redactText(value);
  }

  redactString(value: string, key: string | undefined, inContentZone: boolean): string {
    this.stats.stringsSeen++;
    const keep = (): string => {
      this.stats.stringsKept++;
      return value;
    };
    if (value.length === 0) return keep();
    const canonicalKind = key !== undefined ? CANONICAL_KEYS[key] : undefined;
    if (canonicalKind) {
      this.stats.stringsRedacted++;
      // An e-mail field may hold a whole sentence around the address (Claude's
      // session_context.userEmail); canonicalise the address inside it, so the same address
      // gets the same placeholder whether it appears bare or in text.
      if (canonicalKind === 'email' && !BARE_EMAIL_RE.test(value)) return this.redactText(value);
      return this.canonical(canonicalKind, value);
    }
    const alwaysRedact = key !== undefined && ALWAYS_REDACT_KEYS.has(key);
    if (!alwaysRedact && !looksSecret(value)) {
      if (isIdLike(value)) return keep();
      const allowListed =
        key !== undefined &&
        (CONTENT_ZONE_TOKEN_KEYS.has(key) || (!inContentZone && KEEP_TOKEN_KEYS.has(key)));
      if (allowListed) {
        if (value.includes('mcp__') && TOKEN_RE.test(value)) {
          this.stats.stringsRedacted++;
          return this.redactToolName(value);
        }
        if (isKeepableToken(value, key)) return keep();
      }
    }
    this.stats.stringsRedacted++;
    return alwaysRedact ? this.scramble(value, 'a') : this.#redactLeafString(value, key);
  }

  redactKey(key: string, inContentZone = false): string {
    if (isIdLike(key)) return key;
    const identifier =
      /^[A-Za-z_$][\w$.-]{0,63}$/.test(key) && !key.includes('mcp__') && !looksSecret(key);
    if (identifier && (!inContentZone || CONTENT_ZONE_KEEP_KEYS.has(key))) return key;
    this.stats.keysRedacted++;
    if (/^[\w$.-]+$/.test(key) && key.includes('mcp__')) return this.redactToolName(key);
    if (identifier) return this.scramble(key, 'k');
    return !/\s/.test(key) && key.includes('/') ? this.redactPath(key) : this.redactText(key);
  }

  #walk(value: unknown, path: string[], zone: Zone): unknown {
    const key = path.at(-1);
    if (typeof value === 'string') return this.redactString(value, key, zone !== 'none');
    if (typeof value === 'number' || value instanceof LexNum) {
      return zone === 'user' && !(key !== undefined && KEEP_NUMBER_KEYS.has(key))
        ? this.scrambleNumber(value)
        : value;
    }
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => this.#walk(v, path, zone));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const next: Zone =
        // A definition zone is only entered from agent structure, never from user content.
        zone !== 'user' && (zone === 'definition' || DEFINITION_KEYS.has(k))
          ? 'definition'
          : zone === 'user' || USER_ZONE_KEYS.has(k)
            ? 'user'
            : k === 'toolUseResult' &&
                typeof v === 'object' &&
                v !== null &&
                !isBuiltinToolResult(v)
              ? 'user'
              : zone === 'schema' || SCHEMA_ZONE_KEYS.has(k)
                ? 'schema'
                : 'none';
      out[this.redactKey(k, zone === 'user')] = this.#walk(v, [...path, k], next);
    }
    return out;
  }

  /** Redacts one parsed JSON record. */
  redactRecord<T>(record: T): T {
    return this.#walk(record, [], 'none') as T;
  }
}

// ---------------------------------------------------------------------------
// Verification helpers
// ---------------------------------------------------------------------------

export interface ShapeMismatch {
  path: string;
  reason: string;
}

export interface CompareOptions {
  /** Redacted strings allowed to differ in length (FixtureRedactor.lengthChanged). */
  lengthChanged?: ReadonlySet<string>;
}

/**
 * Compares an original and a redacted record: same key count, types, array lengths, booleans
 * and nulls; same string lengths (except strings in `lengthChanged`); numbers equal or, where
 * scrambled, with the same number of characters.
 */
export function compareShape(
  a: unknown,
  b: unknown,
  options: CompareOptions = {},
  path = '$',
  out: ShapeMismatch[] = [],
): ShapeMismatch[] {
  const lexA = a instanceof LexNum ? a.source : typeof a === 'number' ? String(a) : undefined;
  const lexB = b instanceof LexNum ? b.source : typeof b === 'number' ? String(b) : undefined;
  if (lexA !== undefined || lexB !== undefined) {
    if (lexA === undefined || lexB === undefined) out.push({ path, reason: 'type changed' });
    else if (lexA !== lexB && lexA.length !== lexB.length)
      out.push({ path, reason: 'number shape changed' });
    return out;
  }
  if (
    typeof a !== typeof b ||
    Array.isArray(a) !== Array.isArray(b) ||
    (a === null) !== (b === null)
  ) {
    out.push({ path, reason: 'type changed' });
    return out;
  }
  if (typeof a === 'string') {
    if (a.length !== (b as string).length && !options.lengthChanged?.has(b as string)) {
      out.push({ path, reason: 'string length changed' });
    }
    return out;
  }
  if (typeof a === 'number') {
    if (a !== b && String(a).length !== String(b).length) {
      out.push({ path, reason: 'number shape changed' });
    }
    return out;
  }
  if (a === null || typeof a !== 'object') {
    if (a !== b) out.push({ path, reason: 'scalar changed' });
    return out;
  }
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    if (a.length !== bb.length) {
      out.push({ path, reason: 'array length changed' });
      return out;
    }
    a.forEach((x, i) => {
      compareShape(x, bb[i], options, `${path}[${i}]`, out);
    });
    return out;
  }
  const ea = Object.entries(a as Record<string, unknown>);
  const eb = Object.entries(b as Record<string, unknown>);
  if (ea.length !== eb.length) out.push({ path, reason: 'key count changed' });
  ea.forEach(([k, v], i) => {
    const pair = eb[i];
    if (!pair) return;
    compareShape(v, pair[1], options, `${path}.${k}`, out);
  });
  return out;
}

/** Secret-shaped substrings (API keys, tokens, JWTs, private keys) found in `text`. */
export function findSecrets(text: string): string[] {
  return [...text.matchAll(new RegExp(SECRET_RE.source, 'g'))].map((m) => m[0]);
}

/**
 * Case-insensitive search for any sensitive needle; returns the needles found. Purely numeric
 * needles (e.g. account ids) only match as whole numbers, not inside longer digit runs.
 */
export function findLeaks(text: string, needles: Iterable<string>): string[] {
  const hay = text.toLowerCase();
  const found = new Set<string>();
  for (const n of needles) {
    if (/^\d+$/.test(n)) {
      if (n.length >= 5 && new RegExp(`(?<!\\d)${n}(?!\\d)`).test(text)) found.add(n);
    } else if (n.length >= 4 && hay.includes(n.toLowerCase())) found.add(n);
  }
  return [...found];
}
