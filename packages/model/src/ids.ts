/**
 * Deterministic identifiers.
 *
 * Session IDs (design.md §3.1):
 *   - `claude:<uuid>`                  a top-level Claude Code session
 *   - `claude:<uuid>/agent-<agentId>`  a Claude Code subagent transcript (subagents/agent-*.jsonl)
 *   - `codex:<uuid>`                   a Codex thread (sub-threads are ordinary codex sessions
 *                                      linked through `session_links`)
 *
 * Child-entity IDs are derived from the owning session and a per-session sequence number, so
 * re-ingesting the same source always yields the same keys (design.md §5.1).
 */

export type AgentKind = 'claude-code' | 'codex';

declare const sessionIdBrand: unique symbol;
/** A session identifier in one of the formats listed above. */
export type SessionId = string & { readonly [sessionIdBrand]: true };

export type ParsedSessionId =
  | { agent: 'claude-code'; nativeId: string; subagentId?: string }
  | { agent: 'codex'; nativeId: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const AGENT_PREFIX = { 'claude-code': 'claude', codex: 'codex' } as const;

export class InvalidIdError extends Error {
  override readonly name = 'InvalidIdError';
}

export function isNativeUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function assertUuid(value: string, what: string): string {
  if (!UUID_RE.test(value))
    throw new InvalidIdError(`${what} is not a UUID: ${JSON.stringify(value)}`);
  return value.toLowerCase();
}

export function claudeSessionId(uuid: string): SessionId {
  return `claude:${assertUuid(uuid, 'Claude session id')}` as SessionId;
}

export function claudeSubagentSessionId(parentUuid: string, agentId: string): SessionId {
  const id = agentId.startsWith('agent-') ? agentId.slice('agent-'.length) : agentId;
  if (!AGENT_ID_RE.test(id)) {
    throw new InvalidIdError(`Claude agent id is invalid: ${JSON.stringify(agentId)}`);
  }
  return `claude:${assertUuid(parentUuid, 'Claude session id')}/agent-${id}` as SessionId;
}

export function codexSessionId(uuid: string): SessionId {
  return `codex:${assertUuid(uuid, 'Codex session id')}` as SessionId;
}

export function sessionIdFor(agent: AgentKind, nativeId: string): SessionId {
  return agent === 'claude-code' ? claudeSessionId(nativeId) : codexSessionId(nativeId);
}

/** Parses a session id; returns `null` for anything that is not a well-formed session id. */
export function parseSessionId(value: string): ParsedSessionId | null {
  const colon = value.indexOf(':');
  if (colon < 0) return null;
  const prefix = value.slice(0, colon);
  const rest = value.slice(colon + 1);
  if (prefix === AGENT_PREFIX.codex) {
    return UUID_RE.test(rest) ? { agent: 'codex', nativeId: rest.toLowerCase() } : null;
  }
  if (prefix !== AGENT_PREFIX['claude-code']) return null;
  const slash = rest.indexOf('/');
  if (slash < 0) {
    return UUID_RE.test(rest) ? { agent: 'claude-code', nativeId: rest.toLowerCase() } : null;
  }
  const uuid = rest.slice(0, slash);
  const sub = rest.slice(slash + 1);
  if (!UUID_RE.test(uuid) || !sub.startsWith('agent-')) return null;
  const agentId = sub.slice('agent-'.length);
  if (!AGENT_ID_RE.test(agentId)) return null;
  return { agent: 'claude-code', nativeId: uuid.toLowerCase(), subagentId: agentId };
}

/** True only for a session id in canonical form (lower-case UUID, exact prefix). */
export function isSessionId(value: string): value is SessionId {
  const parsed = parseSessionId(value);
  return parsed !== null && formatSessionId(parsed) === value;
}

/** Normalises and validates an untrusted string (e.g. a URL parameter). */
export function toSessionId(value: string): SessionId {
  const parsed = parseSessionId(value);
  if (!parsed) throw new InvalidIdError(`Not a session id: ${JSON.stringify(value)}`);
  return formatSessionId(parsed);
}

export function formatSessionId(parsed: ParsedSessionId): SessionId {
  if (parsed.agent === 'codex') return codexSessionId(parsed.nativeId);
  return parsed.subagentId === undefined
    ? claudeSessionId(parsed.nativeId)
    : claudeSubagentSessionId(parsed.nativeId, parsed.subagentId);
}

export function agentOf(id: SessionId): AgentKind {
  return id.startsWith('codex:') ? 'codex' : 'claude-code';
}

/**
 * The file-level root implied by the id itself. For Claude subagents this is the owning
 * transcript; Codex sub-threads are separate ids, so their root comes from `session_links`.
 */
export function fileRootSessionId(id: SessionId): SessionId {
  const parsed = parseSessionId(id);
  if (!parsed) throw new InvalidIdError(`Not a session id: ${JSON.stringify(id)}`);
  return parsed.agent === 'claude-code' ? claudeSessionId(parsed.nativeId) : id;
}

// ---------------------------------------------------------------------------
// Child entities: `<sessionId>#<kind><seq>`
// ---------------------------------------------------------------------------

export type EntityKind = 'turn' | 'step' | 'block' | 'tool' | 'compaction' | 'ctx';

const ENTITY_TAG: Record<EntityKind, string> = {
  turn: 't',
  step: 's',
  block: 'b',
  tool: 'c',
  compaction: 'k',
  ctx: 'x',
};
const TAG_ENTITY = Object.fromEntries(
  Object.entries(ENTITY_TAG).map(([kind, tag]) => [tag, kind as EntityKind]),
) as Record<string, EntityKind>;

declare const entityIdBrand: unique symbol;
export type EntityId<K extends EntityKind = EntityKind> = string & {
  readonly [entityIdBrand]: K;
};
export type TurnId = EntityId<'turn'>;
export type StepId = EntityId<'step'>;
export type CompactionId = EntityId<'compaction'>;

export interface ParsedEntityId<K extends EntityKind = EntityKind> {
  sessionId: SessionId;
  kind: K;
  seq: number;
}

export function entityId<K extends EntityKind>(
  sessionId: SessionId,
  kind: K,
  seq: number,
): EntityId<K> {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new InvalidIdError(`Sequence number must be a non-negative integer: ${seq}`);
  }
  return `${sessionId}#${ENTITY_TAG[kind]}${seq}` as EntityId<K>;
}

export const turnId = (sessionId: SessionId, seq: number): TurnId =>
  entityId(sessionId, 'turn', seq);
export const stepId = (sessionId: SessionId, seq: number): StepId =>
  entityId(sessionId, 'step', seq);
export const compactionId = (sessionId: SessionId, seq: number): CompactionId =>
  entityId(sessionId, 'compaction', seq);

export function parseEntityId(value: string): ParsedEntityId | null {
  const hash = value.lastIndexOf('#');
  if (hash < 0) return null;
  const session = parseSessionId(value.slice(0, hash));
  const m = /^([a-z])(0|[1-9][0-9]*)$/.exec(value.slice(hash + 1));
  if (!session || !m) return null;
  const kind = TAG_ENTITY[m[1] as string];
  const seq = Number(m[2]);
  if (!kind || !Number.isSafeInteger(seq)) return null;
  return { sessionId: formatSessionId(session), kind, seq };
}

export function parseEntityIdOf<K extends EntityKind>(
  value: string,
  kind: K,
): ParsedEntityId<K> | null {
  const parsed = parseEntityId(value);
  return parsed && parsed.kind === kind ? (parsed as ParsedEntityId<K>) : null;
}
