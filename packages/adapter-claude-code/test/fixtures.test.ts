import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredFile, ObsEvent, RawRecord } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../src/index';

const FIXTURES = join(import.meta.dirname, '../../../fixtures/claude-code');
const SUB = join(FIXTURES, 'subagent/project-2');
const MAIN_UUID = '3edfb073-612d-47e8-bb06-e4dd942889a3';

/** Splits a file into RawRecords exactly like the source reader does (no dependency on it). */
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

function parse(file: DiscoveredFile): { events: ObsEvent[]; safe: number[] } {
  const p = claudeCodeAdapter.createParser({ file, fileId: 1, startOffset: 0, startLine: 0 });
  const events: ObsEvent[] = [];
  const safe: number[] = [];
  for (const r of records(file.path)) {
    events.push(...p.push(r));
    safe.push(p.safePoint().offset);
  }
  events.push(...p.flush());
  return { events, safe };
}

/** tool_use blocks in assistant lines (fixture.json also counts api-request-blob copies). */
function assistantToolUses(path: string): number {
  let n = 0;
  for (const r of records(path)) {
    const j = r.json as { type?: string; message?: { content?: { type?: string }[] } };
    if (j.type !== 'assistant') continue;
    for (const c of j.message?.content ?? []) if (c.type === 'tool_use') n++;
  }
  return n;
}

/** Compact, reviewable digest of an event stream for snapshots. */
function digest(events: ObsEvent[]): string[] {
  return events.map((e) => {
    const at = `L${e.raw.line}`;
    switch (e.type) {
      case 'turn/start':
        return `${at} turn/start ${e.trigger} blocks=${e.blocks.length}`;
      case 'turn/end':
        return `${at} turn/end ${e.status} ${e.durationMs ?? ''}`.trimEnd();
      case 'step/start':
        return `${at} step/start ${e.nativeRequestId?.slice(-6)} ${e.model} hdr=${e.requestHeaderHash?.slice(0, 8) ?? '-'}`;
      case 'step/output':
        return `${at} step/output ${e.nativeRequestId?.slice(-6) ?? 'ctx'} ${e.blocks.map((b) => `${b.role}:${b.kind}`).join(',')}`;
      case 'step/usage':
        return `${at} step/usage ${e.nativeRequestId?.slice(-6)} ${JSON.stringify(e.usage)} ${e.stopReason ?? ''}`.trimEnd();
      case 'tool/call':
        return `${at} tool/call ${e.nativeCallId.slice(-6)} ${e.name} ${e.kind}`;
      case 'tool/result':
        return `${at} tool/result ${e.nativeCallId.slice(-6)} ${e.status}`;
      case 'hook/run':
        return `${at} hook/run ${e.event} ${e.decision ?? ''}`.trimEnd();
      case 'request/header':
        return `${at} request/header ${e.hash.slice(0, 8)} tools=${e.toolNames.length}`;
      case 'subagent/link':
        return `${at} subagent/link ${e.parentSessionId} -> ${e.childSessionId} via ${e.nativeToolCallId ?? '-'}`;
      case 'session/start':
        return `${at} session/start ${e.sessionId}${e.title ? ' titled' : ''}`;
      case 'compaction/start':
        return `${at} compaction/start ${e.trigger} ${e.preTokens}->${e.postTokens} kept=${e.keptNativeIds?.length ?? 0}`;
      case 'unknown':
        return `${at} unknown ${e.recordType}`;
      default:
        return `${at} ${e.type}`;
    }
  });
}

const mainFile: DiscoveredFile = {
  agent: 'claude-code',
  path: join(SUB, `${MAIN_UUID}.jsonl`),
  rootPath: FIXTURES,
  role: 'main',
  codec: 'none',
  nativeSessionId: MAIN_UUID,
};
const subPath = join(SUB, MAIN_UUID, 'subagents/agent-af0903e419966eaf4.jsonl');
const subFile: DiscoveredFile = {
  agent: 'claude-code',
  path: subPath,
  rootPath: FIXTURES,
  role: 'subagent',
  codec: 'none',
  nativeSessionId: MAIN_UUID,
  subagentId: 'af0903e419966eaf4',
  meta: JSON.parse(readFileSync(subPath.replace(/\.jsonl$/, '.meta.json'), 'utf8')),
};
const compactionFile: DiscoveredFile = {
  agent: 'claude-code',
  path: join(FIXTURES, 'compaction/project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl'),
  rootPath: FIXTURES,
  role: 'main',
  codec: 'none',
  nativeSessionId: '84210e8c-5014-42d7-b8ea-af2a43bafdcd',
};

