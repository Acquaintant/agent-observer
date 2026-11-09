/**
 * Ingest of Claude Code's raw API bodies (design.md §4.4, §5.4 step 9). `index.jsonl` of the
 * raw-bodies directory is followed like any source file (a byte-offset checkpoint; a shrunk or
 * rewritten index is read again from the start, which is harmless: rows are upserts). For each
 * index line the request and response files are read, the request is taken apart into
 * content-addressed pieces, and everything is committed with the checkpoint.
 *
 * Nothing in the directory is ever written, moved or deleted. Everything that can go wrong
 * with it is tolerated and counted: a line that is not an entry, files the index names that
 * are not there yet (waited for until the call is ten minutes old, and taken up whenever they
 * do appear) or never come (the user cleaned the directory), files over the size limit, an
 * unknown `query_source`, fields this version does not know.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  parseRawIndexLine,
  type RawIndexEntry,
  splitRawRequest,
} from '@agent-observer/adapter-claude-code';
import {
  claudeSessionId,
  parseJsonExact,
  rawResponseContentJson,
  type SessionId,
} from '@agent-observer/model';
import {
  headHash,
  listRawBodyDir,
  RAW_BODY_INDEX,
  rawBodyDirMtime,
  rawBodyFileSig,
  readLines,
  readRawBodyFile,
  statFile,
} from '@agent-observer/source';
import type {
  IngestRepository,
  PendingBlob,
  RawBodyBatch,
  RawBodyPending,
  RawBodyRow,
} from '@agent-observer/storage';

export interface RawBodiesConfig {
  /** The directory Claude Code writes to (`OTEL_LOG_RAW_API_BODIES=file:<dir>`). */
  dir: string;
  /**
   * Bodies older than this are not imported, and stored ones lose their content at the end of
   * a scan (design.md §5.6): only that they existed stays. Absent: kept forever.
   */
  maxAgeDays?: number;
}

/** What one pass over a raw-bodies directory did. */
export interface RawBodyScan {
  /** False when the directory has no `index.jsonl` (capture is not set up, or not yet used). */
  active: boolean;
  /** Index lines read in this pass. */
  lines: number;
  badLines: number;
  /**
   * Bodies (not lines: a request id named by several lines is one) read and stored in this
   * pass; the same for the counts below.
   */
  stored: number;
  linked: number;
  /** Bodies still waiting for a file after this pass. */
  pending: number;
  /** Bodies this pass gave up waiting for (they are taken up if the file appears later). */
  missing: number;
  expired: number;
  /**
   * Bodies named by lines read again that lost their content for good (past their age, or
   * with their pruned session): their files are not read.
   */
  final: number;
}

/**
 * A body whose file is not there is waited for until the call is this old: by the timestamp of
 * its index line, or by when the line was first seen if it has none or one in the future. (It
 * is a matter of time, not of how often it was looked for: every file event is a look.)
 */
export const RAW_BODY_PENDING_MS: number = 10 * 60_000;
/** `filesSig` of a body neither of whose files is there. */
const NO_FILES = '-|-';
/**
 * Given-up bodies looked at per pass. They are looked at again only after the directory
 * changed (a file was added or removed), and then a batch per pass, so that a directory with
 * many of them (an index whose files were cleaned away before the import) costs a scan
 * nothing while nothing happens and a bounded amount when something does. A file rewritten in
 * place does not change the directory: `rebuild --raw-bodies` looks at every one regardless.
 */
export const RAW_BODY_GIVEN_UP_BATCH: number = 2000;
const DIR_SETTLE_MS = 2000;
const BATCH_BYTES = 8 * 1024 * 1024;
const BATCH_ROWS = 50;
const DAY = 86_400_000;

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const enc = new TextEncoder();

export interface RawBodyDeps {
  repo: IngestRepository;
  now?: () => number;
  /**
   * A directory changed less than this long ago is not yet taken as "seen as it is" (file
   * systems stamp coarsely: a second change may carry the same mtime). Default 2 s.
   */
  dirSettleMs?: number;
  onError?: (message: string) => void;
}

interface Built {
  row: RawBodyRow;
  blobs: PendingBlob[];
  privateValues: string[];
}

