import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredFile, ObsEvent, RawRecord } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from '../src/index';

const FIX = join(import.meta.dirname, '../../../fixtures/codex/subagent-compaction');
const DIR = join(FIX, 'sessions/2026/10/20');
const CHILD = '01a157ee-e427-78f2-bcd2-496f9f45080c';
const PARENT = '01a15767-13f8-7172-b2bb-faba581deb17';

function file(uuid: string, stamp: string): DiscoveredFile {
  return {
    agent: 'codex',
    path: join(DIR, `rollout-${stamp}-${uuid}.jsonl`),
    rootPath: FIX,
    role: 'main',
    codec: 'none',
    nativeSessionId: uuid,
  };
}
const child = file(CHILD, '2026-10-20T14-10-36');
const parent = file(PARENT, '2026-10-20T11-42-16');

/** Splits a file into RawRecords exactly like the source reader does. */
function records(path: string, fileId = 1): RawRecord[] {
  const buf = readFileSync(path);
  const out: RawRecord[] = [];
  let start = 0;
  let line = 0;
  while (start < buf.length) {
    let nl = buf.indexOf(0x0a, start);
    if (nl < 0) nl = buf.length;
    if (nl > start) {
      const text = buf.subarray(start, nl).toString('utf8');
      out.push({ fileId, line, offset: start, len: nl - start, json: JSON.parse(text) });
    }
    line++;
    start = nl + 1;
  }
  return out;
}

function parse(f: DiscoveredFile): ObsEvent[] {
  const p = codexAdapter.createParser({ file: f, fileId: 1, startOffset: 0, startLine: 0 });
  const events: ObsEvent[] = [];
  for (const r of records(f.path)) events.push(...p.push(r));
  events.push(...p.flush());
  return events;
}

interface Rec {
  type?: string;
  payload?: { type?: string };
}

function count(path: string, pred: (j: Rec) => boolean): number {
  return records(path).filter((r) => pred(r.json as Rec)).length;
}

function digest(events: ObsEvent[]): string[] {
  return events.map((e) => {
    const at = `L${e.raw.line}`;
    switch (e.type) {
      case 'turn/start':
        return `${at} turn/start ${e.trigger} blocks=${e.blocks.length}`;
      case 'turn/end':
        return `${at} turn/end ${e.status} ${e.durationMs ?? ''}`.trimEnd();
      case 'step/start':
        return `${at} step/start ${e.nativeRequestId?.slice(-6) ?? '-'} ${e.model} ${e.effort} hdr=${e.requestHeaderHash?.slice(0, 8) ?? '-'}`;
      case 'step/output':
        return `${at} step/output ${e.nativeRequestId?.slice(-6) ?? 'ctx'} ${e.blocks.map((b) => `${b.role}:${b.kind}${b.flags?.length ? `[${b.flags.join(',')}]` : ''}`).join(',')}`;
      case 'step/usage':
        return `${at} step/usage ${e.nativeRequestId?.slice(-6) ?? '-'} ${JSON.stringify(e.usage)}`;
      case 'tool/call':
        return `${at} tool/call ${e.nativeCallId.slice(-6)} ${e.name} ${e.kind}`;
      case 'tool/result':
        return `${at} tool/result ${e.nativeCallId.slice(-6)} ${e.status}${e.extra ? ' +extra' : ''}`;
      case 'request/header':
        return `${at} request/header ${e.hash.slice(0, 8)} tools=${e.toolNames.length}`;
      case 'subagent/link':
        return `${at} subagent/link ${e.parentSessionId ?? 'self'} -> ${e.childSessionId} ${e.kind} via ${e.nativeToolCallId?.slice(-6) ?? '-'}`;
      case 'session/start':
        return `${at} session/start ${e.sessionId} parent=${e.parent?.nativeId ?? '-'}`;
      case 'compaction/start':
        return `${at} compaction/start ${e.trigger} pre=${e.preTokens} kept=${e.keptNativeIds?.length ?? 0} missing=${e.missing.join(',')}`;
      case 'compaction/summary':
        return `${at} compaction/summary encrypted=${e.encrypted}`;
      case 'compaction/end':
        return `${at} compaction/end replacement=${e.replacement?.length ?? 0} callUsage=${e.callUsage ? 'yes' : 'no'}`;
      case 'unknown':
        return `${at} unknown ${e.recordType}`;
      default:
        return `${at} ${e.type}`;
    }
  });
}