describe('claude-code adapter on fixtures', () => {
  it('matches main and subagent transcripts only', () => {
    expect(claudeCodeAdapter.matches(mainFile)).toBe(true);
    expect(claudeCodeAdapter.matches(subFile)).toBe(true);
    expect(claudeCodeAdapter.matches({ ...subFile, role: 'subagent_meta' })).toBe(false);
    expect(claudeCodeAdapter.matches({ ...mainFile, agent: 'codex' })).toBe(false);
  });

  it('maps the subagent fixture (main transcript)', () => {
    const { events } = parse(mainFile);
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === 'turn/start')).toHaveLength(4);
    expect(types.filter((t) => t === 'turn/end')).toHaveLength(4);
    expect(types.filter((t) => t === 'step/start')).toHaveLength(11);
    expect(types.filter((t) => t === 'tool/call')).toHaveLength(assistantToolUses(mainFile.path));
    expect(types.filter((t) => t === 'tool/result')).toHaveLength(7);
    expect(types.filter((t) => t === 'hook/run')).toHaveLength(19);
    expect(types).not.toContain('unknown');
    const link = events.find((e) => e.type === 'subagent/link');
    expect(link).toMatchObject({
      parentSessionId: `claude:${MAIN_UUID}`,
      childSessionId: `claude:${MAIN_UUID}/agent-af0903e419966eaf4`,
      nativeToolCallId: 'toolu_01X6LttBtZw9VUuG1tFCgiWc',
    });
    // Every step references a request header (api-request-shape is in the window).
    for (const e of events) if (e.type === 'step/start') expect(e.requestHeaderHash).toBeTruthy();
    expect(digest(events)).toMatchSnapshot();
  });

  it('maps the subagent transcript and links it through .meta.json', () => {
    const { events } = parse(subFile);
    const starts = events.filter((e) => e.type === 'turn/start');
    expect(starts.length).toBeGreaterThanOrEqual(2);
    for (const s of starts) expect(s).toMatchObject({ trigger: 'subagent' });
    expect(events.filter((e) => e.type === 'step/start')).toHaveLength(10);
    expect(events.filter((e) => e.type === 'tool/call')).toHaveLength(assistantToolUses(subPath));
    const link = events.find((e) => e.type === 'subagent/link');
    expect(link).toMatchObject({
      parentSessionId: `claude:${MAIN_UUID}`,
      nativeToolCallId: 'toolu_01X6LttBtZw9VUuG1tFCgiWc',
      agentType: 'statusline-setup',
    });
    expect(digest(events)).toMatchSnapshot();
  });

  it('maps compact_boundary and the compact summary', () => {
    const { events } = parse(compactionFile);
    const start = events.find((e) => e.type === 'compaction/start');
    expect(start).toMatchObject({
      trigger: 'auto',
      preTokens: 208861,
      postTokens: 12422,
      durationMs: 30417,
      shadowedUntilNativeId: '3f3bc40a-ce1b-4385-bcb9-30d98e87d099',
      missing: ['prompt', 'rawOutput', 'callUsage'],
    });
    expect(start?.type === 'compaction/start' && start.keptNativeIds).toHaveLength(7);
    const i = events.findIndex((e) => e.type === 'compaction/summary');
    expect(i).toBeGreaterThan(events.indexOf(start as ObsEvent));
    expect(events[i + 1]?.type).toBe('compaction/end');
    expect(events.filter((e) => e.type === 'turn/start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'step/start')).toHaveLength(7);
    expect(digest(events)).toMatchSnapshot();
  });

  it("links the full fixture's kept messages to blocks and tool results by record uuid", () => {
    const full: DiscoveredFile = {
      ...compactionFile,
      path: join(FIXTURES, 'compaction-full/project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl'),
    };
    const { events } = parse(full);
    const start = events.find((e) => e.type === 'compaction/start');
    if (start?.type !== 'compaction/start') throw new Error('no compaction');
    const kept = new Set(start.keptNativeIds);
    const blockIds = new Set(
      events.flatMap((e) =>
        e.type === 'step/output' || e.type === 'turn/start'
          ? e.blocks.map((b) => b.nativeId)
          : e.type === 'tool/result'
            ? [e.nativeId]
            : [],
      ),
    );
    // The assistant records among the kept messages carry their uuid on their blocks.
    expect([...kept].filter((u) => blockIds.has(u)).length).toBeGreaterThan(0);
    for (const e of events) {
      if (e.type === 'step/output' && e.nativeRequestId) {
        for (const b of e.blocks) expect(b.nativeId).toBeTruthy();
      }
      if (e.type === 'tool/result') expect(e.nativeId).toBeTruthy();
    }
  });

  it('walks preservedSegment along parentUuid when preservedMessages is absent', () => {
    const p = claudeCodeAdapter.createParser({
      file: mainFile,
      fileId: 1,
      startOffset: 0,
      startLine: 0,
    });
    const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const recs = [
      {
        type: 'user',
        uuid: u(1),
        parentUuid: null,
        promptSource: 'typed',
        message: { content: 'a' },
      },
      { type: 'user', uuid: u(2), parentUuid: u(1), isMeta: true, message: { content: 'b' } },
      { type: 'user', uuid: u(3), parentUuid: u(2), isMeta: true, message: { content: 'c' } },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: u(4),
        compactMetadata: {
          trigger: 'manual',
          preservedSegment: { headUuid: u(2), anchorUuid: u(5), tailUuid: u(3) },
        },
      },
    ];
    const events = recs.flatMap((json, line) =>
      p.push({ fileId: 1, line, offset: line * 100, len: 99, json }),
    );
    const start = events.find((e) => e.type === 'compaction/start');
    expect(start).toMatchObject({
      trigger: 'manual',
      keptNativeIds: [u(2), u(3)],
      missing: ['prompt', 'rawOutput', 'callUsage', 'tokens'],
    });
  });

  it('emits rendered hook output and tool-result images as context blocks', () => {
    const p = claudeCodeAdapter.createParser({
      file: mainFile,
      fileId: 1,
      startOffset: 0,
      startLine: 0,
    });
    const recs = [
      {
        type: 'attachment',
        uuid: 'h1',
        attachment: { type: 'hook_success', hookEvent: 'SessionStart', content: 'x' },
        rendered: [{ content: 'hook context' }],
        renderedRole: 'user',
      },
      {
        type: 'user',
        uuid: 'r1',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [
                { type: 'text', text: 'shot' },
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
                },
              ],
            },
          ],
        },
      },
    ];
    const events = recs
      .flatMap((json, line) => p.push({ fileId: 1, line, offset: line * 100, len: 99, json }))
      .filter((e) => e.type !== 'session/start');
    expect(events.map((e) => e.type)).toEqual([
      'hook/run',
      'step/output',
      'tool/result',
      'step/output',
    ]);
    expect(events[1]).toMatchObject({
      blocks: [{ role: 'user', kind: 'attachment', text: 'hook context', nativeId: 'h1' }],
    });
    expect(events[3]).toMatchObject({
      blocks: [{ role: 'tool', kind: 'image', toolCallId: 'toolu_1', nativeId: 'r1' }],
    });
  });

  it('reports non-cached input as usage.input', () => {
    const { events } = parse(mainFile);
    const u = events.find((e) => e.type === 'step/usage');
    expect(u?.type === 'step/usage' && u.usage).toEqual({
      input: 2,
      output: 127,
      cacheRead: 24896,
      cacheWrite: 18149,
      reasoning: 0,
    });
  });

  it('keeps the safe point at turn boundaries and never moves it backwards', () => {
    const { events, safe } = parse(mainFile);
    for (let i = 1; i < safe.length; i++)
      expect(safe[i]).toBeGreaterThanOrEqual(safe[i - 1] as number);
    const ends = events.filter((e) => e.type === 'turn/end');
    const last = ends.at(-1) as ObsEvent;
    expect(safe.at(-1)).toBeGreaterThanOrEqual(last.raw.offset + last.raw.len + 1);
  });

  it('turns unknown records into unknown events and skips unparsable lines', () => {
    const p = claudeCodeAdapter.createParser({
      file: mainFile,
      fileId: 1,
      startOffset: 0,
      startLine: 0,
    });
    const ev = p.push({
      fileId: 1,
      line: 0,
      offset: 0,
      len: 10,
      json: { type: 'brand-new', x: 1 },
    });
    expect(ev.map((e) => e.type)).toEqual(['session/start', 'unknown']);
    expect(ev[1]).toMatchObject({ recordType: 'brand-new', json: { type: 'brand-new', x: 1 } });
    expect(
      p.push({ fileId: 1, line: 1, offset: 11, len: 3, json: undefined, parseError: 'x' }),
    ).toEqual([]);
  });
});