/** What the entry's two files look like now (`RawBodyRow.filesSig`); `names`: the directory. */
async function filesSig(
  dir: string,
  e: RawIndexEntry,
  names?: ReadonlySet<string>,
): Promise<string> {
  const one = async (name: string | undefined, kind: 'request' | 'response') =>
    name !== undefined && (names === undefined || names.has(name))
      ? ((await rawBodyFileSig(dir, name, kind)) ?? '-')
      : '-';
  return `${await one(e.requestFile, 'request')}|${await one(e.responseFile, 'response')}`;
}

/** Reads the files of one index entry and builds its row. */
async function build(
  dir: string,
  e: RawIndexEntry,
  sessionId: SessionId,
  indexLine: number,
  attempts: number,
  cfg: RawBodiesConfig,
  now: number,
  /** `RawBodyRow.at` / `ageAt` / `atMissing` of the entry. */
  time: { at: number; ageAt: number; atMissing?: boolean },
  sig: string,
): Promise<Built> {
  const base: RawBodyRow = {
    requestId: e.requestId,
    sessionId,
    querySource: e.querySource,
    at: time.at,
    ageAt: time.ageAt,
    indexLine,
    status: 'ok',
    attempts,
    filesSig: sig,
    ...(time.atMissing ? { atMissing: true } : {}),
    ...(e.messageId ? { messageId: e.messageId } : {}),
    ...(e.messageUuid ? { messageUuid: e.messageUuid } : {}),
    ...(e.model ? { model: e.model } : {}),
    ...(e.requestFile ? { requestFile: e.requestFile } : {}),
    ...(e.responseFile ? { responseFile: e.responseFile } : {}),
    ...(e.extra ? { extra: JSON.stringify(e.extra) } : {}),
  };
  // Past the retention: not read at all, whether or not the files are still there (they are
  // the user's to clean; design.md §5.6).
  if (cfg.maxAgeDays !== undefined && time.ageAt < now - cfg.maxAgeDays * DAY) {
    return { row: { ...base, status: 'expired' }, blobs: [], privateValues: [] };
  }
  const blobs: PendingBlob[] = [];
  const privateValues: string[] = [];
  const add = (bytes: Uint8Array, mediaType: string): string => {
    const hash = sha(bytes);
    blobs.push({ hash, bytes, mediaType });
    return hash;
  };
  const row: RawBodyRow = { ...base };
  let haveRequest = false;
  const req = e.requestFile ? await readRawBodyFile(dir, e.requestFile, 'request') : null;
  if (req instanceof Uint8Array) {
    let json: unknown;
    try {
      // Numbers keep their text, so the pieces are what was sent (integers above 2^53 too).
      json = parseJsonExact(new TextDecoder().decode(req));
    } catch {
      json = undefined;
    }
    const split = splitRawRequest(json, e.sessionId);
    if (split) {
      haveRequest = true;
      row.requestBytes = req.length;
      row.params = JSON.stringify(split.params);
      row.layout = JSON.stringify(split.layout);
      if (split.cacheMarks.length > 0) row.cacheMarks = JSON.stringify(split.cacheMarks);
      if (split.thread) row.thread = split.thread;
      row.parts = split.parts.map((p) => {
        const bytes = enc.encode(p.json);
        return {
          kind: p.kind,
          hash: add(bytes, 'application/json'),
          bytes: bytes.length,
          ...(p.role ? { role: p.role } : {}),
          ...(p.name ? { name: p.name } : {}),
        };
      });
      privateValues.push(...split.privateValues);
      // The compaction prompt: the instruction, i.e. the last user message of the call.
      if (e.querySource === 'compact' && split.lastUserText) {
        const bytes = enc.encode(split.lastUserText);
        row.promptHash = add(bytes, 'text/plain');
        row.promptBytes = bytes.length;
      }
    }
  }
  let haveResponse = false;
  const res = e.responseFile ? await readRawBodyFile(dir, e.responseFile, 'response') : null;
  if (res instanceof Uint8Array) {
    haveResponse = true;
    row.responseBytes = res.length;
    row.responseHash = add(res, 'application/json');
    // What a later `continue` request has of this call in its context: the content blocks.
    try {
      const content = rawResponseContentJson(JSON.parse(new TextDecoder().decode(res)));
      if (content !== null) row.responseContentBytes = enc.encode(content).length;
    } catch {
      // not JSON: only its size is known
    }
  }
  if (!haveRequest || !haveResponse) {
    const wait =
      req !== 'too_large' && res !== 'too_large' && now - time.ageAt < RAW_BODY_PENDING_MS;
    row.status = wait ? 'pending' : haveRequest ? 'response_missing' : 'request_missing';
  }
  return { row, blobs, privateValues };
}

