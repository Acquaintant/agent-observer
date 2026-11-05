/** `privacy.extraValues` and account sources (design.md §6). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { accountSources, learnAccountValues } from '../src/account-sources';
import { createApp } from '../src/app';
import { ConfigError, parseConfig, resolveConfig } from '../src/config';
import { runDoctor } from '../src/doctor';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SECRET = 'someone.private@example.org';

describe('privacy.extraValues', () => {
  it('is validated', () => {
    expect(parseConfig(JSON.stringify({ privacy: { extraValues: [SECRET] } })).privacy).toEqual({
      extraValues: [SECRET],
    });
    expect(() => parseConfig(JSON.stringify({ privacy: { extraValues: 'x' } }))).toThrow(
      ConfigError,
    );
    expect(() => parseConfig(JSON.stringify({ privacy: { extraValues: ['ab'] } }))).toThrow(
      ConfigError,
    );
    expect(() => parseConfig(JSON.stringify({ privacy: { other: [] } }))).toThrow(ConfigError);
  });

  it('a JSON error reports only its position, never the text', () => {
    const secret = 'someone.private@example.org';
    for (const text of [
      `{"privacy": {"extraValues": ["${secret}", ]}}`,
      `{"privacy": {"extraValues": ["${secret}"\n  "x"]}}`,
      `{"privacy": {"extraValues": ["${secret}"`,
      `{"privacy": {"extraValues": ["${secret}"]}} ${secret}`,
    ]) {
      let msg = '';
      try {
        parseConfig(text, 'c.json');
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/^c\.json: invalid JSON/);
      for (const frag of [secret, 'private', 'example', '"x"', ']}'])
        expect(msg).not.toContain(frag);
    }
    expect(() => parseConfig('{"a": ]', 'c.json')).toThrow(/line 1 column 7 \(position 6\)/);
  });

  it('is learned through the account sources (atomic values too)', async () => {
    const cfg = resolveConfig({ privacy: { extraValues: [`mail ${SECRET} please`] } }, {}, '/h');
    const { values, counts } = await learnAccountValues(accountSources(cfg));
    expect(values).toContain(SECRET);
    expect(counts).toEqual({ 'config privacy.extraValues': 1, 'claude account source': 0 });
    const failing = await learnAccountValues(
      [{ name: 'broken', values: () => Promise.reject(new Error('no')) }, ...accountSources(cfg)],
      () => {},
    );
    expect(failing.values).toContain(SECRET);
  });

  it('masks every API response and is never served; doctor shows only the count', async () => {
    const storage = await createSqliteStorage({ path: ':memory:' });
    await storage.migrate();
    const ref = await storage.blobs.put(Buffer.from(`hello ${SECRET}`), 'text/plain');
    const app = createApp({
      query: storage.query,
      blobs: storage.blobs,
      status: () => ({ note: `typed ${SECRET}` }),
      extraPrivateValues: () => [SECRET],
    });
    for (const path of ['/api/status', `/api/blobs/${ref.hash}`]) {
      const text = await (await app.request(path)).text();
      expect(text, path).not.toContain(SECRET);
      expect(text, path).toMatch(/\[redacted:/);
    }
    // Searching for it reveals nothing.
    const s = await (await app.request(`/api/sessions?q=${encodeURIComponent(SECRET)}`)).json();
    expect(s).toMatchObject({ sessions: [] });
    await storage.close();

    const home = mkdtempSync(join(tmpdir(), 'ao-privacy-'));
    dirs.push(home);
    const cfg = resolveConfig(
      {
        storage: { path: join(home, 'db.sqlite') },
        sources: { 'claude-code': { enabled: false }, codex: { enabled: false } },
        privacy: { extraValues: [SECRET] },
      },
      {},
      home,
    );
    const checks = await runDoctor(cfg);
    const privacy = checks.find((c) => c.name === 'privacy');
    expect(privacy?.detail).toBe('config privacy.extraValues: 1 value(s)');
    expect(JSON.stringify(checks)).not.toContain(SECRET);
  });
});

describe('searchRevealsPrivate', () => {
  const values = ['jane.roe.dev@corp.example', '0f0e0d0c-0b0a-4009-8807-060504030201'];
  it('refuses only queries naming a whole value or local part; ordinary words pass', async () => {
    const { searchRevealsPrivate } = await import('../src/privacy');
    for (const q of [
      'jane.roe.dev@corp.example',
      'JANE.ROE.DEV',
      'build jane.roe.dev',
      '0F0E0D0C-0B0A-4009-8807-060504030201',
    ]) {
      expect(searchRevealsPrivate(q, values), q).toBe(true);
    }
    // Pieces are left to the masked matching in the store.
    for (const q of ['test', 'mail', 'corp', 'example', '.com', '0f0e', 'jane.roe', '']) {
      expect(searchRevealsPrivate(q, values), q).toBe(false);
    }
    expect(searchRevealsPrivate('jane.roe.dev', [])).toBe(false);
  });
});