describe('codex adapter on the subagent-compaction fixture', () => {
  it('matches Codex rollouts only', () => {
    expect(codexAdapter.matches(child)).toBe(true);
    expect(codexAdapter.matches({ ...child, codec: 'zstd' })).toBe(true);
    expect(codexAdapter.matches({ ...child, agent: 'claude-code' })).toBe(false);
  });

  it('maps the sub-thread: inherited history, own turns, steps by response_id, link to the parent', () => {
    const events = parse(child);
    const types = events.map((e) => e.type);
    expect(types).not.toContain('unknown');
    // Own turns only (the inherited task_started/task_complete before the start ordinal are not).
    expect(types.filter((t) => t === 'turn/start')).toHaveLength(2);
    expect(types.filter((t) => t === 'turn/end')).toHaveLength(2);
    // The inherited `compacted` record is context, not a compaction of this thread.
    expect(types).not.toContain('compaction/start');
    const tur = count(child.path, (j) => j.type === 'token_usage_record');
    const steps = events.filter((e) => e.type === 'step/start');
    expect(steps.filter((s) => s.type === 'step/start' && s.nativeRequestId).length).toBe(tur);
    const calls = count(
      child.path,
      (j) =>
        j.type === 'response_item' &&
        (j.payload?.type === 'function_call' || j.payload?.type === 'custom_tool_call'),
    );
    expect(types.filter((t) => t === 'tool/call')).toHaveLength(calls);
    expect(types.filter((t) => t === 'tool/result')).toHaveLength(calls);
    const link = events.find((e) => e.type === 'subagent/link');
    expect(link).toMatchObject({
      parentSessionId: `codex:${PARENT}`,
      childSessionId: `codex:${CHILD}`,
      kind: 'spawn',
    });
    const start = events.find((e) => e.type === 'session/start');
    expect(start).toMatchObject({ parent: { nativeId: PARENT, kind: 'spawn' } });
    // Inherited blocks are flagged `replayed` and come before the first turn.
    const own = records(child.path).find((r) => (r.json as { ordinal?: number }).ordinal === 13);
    const replayed = events
      .filter((e) => e.type === 'step/output' && e.raw.line < (own?.line ?? 0))
      .flatMap((e) => (e.type === 'step/output' ? e.blocks : []));
    expect(replayed.length).toBeGreaterThan(0);
    for (const b of replayed) expect(b.flags).toContain('replayed');
    // Usage: input excludes cached tokens.
    const u = events.find((e) => e.type === 'step/usage');
    expect(u?.type === 'step/usage' && u.usage).toMatchObject({
      input: 64100 - 24320,
      cacheRead: 24320,
    });
    // exec calls carry their commands / file changes.
    expect(events.some((e) => e.type === 'tool/result' && e.extra)).toBe(true);
    expect(digest(events)).toMatchSnapshot();
  });

  it('maps the parent: compaction with call usage, spawn_agent linked to the child', () => {
    const events = parse(parent);
    const types = events.map((e) => e.type);
    expect(types).not.toContain('unknown');
    const start = events.find((e) => e.type === 'compaction/start');
    expect(start).toMatchObject({ missing: ['prompt', 'rawOutput'] });
    expect(start?.type === 'compaction/start' && start.preTokens).toBeGreaterThan(0);
    const summary = events.find((e) => e.type === 'compaction/summary');
    expect(summary).toMatchObject({ encrypted: true });
    const end = events.find((e) => e.type === 'compaction/end');
    expect(end?.type === 'compaction/end' && end.callUsage).toBeTruthy();
    expect(end?.type === 'compaction/end' && end.replacement?.length).toBeGreaterThan(0);
    const spawn = events.find((e) => e.type === 'tool/call' && e.kind === 'subagent');
    const link = events.find((e) => e.type === 'subagent/link');
    expect(link).toMatchObject({ childSessionId: `codex:${CHILD}`, kind: 'spawn' });
    expect(link?.type === 'subagent/link' && link.nativeToolCallId).toBe(
      spawn?.type === 'tool/call' ? spawn.nativeCallId : 'missing',
    );
    // Every step names its request header; the header carries the approval / sandbox policy.
    for (const e of events) if (e.type === 'step/start') expect(e.requestHeaderHash).toBeTruthy();
    const header = events.find((e) => e.type === 'request/header');
    expect(header?.type === 'request/header' && Object.keys(header.params)).toEqual(
      expect.arrayContaining(['model', 'approval_policy', 'sandbox_policy']),
    );
    expect(digest(events)).toMatchSnapshot();
  });

  it('never emits account fields', () => {
    for (const f of [child, parent]) {
      const text = JSON.stringify(parse(f));
      expect(text).not.toContain('creator_account_id');
      expect(text).not.toContain('creator_user_id');
    }
  });
});