/** The index entry a stored row came from. */
function entryOf(p: RawBodyPending): RawIndexEntry {
  return {
    sessionId: p.sessionId.replace(/^claude:/, ''),
    requestId: p.requestId,
    querySource: p.querySource,
    at: p.at,
    ...(p.messageId ? { messageId: p.messageId } : {}),
    ...(p.messageUuid ? { messageUuid: p.messageUuid } : {}),
    ...(p.model ? { model: p.model } : {}),
    ...(p.requestFile ? { requestFile: p.requestFile } : {}),
    ...(p.responseFile ? { responseFile: p.responseFile } : {}),
  };
}

/**
 * One pass: new index lines, the bodies still waiting for a file, and (when the directory
 * changed) a batch of those given up.
 */
export async function ingestRawBodies(
  deps: RawBodyDeps,
  cfg: RawBodiesConfig,
): Promise<RawBodyScan> {
  const out: RawBodyScan = {
    active: false,
    lines: 0,
    badLines: 0,
    stored: 0,
    linked: 0,
    pending: 0,
    missing: 0,
    expired: 0,
    final: 0,
  };
  const now = (deps.now ?? Date.now)();
  const index = join(cfg.dir, RAW_BODY_INDEX);
  const st = await statFile(index);
  if (!st) return out;
  out.active = true;
  const repo = deps.repo;
  const cp = await repo.ensureRawBodyDir(cfg.dir);
  let offset = cp.committedOffset;
  let line = cp.committedLine;
  if (offset > 0) {
    // The same index, grown? Otherwise (cleaned and started again) it is read from its start.
    const head = st.size >= offset ? await headHash(index, offset) : null;
    if (st.size < offset || (cp.headHash !== null && head !== cp.headHash)) {
      offset = 0;
      line = 0;
    }
  }
  let batch: RawBodyBatch = { dirId: cp.dirId, bodies: [], blobs: [] };
  let bytes = 0;
  const seen = new Set<string>();
  /** Request ids of the index lines read in this pass. */
  const fresh = new Set<string>();
  // The counts are of bodies (rows), not of index lines: a request id the index names more
  // than once is one body, with the outcome of its last line.
  const outcome = new Map<string, RawBodyRow['status']>();
  const dropped = new Set<string>();
  const count = (row: Pick<RawBodyRow, 'requestId' | 'status'>) => {
    outcome.set(row.requestId, row.status);
  };
  const tally = () => {
    out.stored = 0;
    out.pending = 0;
    out.expired = 0;
    out.missing = 0;
    for (const status of outcome.values()) {
      if (status === 'ok') out.stored++;
      else if (status === 'pending') out.pending++;
      else if (status === 'expired') out.expired++;
      else out.missing++;
    }
    out.final = dropped.size;
  };
  /** A line seen now: its own timestamp, unless it has none or one that is still to come. */
  const timeOf = (e: RawIndexEntry) =>
    e.at > 0 ? { at: e.at, ageAt: Math.min(e.at, now) } : { at: now, ageAt: now, atMissing: true };
  const push = (b: Built) => {
    fresh.add(b.row.requestId);
    batch.bodies.push(b.row);
    for (const blob of b.blobs) {
      if (seen.has(blob.hash)) continue;
      seen.add(blob.hash);
      batch.blobs.push(blob);
      bytes += blob.bytes.length;
    }
    if (b.privateValues.length > 0)
      batch.privateValues = [...new Set([...(batch.privateValues ?? []), ...b.privateValues])];
    count(b.row);
  };
  const flush = async (at?: { offset: number; line: number }) => {
    if (at) {
      batch.checkpoint = {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        committedOffset: at.offset,
        committedLine: at.line,
        headHash: await headHash(index, Math.min(st.size, at.offset)),
      };
    }
    if (batch.bodies.length === 0 && !batch.checkpoint && !batch.badLines) return;
    out.linked += (await repo.commitRawBodies(batch)).linked;
    batch = { dirId: cp.dirId, bodies: [], blobs: [] };
    bytes = 0;
    seen.clear();
  };
  if (st.size > offset) {
    for await (const chunk of readLines(index, { fileId: 0, offset, line })) {
      const entries = chunk.records.map((rec) =>
        rec.json === undefined ? null : parseRawIndexLine(rec.json),
      );
      // Lines read again (the index started over): a body whose content was dropped for good
      // stays so, and its files, which may still be there, are not read (nothing of them is
      // to be stored).
      const known = await repo.rawBodyStatuses(
        cp.dirId,
        entries.flatMap((e) => (e ? [e.requestId] : [])),
      );
      for (const [i, rec] of chunk.records.entries()) {
        out.lines++;
        const entry = entries[i] ?? null;
        let sessionId: SessionId | null = null;
        try {
          if (entry) sessionId = claudeSessionId(entry.sessionId);
        } catch {
          sessionId = null;
        }
        const was = entry ? known.get(entry.requestId) : undefined;
        if (!entry || !sessionId) {
          out.badLines++;
          batch.badLines = (batch.badLines ?? 0) + 1;
        } else if (was === 'expired' || was === 'pruned') {
          dropped.add(entry.requestId);
        } else {
          // What the files look like is noted before they are read: a change after that is
          // seen as one by the next pass.
          const sig = await filesSig(cfg.dir, entry);
          push(await build(cfg.dir, entry, sessionId, rec.line, 1, cfg, now, timeOf(entry), sig));
        }
        if (bytes >= BATCH_BYTES || batch.bodies.length >= BATCH_ROWS) {
          await flush({ offset: rec.nextOffset ?? rec.offset + rec.len + 1, line: rec.line + 1 });
        }
      }
      await flush({ offset: chunk.endOffset, line: chunk.endLine });
    }
  } else if (st.size !== cp.size || st.mtimeMs !== cp.mtimeMs) {
    await flush({ offset, line });
  }
  /** Reads a body again when its files look different (or its wait is over). */
  const look = async (p: RawBodyPending, names?: ReadonlySet<string>) => {
    const entry = entryOf(p);
    const sig = await filesSig(cfg.dir, entry, names);
    const over = p.status === 'pending' && now - p.ageAt >= RAW_BODY_PENDING_MS;
    if (sig === (p.filesSig ?? NO_FILES) && !over) {
      if (p.status === 'pending') count(p);
      return;
    }
    const time = { at: p.at, ageAt: p.ageAt };
    push(
      await build(cfg.dir, entry, p.sessionId, p.indexLine, p.attempts + 1, cfg, now, time, sig),
    );
    if (bytes >= BATCH_BYTES || batch.bodies.length >= BATCH_ROWS) await flush();
  };
  // Bodies still waited for (few: only calls of the last ten minutes): every pass.
  for (const p of await repo.listPendingRawBodies(cp.dirId)) {
    if (!fresh.has(p.requestId)) await look(p);
  }
  // Bodies given up, whose files may have appeared since: only when the directory changed
  // since they were all looked at, and then a batch per pass.
  const dirMtime = await rawBodyDirMtime(cfg.dir);
  const sweep =
    cp.sweepDirMtime !== null
      ? { mtime: cp.sweepDirMtime, after: cp.sweepAfter }
      : dirMtime !== null && dirMtime !== cp.givenUpDirMtime
        ? { mtime: dirMtime, after: 0 }
        : null;
  if (sweep) {
    const rows = await repo.listPendingRawBodies(cp.dirId, {
      which: 'missing',
      afterRowId: sweep.after,
      limit: RAW_BODY_GIVEN_UP_BATCH,
    });
    const names = rows.length > 0 ? await listRawBodyDir(cfg.dir) : new Set<string>();
    for (const p of rows) if (!fresh.has(p.requestId)) await look(p, names);
    // All looked at: until the directory changes again (from what it was when this began).
    // A directory that changed only just now is looked at again next pass: another change
    // may carry the same timestamp.
    const settled = Date.now() - sweep.mtime / 1000 >= (deps.dirSettleMs ?? DIR_SETTLE_MS);
    const done = rows.length < RAW_BODY_GIVEN_UP_BATCH;
    const next = done
      ? {
          givenUpDirMtime: settled ? sweep.mtime : cp.givenUpDirMtime,
          sweepDirMtime: null,
          sweepAfter: 0,
        }
      : {
          givenUpDirMtime: cp.givenUpDirMtime,
          sweepDirMtime: sweep.mtime,
          sweepAfter: rows.at(-1)?.rowId ?? sweep.after,
        };
    // Written only when it moves (an idle pass commits nothing).
    if (
      next.givenUpDirMtime !== cp.givenUpDirMtime ||
      next.sweepDirMtime !== cp.sweepDirMtime ||
      next.sweepAfter !== cp.sweepAfter
    )
      batch.checkpoint = { ...batch.checkpoint, ...next };
  }
  await flush();
  tally();
  return out;
}

