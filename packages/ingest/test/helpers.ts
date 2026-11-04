/** Fixture helpers for ingest tests. Everything works on repository fixtures or temp copies. */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { AgentKind, DiscoveredFile } from '@agent-observer/model';
import { discoverClaude, discoverCodex } from '@agent-observer/source';
import {
  GOLDEN_FORMAT_VERSION,
  type GoldenData,
  type GoldenRawSample,
  type IngestBatch,
  type IngestRepository,
} from '@agent-observer/storage';
import { ingestFile } from '../src/file-task';
import { MemoryIngestRepo } from './memory-repo';

export const REPO_ROOT = join(import.meta.dirname, '../../..');
export const FIXTURES = join(REPO_ROOT, 'fixtures/claude-code');
export const CODEX_FIXTURES = join(REPO_ROOT, 'fixtures/codex');

function fixturesOf(agent: AgentKind): string {
  return agent === 'codex' ? CODEX_FIXTURES : FIXTURES;
}
export const GOLDEN_DIR = join(REPO_ROOT, 'packages/storage/contract/data');
/** Fixed clock so batches are reproducible. */
export const FIXED_NOW = 1_800_000_000_000;

export async function fixtureFiles(
  root: string,
  agent: AgentKind = 'claude-code',
): Promise<DiscoveredFile[]> {
  const files = agent === 'codex' ? await discoverCodex(root) : await discoverClaude(root);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function tempDir(prefix = 'ao-ingest-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Copies a fixture's project directories into a fresh temp root. */
export function copyFixture(name: string, agent: AgentKind = 'claude-code'): string {
  const root = tempDir();
  const src = join(fixturesOf(agent), name);
  const files = readFixtureList(src);
  for (const f of files) {
    const to = join(root, f);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(src, f), to);
  }
  return root;
}

function readFixtureList(dir: string): string[] {
  const meta = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8')) as {
    files: { file: string }[];
  };
  const out = meta.files.map((f) => f.file);
  for (const f of [...out]) {
    if (f.includes('/subagents/') && f.endsWith('.jsonl'))
      out.push(f.replace(/\.jsonl$/, '.meta.json'));
  }
  return out;
}

export interface RunOptions {
  repo: IngestRepository;
  now?: () => number;
}

export async function ingestAll(repo: IngestRepository, files: DiscoveredFile[]): Promise<void> {
  for (const f of files) {
    const r = await ingestFile({ repo, now: () => FIXED_NOW }, f);
    if (r.outcome === 'error') throw new Error(r.error);
  }
}

/**
 * Writes each file of `fixture` into a temp root in `parts` appends (cut mid-line) and ingests
 * after every append, without a parser cache, so every append re-parses from `resume_offset`.
 */
export async function ingestChunked(
  repo: IngestRepository,
  fixture: string,
  parts = 3,
  agent: AgentKind = 'claude-code',
): Promise<{ root: string; files: DiscoveredFile[] }> {
  const src = join(fixturesOf(agent), fixture);
  const root = tempDir();
  const full = await fixtureFiles(src, agent);
  // Meta files first, so discovery attaches them as in the single pass.
  for (const f of readFixtureList(src).filter((x) => x.endsWith('.meta.json'))) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    copyFileSync(join(src, f), join(root, f));
  }
  const files: DiscoveredFile[] = [];
  for (const f of full) {
    const rel = relative(src, f.path);
    const to = join(root, rel);
    mkdirSync(dirname(to), { recursive: true });
    const bytes = readFileSync(f.path);
    const target: DiscoveredFile = { ...f, path: to, rootPath: root };
    files.push(target);
    let written = 0;
    for (let i = 1; i <= parts; i++) {
      const cut = i === parts ? bytes.length : Math.floor((bytes.length * i) / parts) + 7;
      writeFileSync(to, bytes.subarray(0, cut));
      written = cut;
      const r = await ingestFile({ repo, now: () => FIXED_NOW }, target);
      if (r.outcome === 'error') throw new Error(r.error);
    }
    if (written !== bytes.length) throw new Error('incomplete copy');
  }
  return { root, files };
}

/**
 * Machine-specific checkpoint fields are dropped so golden files are reproducible, and raw
 * chunks are left out (they are a verbatim copy of the fixture and would dominate the files;
 * the contract exercises the raw archive through `rawSamples` + `putRawChunk`).
 */
export function normalizeBatch(b: IngestBatch): IngestBatch {
  const { dev: _d, ino: _i, mtimeMs: _m, ctimeMs: _c, ...file } = b.file;
  return { ...b, file: { ...file, dev: null, ino: null, mtimeMs: null }, rawChunks: [] };
}

function rawSamples(files: DiscoveredFile[], batches: IngestBatch[]): GoldenRawSample[] {
  const seen = new Set<string>();
  const out: GoldenRawSample[] = [];
  const add = (ref: GoldenRawSample['ref'] | undefined) => {
    if (!ref) return;
    const k = `${ref.fileId}:${ref.offset}`;
    if (seen.has(k)) return;
    seen.add(k);
    const f = files[ref.fileId - 1];
    if (!f) return;
    const text = readFileSync(f.path)
      .subarray(ref.offset, ref.offset + ref.len)
      .toString('utf8');
    out.push({ ref, text });
  };
  for (const b of batches) {
    for (const t of b.turns.slice(0, 2)) add(t.raw);
    for (const s of b.steps.slice(0, 2)) add(s.raw);
    for (const c of b.toolCalls.slice(0, 1)) add(c.resultRaw);
  }
  return out.slice(0, 12);
}

/** Builds the golden data of one fixture: single-pass and chunked batches. */
export async function buildGolden(
  fixture: string,
  agent: AgentKind = 'claude-code',
): Promise<GoldenData> {
  const src = join(fixturesOf(agent), fixture);
  const files = await fixtureFiles(src, agent);
  const single = new MemoryIngestRepo();
  await ingestAll(single, files);
  const chunked = new MemoryIngestRepo();
  await ingestChunked(chunked, fixture, 3, agent);
  return {
    format: GOLDEN_FORMAT_VERSION,
    fixture: relative(REPO_ROOT, src),
    files: files.map((f) => ({
      agent: f.agent,
      rootPath: relative(REPO_ROOT, f.rootPath),
      path: relative(REPO_ROOT, f.path),
      role: f.role,
      codec: f.codec,
      ...(f.nativeSessionId !== undefined
        ? {
            nativeSessionId:
              f.role === 'subagent' && f.subagentId
                ? `${f.nativeSessionId}/agent-${f.subagentId}`
                : f.nativeSessionId,
          }
        : {}),
    })),
    single: single.batches.map(normalizeBatch),
    chunked: chunked.batches.map(normalizeBatch),
    rawSamples: rawSamples(files, single.batches),
  };
}
