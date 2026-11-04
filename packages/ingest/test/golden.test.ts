/**
 * Produces the storage contract's golden data (packages/storage/contract/data/) from the
 * fixtures and checks that the checked-in files are current. Regenerate with
 * `UPDATE_GOLDEN=1 pnpm vitest run packages/ingest/test/golden.test.ts`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { encodeGolden } from '@agent-observer/storage';
import { describe, expect, it } from 'vitest';
import { buildGolden, GOLDEN_DIR } from './helpers';

const FIXTURES = [
  ['claude-code', 'subagent'],
  ['claude-code', 'compaction'],
  ['claude-code', 'compaction-full'],
  ['codex', 'subagent-compaction'],
] as const;

describe('golden contract data', () => {
  for (const [agent, name] of FIXTURES) {
    it(`${agent}/${name} is up to date`, async () => {
      const data = await buildGolden(name, agent);
      expect(data.single.length).toBeGreaterThan(0);
      expect(data.chunked.some((b) => b.truncateFrom !== undefined)).toBe(true);
      const text = encodeGolden(data);
      const path = join(GOLDEN_DIR, `${agent}-${name}.json.gz`);
      if (process.env.UPDATE_GOLDEN === '1') {
        writeFileSync(path, gzipSync(text, { level: 9 }));
      }
      const current = gunzipSync(readFileSync(path)).toString('utf8');
      expect(current === text, `${path} is stale: rerun with UPDATE_GOLDEN=1`).toBe(true);
    }, 60_000);
  }
});