/** What `rebuild --raw-bodies` did in one directory. */
export interface RawBodyRestore {
  /** False when the directory has no `index.jsonl`. */
  active: boolean;
  /** Bodies looked at: expired, or given up for a missing file. */
  checked: number;
  /** Read again from their files and stored. */
  restored: number;
  /** Still older than the age limit: left as they are. */
  tooOld: number;
  /** A file of theirs is not there (or cannot be read as a body): left as they are. */
  noFiles: number;
}

/**
 * The way back after a wrong clock or a mistaken `maxAgeDays` (design.md §5.6): the files of
 * an expired body are still in the directory (nothing there is ever deleted), so a body that
 * is within the age limit again, by the time it counts from, is read again and stored. The
 * same for bodies given up for a missing file. Bodies of pruned sessions are not touched.
 */
export async function restoreRawBodies(
  deps: RawBodyDeps,
  cfg: RawBodiesConfig,
): Promise<RawBodyRestore> {
  const out: RawBodyRestore = { active: false, checked: 0, restored: 0, tooOld: 0, noFiles: 0 };
  if (!(await statFile(join(cfg.dir, RAW_BODY_INDEX)))) return out;
  out.active = true;
  const now = (deps.now ?? Date.now)();
  const repo = deps.repo;
  const cp = await repo.ensureRawBodyDir(cfg.dir);
  const PAGE = 200;
  for (let after = 0; ; ) {
    const rows = await repo.listPendingRawBodies(cp.dirId, {
      which: 'restorable',
      afterRowId: after,
      limit: PAGE,
    });
    const batch: RawBodyBatch = { dirId: cp.dirId, bodies: [], blobs: [], restore: true };
    const seen = new Set<string>();
    for (const p of rows) {
      after = p.rowId;
      out.checked++;
      if (cfg.maxAgeDays !== undefined && p.ageAt < now - cfg.maxAgeDays * DAY) {
        out.tooOld++;
        continue;
      }
      const entry = entryOf(p);
      const sig = await filesSig(cfg.dir, entry);
      const time = { at: p.at, ageAt: p.ageAt };
      const b = await build(
        cfg.dir,
        entry,
        p.sessionId,
        p.indexLine,
        p.attempts + 1,
        cfg,
        now,
        time,
        sig,
      );
      // Only what came back whole replaces the row.
      if (b.row.status !== 'ok') {
        out.noFiles++;
        continue;
      }
      out.restored++;
      batch.bodies.push(b.row);
      for (const blob of b.blobs) {
        if (seen.has(blob.hash)) continue;
        seen.add(blob.hash);
        batch.blobs.push(blob);
      }
      if (b.privateValues.length > 0)
        batch.privateValues = [...new Set([...(batch.privateValues ?? []), ...b.privateValues])];
    }
    if (batch.bodies.length > 0) await repo.commitRawBodies(batch);
    if (rows.length < PAGE) break;
  }
  return out;
}
