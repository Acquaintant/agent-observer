/**
 * Loads golden ingest data (contract/data/*.json.gz) and replays it into a store. File paths in
 * the data are relative to the repository root and resolved against it, so `getRaw` can read
 * the fixture source files.
 */
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  type CompactionDetail,
  compactionId,
  type SessionId,
  type SessionSummary,
  type TurnDetail,
  turnId,
} from '@agent-observer/model';
import { emptyBatch, type IngestBatch } from '../src/batch';
import type { ChangeSet } from '../src/changes';
import { decodeGolden, type GoldenData, remapFileIds } from '../src/golden';
import type { Storage } from '../src/storage';

export const GOLDEN_FIXTURES = [
  'claude-code-subagent',
  'claude-code-compaction',
  'claude-code-compaction-full',
  'codex-subagent-compaction',
] as const;
export type GoldenName = (typeof GOLDEN_FIXTURES)[number];

const cache = new Map<string, GoldenData>();

export function loadGolden(dataDir: string, name: GoldenName): GoldenData {
  const key = join(dataDir, name);
  let d = cache.get(key);
  if (!d) {
    d = decodeGolden(gunzipSync(readFileSync(join(dataDir, `${name}.json.gz`))).toString('utf8'));
    cache.set(key, d);
  }
  return d;
}

/** `contract/data/` lives at `packages/storage/contract/data/`. */
export function repoRoot(dataDir: string): string {
  return resolve(dataDir, '../../../..');
}

export interface Replayed {
  data: GoldenData;
  /** Golden file id (index + 1) → store file id. */
  fileIds: Map<number, number>;
  changeSets: ChangeSet[];
  /** The batches as committed (file ids remapped). */
  batches: IngestBatch[];
}

/** Registers the golden files (absolute paths) and returns the id mapping. */
export async function registerFiles(
  storage: Storage,
  data: GoldenData,
  dataDir: string,
): Promise<Map<number, number>> {
  const root = repoRoot(dataDir);
  const ids = new Map<number, number>();
  for (const [i, f] of data.files.entries()) {
    const cp = await storage.ingest.ensureFile({
      ...f,
      path: resolve(root, f.path),
      rootPath: resolve(root, f.rootPath),
    });
    ids.set(i + 1, cp.fileId);
  }
  return ids;
}

export async function replay(
  storage: Storage,
  dataDir: string,
  name: GoldenName,
  mode: 'single' | 'chunked' = 'single',
): Promise<Replayed> {
  const data = loadGolden(dataDir, name);
  const fileIds = await registerFiles(storage, data, dataDir);
  const batches = data[mode].map((b) => remapFileIds(b, fileIds));
  const changeSets: ChangeSet[] = [];
  for (const b of batches) changeSets.push(await storage.ingest.commitBatch(b));
  // Golden batches carry no stat. Ingest records the one of the file it read, and `getRaw`
  // only opens a source file that is still that inode.
  for (const [i, f] of data.files.entries()) {
    const fileId = fileIds.get(i + 1);
    if (fileId !== undefined) await recordStat(storage, fileId, resolve(repoRoot(dataDir), f.path));
  }
  return { data, fileIds, changeSets, batches };
}

/** Records the stat of `path` on the checkpoint of `fileId`, as ingest does after reading it. */
export async function recordStat(storage: Storage, fileId: number, path: string): Promise<void> {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return;
  }
  await storage.ingest.commitBatch(
    emptyBatch({
      fileId,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
      ctimeMs: Math.trunc(st.ctimeMs),
    }),
  );
}

export function sessionsOf(batches: IngestBatch[]): SessionId[] {
  return [...new Set(batches.flatMap((b) => b.sessions.map((s) => s.id)))];
}

function strip(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => strip(v, keys));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!keys.has(k)) out[k] = strip(v, keys);
  }
  return out;
}

export interface Dump {
  sessions: SessionSummary[];
  turns: Record<string, unknown>;
  details: TurnDetail[];
  curves: Record<string, unknown>;
  /** Every compaction detail (covers every context item of each closed epoch). */
  compactions: CompactionDetail[];
  /** Item seqs and token totals of the context at each step (covers the open epoch). */
  contexts: Record<string, unknown>;
  /**
   * Full-text hits for needles taken from the dumped rows (design.md §5.3): a missing,
   * duplicated or stale search doc shows up here.
   */
  search: Record<string, unknown>;
}

/** Needles for the search section: text prefixes of searchable blocks and tool names. */
function needles(details: TurnDetail[], max = 24): string[] {
  const all = new Set<string>();
  for (const d of details) {
    for (const b of d.blocks) {
      if (b.kind === 'tool_use' || b.kind === 'tool_result' || b.kind === 'image') continue;
      const t = (b.content.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 16).trim();
      if ([...t].length >= 6 && !/["*]/.test(t)) all.add(t);
    }
    for (const c of d.toolCalls) all.add(c.name);
  }
  const list = [...all].sort();
  const step = Math.max(1, Math.ceil(list.length / max));
  return list.filter((_, i) => i % step === 0);
}

/** Everything the query side returns for the given sessions, minus `omit` keys. */
export async function dump(
  storage: Storage,
  ids: SessionId[],
  omit: readonly string[] = ['revision'],
): Promise<unknown> {
  const q = storage.query;
  const sessions = (await q.listSessions({ rootsOnly: false }, { limit: 500 }))
    .filter((s) => ids.includes(s.id))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const turns: Record<string, unknown> = {};
  const curves: Record<string, unknown> = {};
  const details: TurnDetail[] = [];
  const compactions: CompactionDetail[] = [];
  const contexts: Record<string, unknown> = {};
  for (const id of [...ids].sort()) {
    const ts = await q.getTurns(id);
    turns[id] = ts;
    const curve = await q.getContextCurve(id);
    curves[id] = curve;
    for (const t of ts) details.push(await q.getTurnDetail(turnId(id, t.seq)));
    for (const c of curve.compactions)
      compactions.push(await q.getCompaction(compactionId(id, c.seq)));
    const last = curve.points.at(-1);
    const perStep: unknown[] = [];
    for (const p of curve.points) {
      const snap = await q.getContextAt(id, p.stepSeq);
      // Full items at the last step, compact digests elsewhere (keeps the dump small).
      perStep.push(
        p === last
          ? snap
          : [snap.epoch, snap.tokensEst, snap.reportedTokens, snap.items.map((i) => i.seq)],
      );
    }
    contexts[id] = perStep;
  }
  const search: Record<string, unknown> = {};
  for (const n of needles(details)) {
    const hits = [];
    for (const id of [...ids].sort()) {
      hits.push(
        ...(await q.searchSessions(n, { sessionId: id }, { limit: 500 })).filter(
          (h) => h.sessionId === id,
        ),
      );
    }
    search[n] = hits;
  }
  return strip(
    { sessions, turns, details, curves, compactions, contexts, search } satisfies Dump,
    new Set(omit),
  );
}
