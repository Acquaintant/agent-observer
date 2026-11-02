import { describe, expect, it } from 'vitest';
import { auditKept, findProse, looksLikeProse, scanSecrets } from '../lib/audit.ts';
import { FixtureRedactor } from '../lib/redact.ts';

describe('auditKept', () => {
  it('flags large numbers kept inside content zones under unknown keys', () => {
    const rec = {
      toolUseResult: { stdout: 'x', file: { owner_id: 98765432, originalSize: 147966 } },
    };
    const v = auditKept(rec, rec).filter((x) => x.masked.startsWith('<number'));
    expect(v.map((x) => x.path)).toEqual(['$.toolUseResult.file.owner_id']);
    expect(v[0]?.masked).toBe('<number 8 digits>');
    // Outside content zones, durations and short numbers: not flagged.
    expect(
      auditKept({ usage: { input_tokens: 1234567 } }, { usage: { input_tokens: 1234567 } }),
    ).toEqual([]);
    const small = { toolUseResult: { durationMs: 1234567, n: 12345 } };
    expect(auditKept(small, small)).toEqual([]);
  });

  it('passes the real redactor output', () => {
    const rec = {
      type: 'user',
      uuid: '10728c89-4f47-4eec-b35f-9288f7b057c1',
      message: { role: 'user', content: 'please deploy the app' },
      toolUseResult: { status: 'completed', stdout: 'ok done' },
    };
    expect(auditKept(rec, new FixtureRedactor('t').redactRecord(rec))).toEqual([]);
  });

  it('flags plain text that survived (e.g. a disabled short-text redaction)', () => {
    const rec = {
      message: { content: 'deploy it' },
      name: 'my secret project',
      toolUseResult: { status: 'x y' },
    };
    const broken = structuredClone(rec);
    const v = auditKept(rec, broken).map((x) => x.path);
    expect(v).toEqual(['$.message.content', '$.name', '$.toolUseResult.status']);
  });

  it('flags kept non-identifier keys and kept text inside embedded JSON', () => {
    const rec = { a: { 'what is this?': 1 }, output: '{"note":"real words here"}' };
    const v = auditKept(rec, structuredClone(rec)).map((x) => x.path);
    expect(v).toContain('$.a.<key>');
    expect(v).toContain('$.output<json>.note');
  });

  it('allows tokens under keep-listed keys but not inside content zones', () => {
    const rec = { model: 'gpt-6', input: { model: 'gpt-6' } };
    expect(auditKept(rec, structuredClone(rec)).map((x) => x.path)).toEqual(['$.input.model']);
  });
});

describe('scanSecrets', () => {
  it('finds common secret prefixes at token boundaries only', () => {
    expect(scanSecrets('x sk-ant-api03-ABCDEFGHIJKLMNOP y')).toHaveLength(1);
    expect(scanSecrets('ghp_ABCDEFGHIJKLMNOPQRST')).toHaveLength(1);
    expect(scanSecrets('<task-notification> and desk-abcdefghijklmnopqrstu')).toEqual([]);
    expect(scanSecrets('-----BEGIN RSA PRIVATE KEY-----')).toHaveLength(1);
  });
});

describe('prose detector', () => {
  it('recognises real English and Chinese but not placeholders', () => {
    expect(
      looksLikeProse('Now I will read the file and then you can check that the tests pass.'),
    ).toBe(true);
    expect(
      looksLikeProse(
        '这个技能的目标是炼化吸收文章，并进行总结，我们在做的是一个阅读炼化的技能，你可以看看',
      ),
    ).toBe(true);
    const red = new FixtureRedactor('t');
    expect(
      looksLikeProse(
        red.redactText('Now I will read the file and then you can check that the tests pass.'),
      ),
    ).toBe(false);
    expect(findProse({ a: { b: 'short' } })).toEqual([]);
  });
});
