/**
 * Sanity checks on the committed, redacted fixtures (fixtures/README.md). They do not depend
 * on the machine they were collected on.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { auditKept, findProse, scanSecrets } from '../lib/audit.ts';
import { FixtureRedactor, findSecrets } from '../lib/redact.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');

interface FixtureJson {
  name: string;
  agent: 'claude-code' | 'codex';
  sessions: string[];
  files: { file: string; kind: string; lines?: number }[];
}

const FIXTURE_DIRS = [
  'claude-code/compaction',
  'claude-code/compaction-full',
  'claude-code/subagent',
  'codex/subagent-compaction',
];

/** Size budget per fixture file (collect-fixtures.ts --max-bytes / --max-full-bytes). */
const BUDGET: Record<string, number> = { 'claude-code/compaction-full': 3_000_000 };

function load(dir: string): { meta: FixtureJson; files: Map<string, Record<string, unknown>[]> } {
  const meta = JSON.parse(readFileSync(join(FIXTURES, dir, 'fixture.json'), 'utf8')) as FixtureJson;
  const files = new Map<string, Record<string, unknown>[]>();
  for (const f of meta.files) {
    const text = readFileSync(join(FIXTURES, dir, f.file), 'utf8');
    files.set(
      f.file,
      text
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
  }
  return { meta, files };
}

describe.each(FIXTURE_DIRS)('fixture %s', (dir) => {
  const { meta, files } = load(dir);

  it('has a README and every listed file', () => {
    expect(existsSync(join(FIXTURES, dir, 'README.md'))).toBe(true);
    for (const f of meta.files) {
      const recs = files.get(f.file);
      expect(recs, f.file).toBeDefined();
      if (f.lines !== undefined) expect(recs).toHaveLength(f.lines);
    }
  });

  it('stays within the size budget', () => {
    for (const f of meta.files) {
      expect(readFileSync(join(FIXTURES, dir, f.file)).byteLength).toBeLessThan(
        BUDGET[dir] ?? 2_000_000,
      );
    }
  });

  it('contains no secret-shaped strings', () => {
    for (const f of meta.files) {
      const text = readFileSync(join(FIXTURES, dir, f.file), 'utf8');
      expect(findSecrets(text), f.file).toEqual([]);
      // second, independent scanner (prefix search, no shared regex)
      expect(
        scanSecrets(text).map((h) => h.masked),
        f.file,
      ).toEqual([]);
    }
  });

  it('contains no prose-like text (all free text was scrambled)', () => {
    for (const [file, recs] of files) {
      const hits = recs.flatMap((r, i) => findProse(r).map((p) => `line${i}${p.slice(1)}`));
      expect(hits.slice(0, 5), file).toEqual([]);
    }
  });

  it('uses only canonical e-mails, user directories and hosts', () => {
    for (const f of meta.files) {
      const text = readFileSync(join(FIXTURES, dir, f.file), 'utf8');
      for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
        // `\nuser1@…` in JSON text matches as `nuser1@…`; git remotes are `git@host-N.example`
        expect(m[0], f.file).toMatch(
          /^n?user\d+@example\.com$|^git@host-\d+\.example$|@(?:anthropic|openai)\.com$/,
        );
      }
      for (const m of text.matchAll(/\/(?:Users|home)\/([^/"\\]+)/g)) {
        expect(m[1], f.file).toMatch(/^user\d+$|^Shared$/);
      }
      for (const m of text.matchAll(/git@([A-Za-z0-9.-]+):/g)) {
        expect(m[1], f.file).toMatch(/^host-\d+\.example$/);
      }
    }
  });

  it('passes the kept-value audit (mirror of the collection-time check)', () => {
    // Re-redacting the committed text with a fresh salt must keep only values the independent
    // audit accepts (ids, short tokens under allow-listed keys, fixed phrases). A value kept
    // verbatim in the fixture that the audit rejects would also have been rejected here.
    const red = new FixtureRedactor('fixtures-test');
    const bad: string[] = [];
    for (const [file, recs] of files) {
      recs.forEach((r, i) => {
        for (const v of auditKept(r, red.redactRecord(r)))
          bad.push(`${file}:${i}${v.path.slice(1)} ${v.masked}`);
      });
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});

describe('fixture linkage survives redaction', () => {
  it('claude subagent meta points at a tool_use in the parent transcript', () => {
    const { meta, files } = load('claude-code/subagent');
    const metaFile = meta.files.find((f) => f.kind === 'claude-meta');
    const main = meta.files.find((f) => f.kind === 'claude-main');
    const toolUseId = files.get(metaFile?.file as string)?.[0]?.toolUseId;
    expect(typeof toolUseId).toBe('string');
    const ids = (files.get(main?.file as string) ?? []).flatMap((r) => {
      const content = (r.message as { content?: unknown } | undefined)?.content;
      return Array.isArray(content) ? content.map((b: { id?: string }) => b.id) : [];
    });
    expect(ids).toContain(toolUseId);
  });

  it('claude compaction keeps the boundary, its metadata and the summary', () => {
    const { files } = load('claude-code/compaction');
    const recs = [...files.values()].flat();
    const boundary = recs.find((r) => r.subtype === 'compact_boundary');
    expect(boundary?.content).toBe('Conversation compacted');
    const md = boundary?.compactMetadata as Record<string, unknown>;
    expect(md.trigger).toBe('auto');
    expect(typeof md.preTokens).toBe('number');
    expect(recs.some((r) => r.isCompactSummary === true)).toBe(true);
  });

  it('claude compaction-full holds every preserved message and the whole pre-compaction context', () => {
    const { files } = load('claude-code/compaction-full');
    const recs = [...files.values()].flat();
    const b = recs.findIndex((r) => r.subtype === 'compact_boundary');
    expect(b).toBeGreaterThan(0);
    const md = recs[b]?.compactMetadata as {
      preTokens: number;
      postTokens: number;
      preservedMessages: { anchorUuid: string; uuids: string[] };
    };
    expect([md.preTokens, md.postTokens]).toEqual([208861, 12422]);
    const uuids = new Set(recs.map((r) => r.uuid));
    for (const u of md.preservedMessages.uuids) expect(uuids.has(u), u).toBe(true);
    expect(uuids.has(md.preservedMessages.anchorUuid)).toBe(true);
    // Complete from the start: the first prompt and every parent link before the boundary resolve.
    for (const r of recs.slice(0, b)) {
      if (typeof r.parentUuid === 'string')
        expect(uuids.has(r.parentUuid), r.parentUuid).toBe(true);
    }
    expect(recs.some((r) => r.type === 'api-request-blob')).toBe(false);
  });

  it('codex sub-agent thread links to its parent rollout and keeps compaction ids', () => {
    const { meta, files } = load('codex/subagent-compaction');
    const [child, parent] = meta.sessions;
    const all = [...files.values()];
    const childMeta = all
      .flat()
      .find((r) => r.type === 'session_meta' && (r.payload as { id?: string }).id === child);
    const payload = childMeta?.payload as { parent_thread_id?: string } | undefined;
    expect(payload?.parent_thread_id).toBe(parent);
    const compacted = all.flat().filter((r) => r.type === 'compacted');
    expect(compacted.length).toBeGreaterThan(0);
    for (const c of compacted) {
      expect((c.payload as { compaction_response_id?: string }).compaction_response_id).toMatch(
        /^resp_/,
      );
    }
  });
});
