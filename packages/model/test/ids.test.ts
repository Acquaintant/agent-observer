import { describe, expect, it } from 'vitest';
import {
  agentOf,
  claudeSessionId,
  claudeSubagentSessionId,
  codexSessionId,
  compactionId,
  entityId,
  fileRootSessionId,
  InvalidIdError,
  isSessionId,
  parseEntityId,
  parseEntityIdOf,
  parseSessionId,
  type SessionId,
  sessionIdFor,
  stepId,
  toSessionId,
  turnId,
} from '../src/ids';

const CLAUDE = '84210e8c-5014-42d7-b8ea-af2a43bafdcd';
const CODEX = '01a157ee-e427-78f2-bcd2-496f9f45080c';

describe('session ids', () => {
  it('constructs the three documented formats', () => {
    expect(claudeSessionId(CLAUDE)).toBe(`claude:${CLAUDE}`);
    expect(codexSessionId(CODEX)).toBe(`codex:${CODEX}`);
    expect(claudeSubagentSessionId(CLAUDE, 'af0903e419966eaf4')).toBe(
      `claude:${CLAUDE}/agent-af0903e419966eaf4`,
    );
  });

  it('accepts an agent id with or without the agent- prefix', () => {
    expect(claudeSubagentSessionId(CLAUDE, 'agent-abc')).toBe(`claude:${CLAUDE}/agent-abc`);
  });

  it('lower-cases UUIDs so ids are canonical', () => {
    expect(claudeSessionId(CLAUDE.toUpperCase())).toBe(`claude:${CLAUDE}`);
  });

  it('rejects malformed native ids', () => {
    expect(() => claudeSessionId('not-a-uuid')).toThrow(InvalidIdError);
    expect(() => codexSessionId('')).toThrow(InvalidIdError);
    expect(() => claudeSubagentSessionId(CLAUDE, 'bad/id')).toThrow(InvalidIdError);
    expect(() => claudeSubagentSessionId(CLAUDE, '')).toThrow(InvalidIdError);
  });

  it('round-trips through parseSessionId', () => {
    const ids = [
      claudeSessionId(CLAUDE),
      codexSessionId(CODEX),
      claudeSubagentSessionId(CLAUDE, 'a1b2'),
    ];
    for (const id of ids) {
      const parsed = parseSessionId(id);
      expect(parsed).not.toBeNull();
      expect(toSessionId(id)).toBe(id);
    }
    expect(parseSessionId(`claude:${CLAUDE}/agent-a1b2`)).toEqual({
      agent: 'claude-code',
      nativeId: CLAUDE,
      subagentId: 'a1b2',
    });
    expect(parseSessionId(`codex:${CODEX}`)).toEqual({ agent: 'codex', nativeId: CODEX });
  });

  it('returns null for anything else', () => {
    for (const bad of [
      '',
      CLAUDE,
      `claude:${CLAUDE}/`,
      `claude:${CLAUDE}/agent-`,
      `claude:${CLAUDE}/sub-x`,
      `codex:${CODEX}/agent-x`,
      `gemini:${CLAUDE}`,
      `claude:${CLAUDE}x`,
    ]) {
      expect(parseSessionId(bad), bad).toBeNull();
      expect(isSessionId(bad)).toBe(false);
    }
    expect(() => toSessionId('nope')).toThrow(InvalidIdError);
  });

  it('isSessionId accepts only the canonical form', () => {
    expect(isSessionId(`claude:${CLAUDE}`)).toBe(true);
    expect(isSessionId(`claude:${CLAUDE.toUpperCase()}`)).toBe(false);
    expect(toSessionId(`claude:${CLAUDE.toUpperCase()}`)).toBe(`claude:${CLAUDE}`);
  });

  it('derives the agent and the file-level root', () => {
    const sub = claudeSubagentSessionId(CLAUDE, 'x1');
    expect(agentOf(sub)).toBe('claude-code');
    expect(agentOf(codexSessionId(CODEX))).toBe('codex');
    expect(fileRootSessionId(sub)).toBe(claudeSessionId(CLAUDE));
    expect(fileRootSessionId(codexSessionId(CODEX))).toBe(codexSessionId(CODEX));
    expect(sessionIdFor('codex', CODEX)).toBe(codexSessionId(CODEX));
    expect(sessionIdFor('claude-code', CLAUDE)).toBe(claudeSessionId(CLAUDE));
  });
});

describe('entity ids', () => {
  const sid = claudeSubagentSessionId(CLAUDE, 'x1');

  it('formats and parses child entity ids', () => {
    expect(turnId(sid, 3)).toBe(`${sid}#t3`);
    expect(stepId(sid, 0)).toBe(`${sid}#s0`);
    expect(compactionId(sid, 12)).toBe(`${sid}#k12`);
    expect(parseEntityId(turnId(sid, 3))).toEqual({ sessionId: sid, kind: 'turn', seq: 3 });
    expect(parseEntityIdOf(stepId(sid, 7), 'step')).toEqual({
      sessionId: sid,
      kind: 'step',
      seq: 7,
    });
    expect(parseEntityIdOf(stepId(sid, 7), 'turn')).toBeNull();
  });

  it('is deterministic', () => {
    expect(entityId(sid, 'block', 5)).toBe(entityId(sid, 'block', 5));
  });

  it('rejects invalid sequence numbers and malformed strings', () => {
    expect(() => turnId(sid, -1)).toThrow(InvalidIdError);
    expect(() => turnId(sid, 1.5)).toThrow(InvalidIdError);
    for (const bad of [`${sid}`, `${sid}#`, `${sid}#t`, `${sid}#t01`, `${sid}#z1`, 'x#t1']) {
      expect(parseEntityId(bad), bad).toBeNull();
    }
  });

  it('keeps the brand at the type level', () => {
    const id: SessionId = claudeSessionId(CLAUDE);
    // @ts-expect-error a plain string is not a SessionId
    const plain: SessionId = 'claude:x';
    expect([id, plain]).toHaveLength(2);
  });
});
