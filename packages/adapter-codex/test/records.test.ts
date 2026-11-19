/** Small synthetic cases per record type (rollout formats not covered by the fixture). */
import type { DiscoveredFile, ObsEvent, RawRecord } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from '../src/index';

const ID = '00000000-0000-4000-8000-0000000000aa';
const PARENT = '00000000-0000-4000-8000-0000000000bb';
const file = (codec: 'none' | 'zstd' = 'none'): DiscoveredFile => ({
  agent: 'codex',
  path: `/x/rollout-2026-01-01T00-00-00-${ID}.jsonl${codec === 'zstd' ? '.zst' : ''}`,
  rootPath: '/x',
  role: 'main',
  codec,
  nativeSessionId: ID,
});

let ts = 0;
const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ts++)).toISOString();
const meta = (extra: Record<string, unknown> = {}) => ({
  type: 'session_meta',
  payload: {
    id: ID,
    cwd: '/w',
    cli_version: '0.150.0',
    base_instructions: { text: 'be good' },
    ...extra,
  },
});
const ri = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });
const ev = (payload: Record<string, unknown>) => ({ type: 'event_msg', payload });
const usage = (input: number, cached: number, output: number, reasoning = 0) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: input + output,
});
const tc = (u: Record<string, unknown>) =>
  ev({
    type: 'token_count',
    info: { last_token_usage: u, total_token_usage: u, model_context_window: 1000 },
  });
const tur = (id: string, u: Record<string, unknown>) => ({
  type: 'token_usage_record',
  payload: { thread_id: ID, response_id: id, usage: u },
});

function run(
  lines: unknown[],
  codec: 'none' | 'zstd' = 'none',
  final = false,
): { events: ObsEvent[]; safe: number[] } {
  const p = codexAdapter.createParser({
    file: file(codec),
    fileId: 1,
    startOffset: 0,
    startLine: 0,
  });
  const events: ObsEvent[] = [];
  const safe: number[] = [];
  let offset = 0;
  lines.forEach((l, line) => {
    const json = { timestamp: at(), ...(l as object) };
    const len = JSON.stringify(json).length;
    const r: RawRecord = { fileId: 1, line, offset, len, json };
    offset += len + 1;
    events.push(...p.push(r));
    safe.push(p.safePoint().offset);
  });
  // Whether the file is finished is said at the flush (its session may end without a byte).
  events.push(...p.flush(final));
  return { events, safe };
}

const types = (e: ObsEvent[]) => e.map((x) => x.type);

describe('codex records', () => {
  it('older rollouts whose first token_count is missing: the buffer splits at the tool output', () => {
    const { events } = run([
      meta(),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      ri({ type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' }),
      // no token_count for the first request
      ri({ type: 'function_call_output', call_id: 'c1', output: 'a b' }),
      ri({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }),
      tc(usage(150, 100, 5)),
      ev({ type: 'task_complete', last_agent_message: 'done' }),
    ]);
    const seq = events
      .filter((e) =>
        ['step/start', 'tool/call', 'tool/result', 'step/output', 'step/usage'].includes(e.type),
      )
      .map((e) => e.type);
    // Step 1: the call (no usage), then its result; step 2: the answer with the usage.
    expect(seq).toEqual([
      'step/start',
      'step/output',
      'tool/call',
      'tool/result',
      'step/start',
      'step/output',
      'step/usage',
    ]);
    expect(events.find((e) => e.type === 'step/usage')).toMatchObject({
      usage: { input: 50, cacheRead: 100, output: 5 },
    });
  });

  it('older rollouts: token_count closes steps; function outputs with metadata.exit_code; user prompt without task_started', () => {
    const { events } = run([
      meta(),
      {
        type: 'turn_context',
        payload: {
          model: 'gpt-x',
          effort: 'low',
          approval_policy: 'on-request',
          sandbox_policy: { type: 'workspace-write' },
        },
      },
      ri({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }],
      }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] }),
      ev({ type: 'user_message', message: 'list files' }),
      ri({
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'thinking about ls' }],
      }),
      ri({ type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' }),
      tc(usage(100, 40, 10, 4)),
      ev({
        type: 'exec_command_end',
        call_id: 'c1',
        exit_code: 2,
        duration: { secs: 1, nanos: 5e8 },
        aggregated_output: 'no such file',
      }),
      ri({
        type: 'function_call_output',
        call_id: 'c1',
        output: '{"output":"no such file","metadata":{"exit_code":2,"duration_seconds":1.5}}',
      }),
      tc(usage(100, 40, 10, 4)), // repeat: ignored
      ri({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }),
      tc(usage(150, 100, 5)),
      ev({ type: 'task_complete', last_agent_message: 'done' }),
    ]);
    expect(types(events)).not.toContain('unknown');
    const start = events.find((e) => e.type === 'turn/start');
    expect(start).toMatchObject({ trigger: 'human' });
    expect(start?.type === 'turn/start' && start.blocks[0]?.text).toBe('list files');
    const usages = events.filter((e) => e.type === 'step/usage');
    expect(usages).toHaveLength(2);
    expect(usages[0]).toMatchObject({
      usage: { input: 60, cacheRead: 40, output: 10, reasoning: 4 },
    });
    const result = events.find((e) => e.type === 'tool/result');
    expect(result).toMatchObject({
      status: 'error',
      exitCode: 2,
      durationMs: 1500,
      extra: { commands: [{ exitCode: 2 }] },
    });
    const call = events.find((e) => e.type === 'tool/call');
    expect(call).toMatchObject({ name: 'shell', kind: 'shell', input: { command: ['ls'] } });
    const reasoning = events
      .flatMap((e) => (e.type === 'step/output' ? e.blocks : []))
      .find((b) => b.kind === 'reasoning');
    expect(reasoning).toMatchObject({ text: 'thinking about ls', flags: [] });
    const header = events.find((e) => e.type === 'request/header');
    expect(header).toMatchObject({
      params: { approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } },
    });
    expect(types(events).at(-1)).toBe('turn/end');
  });

  it('an orphan token_usage_record before `compacted` is the compaction call; otherwise an empty step', () => {
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1', turn_attribution: { turn_trigger: 'user' } }),
      ri({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
        id: 'm1',
      }),
      ri({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'yo' }],
        id: 'm2',
      }),
      tur('resp_a', usage(500, 0, 20)),
      tur('resp_b', usage(10, 0, 3)), // no outputs: an empty step
      ri({ type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'xx' }),
      tur('resp_c', usage(600, 500, 30, 30)),
      tur('resp_cmp', usage(700, 600, 80)),
      {
        type: 'compacted',
        payload: {
          message: '',
          compaction_response_id: 'resp_cmp',
          replacement_history: [
            {
              type: 'message',
              id: 'm1',
              role: 'user',
              content: [{ type: 'input_text', text: 'hi' }],
            },
            {
              type: 'message',
              id: 'dev_new',
              role: 'developer',
              content: [{ type: 'input_text', text: 'rules' }],
            },
            { type: 'compaction', id: 'cmp_1', encrypted_content: 'zz' },
          ],
        },
      },
      ev({ type: 'turn_aborted', reason: 'interrupted' }),
    ]);
    const steps = events.filter((e) => e.type === 'step/start');
    expect(steps.map((s) => (s.type === 'step/start' ? s.nativeRequestId : ''))).toEqual([
      'resp_a',
      'resp_b',
      'resp_c',
    ]);
    const reasoning = events
      .flatMap((e) => (e.type === 'step/output' ? e.blocks : []))
      .find((b) => b.kind === 'reasoning');
    expect(reasoning?.flags).toContain('encrypted');
    expect(events.find((e) => e.type === 'compaction/start')).toMatchObject({
      trigger: 'auto',
      preTokens: 700,
      keptNativeIds: ['m1', 'dev_new'],
      missing: ['prompt', 'rawOutput'],
    });
    expect(events.find((e) => e.type === 'compaction/summary')).toMatchObject({ encrypted: true });
    const end = events.find((e) => e.type === 'compaction/end');
    expect(end).toMatchObject({
      callResponseId: 'resp_cmp',
      callUsage: { input: 100, cacheRead: 600, output: 80 },
    });
    expect(
      end?.type === 'compaction/end' &&
        end.replacement?.every((b) => b.flags?.includes('replayed')),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', status: 'interrupted' });
  });

  it('older compacted records carry the summary in clear text; unknown records are scrubbed', () => {
    const { events } = run([
      meta({ creator_account_id: 'acct-secret', creator_user_id: 'user-secret' }),
      { type: 'compacted', payload: { message: 'summary of the work', replacement_history: [] } },
      { type: 'brand_new_record', payload: { creator_account_id: 'acct-secret', x: 1 } },
      ev({ type: 'brand_new_event' }),
      ri({ type: 'brand_new_item' }),
    ]);
    expect(events.find((e) => e.type === 'compaction/summary')).toMatchObject({
      text: 'summary of the work',
      encrypted: false,
    });
    expect(events.find((e) => e.type === 'compaction/start')).toMatchObject({
      trigger: 'unknown',
      missing: ['prompt', 'rawOutput', 'callUsage', 'tokens'],
    });
    const unknown = events.filter((e) => e.type === 'unknown');
    expect(unknown.map((u) => (u.type === 'unknown' ? u.recordType : ''))).toEqual([
      'brand_new_record',
      'event_msg/brand_new_event',
      'response_item/brand_new_item',
    ]);
    expect(JSON.stringify(events)).not.toContain('acct-secret');
    expect(JSON.stringify(events)).not.toContain('user-secret');
  });

  it('local_shell_call, web_search_call, custom apply_patch with a FileChange, spawn links', () => {
    const { events } = run([
      meta({
        parent_thread_id: PARENT,
        agent_role: 'worker',
        agent_nickname: 'Bob',
        agent_path: '/root/w',
      }),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({
        type: 'agent_message',
        author: '/root',
        recipient: '/root/w',
        content: [{ type: 'input_text', text: 'do it' }],
      }),
      ri({
        type: 'local_shell_call',
        call_id: 'ls1',
        status: 'completed',
        action: { type: 'exec', command: ['pwd'] },
      }),
      ri({
        type: 'web_search_call',
        id: 'ws1',
        status: 'completed',
        action: { type: 'search', query: 'q' },
      }),
      tur('r1', usage(50, 0, 5)),
      ri({ type: 'function_call_output', call_id: 'ls1', output: '/w' }),
      ri({
        type: 'custom_tool_call',
        call_id: 'p1',
        name: 'apply_patch',
        input: '*** Begin Patch',
      }),
      tur('r2', usage(60, 50, 5)),
      ev({
        type: 'item_completed',
        item: {
          type: 'FileChange',
          changes: { '/w/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b' } },
          status: 'completed',
        },
      }),
      ri({ type: 'custom_tool_call_output', call_id: 'p1', output: 'Success' }),
      ri({
        type: 'function_call',
        name: 'spawn_agent',
        namespace: 'collaboration',
        arguments: '{}',
        call_id: 's1',
      }),
      tur('r3', usage(70, 60, 5)),
      ev({
        type: 'item_completed',
        item: {
          type: 'SubAgentActivity',
          kind: 'started',
          id: 's1',
          agent_thread_id: '00000000-0000-4000-8000-0000000000cc',
        },
      }),
      ri({ type: 'function_call_output', call_id: 's1', output: '{"task_name":"/root/w/x"}' }),
      ev({ type: 'task_complete', duration_ms: 1234, time_to_first_token_ms: 56 }),
    ]);
    expect(types(events)).not.toContain('unknown');
    expect(events.find((e) => e.type === 'turn/start')).toMatchObject({ trigger: 'subagent' });
    expect(events.find((e) => e.type === 'session/start')).toMatchObject({
      parent: { nativeId: PARENT, kind: 'spawn' },
      agentType: 'worker',
      agentName: 'Bob',
    });
    const calls = events.filter((e) => e.type === 'tool/call');
    expect(calls.map((c) => (c.type === 'tool/call' ? [c.name, c.kind] : []))).toEqual([
      ['local_shell', 'shell'],
      ['web_search', 'builtin'],
      ['apply_patch', 'custom'],
      ['collaboration.spawn_agent', 'subagent'],
    ]);
    const patch = events.find((e) => e.type === 'tool/result' && e.nativeCallId === 'p1');
    expect(patch).toMatchObject({ extra: { changes: [{ path: '/w/a.txt', type: 'update' }] } });
    const links = events.filter((e) => e.type === 'subagent/link');
    expect(links).toHaveLength(2);
    expect(links[1]).toMatchObject({
      childSessionId: 'codex:00000000-0000-4000-8000-0000000000cc',
      nativeToolCallId: 's1',
    });
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', durationMs: 1234, ttftMs: 56 });
  });

  it('image_generation_call completes from its item (no output record), or with its turn', () => {
    const img = 'A'.repeat(4096);
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'draw' }] }),
      ri({
        type: 'image_generation_call',
        id: 'ig1',
        status: 'completed',
        revised_prompt: 'a cat',
        result: img,
      }),
      ri({ type: 'image_generation_call', id: 'ig2', status: 'generating' }),
      tur('r1', usage(50, 0, 5)),
      ev({ type: 'task_complete', duration_ms: 10 }),
    ]);
    expect(types(events)).not.toContain('unknown');
    const call = events.find((e) => e.type === 'tool/call' && e.nativeCallId === 'ig1');
    expect(call).toMatchObject({ name: 'image_generation', input: { revised_prompt: 'a cat' } });
    // The base64 image is never the call's input or text.
    expect(JSON.stringify(events)).not.toContain(img);
    const done = events.find((e) => e.type === 'tool/result' && e.nativeCallId === 'ig1');
    expect(done).toMatchObject({ status: 'ok', output: '[image: 3 KiB]' });
    const cut = events.find((e) => e.type === 'tool/result' && e.nativeCallId === 'ig2');
    expect(cut).toMatchObject({ status: 'interrupted' });
  });

  it('keeps output items buffered across flush for a live .jsonl, emits them for a finished .zst', () => {
    const lines = [
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      ri({ type: 'reasoning', id: 'rs', summary: [] }),
    ];
    const live = run(lines);
    expect(types(live.events)).not.toContain('step/start');
    const done = run(lines, 'zstd');
    expect(types(done.events)).toContain('step/start');
    // The safe point stays at the start of the open turn.
    expect(live.safe.at(-1)).toBe(live.safe[1]);
  });

  it('a fork copies its parent meta and history: ignored / context only', () => {
    const { events } = run([
      meta({ forked_from_id: PARENT, subagent_history_start_ordinal: 4 }),
      { ordinal: 1, type: 'session_meta', payload: { id: PARENT, cwd: '/p' } },
      { ordinal: 2, ...ev({ type: 'task_started', turn_id: 'old' }) },
      {
        ordinal: 3,
        ...ri({
          type: 'message',
          role: 'assistant',
          id: 'old_a',
          content: [{ type: 'output_text', text: 'earlier' }],
        }),
      },
      { ordinal: 4, ...ev({ type: 'task_started', turn_id: 'new' }) },
      {
        ordinal: 5,
        ...ri({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'continue' }],
        }),
      },
      { ordinal: 6, ...ev({ type: 'task_complete' }) },
    ]);
    expect(events.filter((e) => e.type === 'session/start')).toHaveLength(1);
    expect(events.find((e) => e.type === 'session/start')).toMatchObject({
      parent: { nativeId: PARENT, kind: 'fork' },
    });
    expect(events.filter((e) => e.type === 'turn/start')).toHaveLength(1);
    const replayed = events.find((e) => e.type === 'step/output');
    expect(replayed).toMatchObject({
      blocks: [{ role: 'assistant', flags: ['replayed'], nativeId: 'old_a' }],
    });
    expect(types(events)).not.toContain('step/start');
  });

  it('token_usage_record era: tools run mid-response; outputs and messages wait behind the step', () => {
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      ri({ type: 'reasoning', id: 'rs1', summary: [] }),
      ri({
        type: 'custom_tool_call',
        call_id: 'a',
        name: 'exec',
        input: 'tools.exec_command({cmd:"ls"})',
      }),
      ri({ type: 'custom_tool_call_output', call_id: 'a', output: 'x' }),
      ri({
        type: 'agent_message',
        author: '/root/w',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'fyi' }],
      }),
      ri({
        type: 'web_search_call',
        id: 'ws1',
        status: 'completed',
        action: { type: 'search', query: 'q' },
      }),
      ri({
        type: 'custom_tool_call',
        call_id: 'b',
        name: 'exec',
        input: 'tools.exec_command({cmd:"pwd"})',
      }),
      tur('r1', usage(100, 0, 10)),
      tc(usage(100, 0, 10)),
      ri({ type: 'custom_tool_call_output', call_id: 'b', output: 'y' }),
      tc(usage(5, 0, 1)), // a token_count after usage records: ignored
      ev({ type: 'task_complete' }),
    ]);
    const kinds = events.map((e) =>
      e.type === 'step/start' ? `start:${e.nativeRequestId ?? '-'}` : e.type,
    );
    expect(kinds.filter((k) => k.startsWith('start'))).toEqual(['start:r1']);
    expect(events.filter((e) => e.type === 'step/usage')).toHaveLength(1);
    // The output of `a`, the message and the search result follow the step's usage.
    const usageAt = kinds.indexOf('step/usage');
    const resA = events.findIndex((e) => e.type === 'tool/result' && e.nativeCallId === 'a');
    expect(resA).toBeGreaterThan(usageAt);
    expect(
      events
        .filter((e) => e.type === 'tool/call')
        .map((e) => (e.type === 'tool/call' ? e.name : '')),
    ).toEqual(['exec', 'web_search', 'exec']);
  });

  it('a usage record taken by the following compaction is not a step (no double count)', () => {
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      tur('r0', usage(50, 0, 5)),
      ri({ type: 'reasoning', id: 'rs1', summary: [] }),
      tc(usage(50, 0, 5)),
      ri({
        type: 'agent_message',
        author: '/root/w',
        content: [{ type: 'input_text', text: 'hi' }],
      }),
      ri({ type: 'reasoning', id: 'rs2', summary: [] }),
      tur('rX', usage(300, 0, 40)),
      {
        type: 'compacted',
        payload: { message: '', compaction_response_id: 'rX', replacement_history: [] },
      },
      ev({ type: 'task_complete' }),
    ]);
    const ids = events.flatMap((e) => (e.type === 'step/start' ? [e.nativeRequestId ?? '-'] : []));
    expect(ids).toEqual(['r0', '-']);
    const total = events.flatMap((e) => (e.type === 'step/usage' ? [e.usage.input ?? 0] : []));
    expect(total).toEqual([50]);
    expect(events.find((e) => e.type === 'compaction/end')).toMatchObject({
      callUsage: { input: 300 },
    });
  });

  it('a step closed before the era is known takes its usage record id', () => {
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      ri({ type: 'reasoning', id: 'rs1', summary: [] }),
      ri({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'actually, stop' }],
      }),
      tur('r1', usage(10, 0, 1)),
    ]);
    expect(events.find((e) => e.type === 'step/usage')).toMatchObject({ nativeRequestId: 'r1' });
  });

  it('hosted web searches recorded only as item_completed become tool calls (once)', () => {
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'search' }] }),
      ev({
        type: 'item_completed',
        item: {
          type: 'WebSearch',
          id: 'exec-1',
          query: 'q',
          action: { type: 'search', queries: ['q'] },
        },
      }),
      ev({ type: 'item_completed', item: { type: 'WebSearch', id: 'exec-1', query: 'q' } }),
      tur('r1', usage(10, 0, 1)),
      ev({ type: 'task_complete' }),
    ]);
    const calls = events.filter((e) => e.type === 'tool/call');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      name: 'web_search',
      nativeCallId: 'exec-1',
      nativeRequestId: 'r1',
    });
    expect(events.find((e) => e.type === 'tool/result')).toMatchObject({
      nativeCallId: 'exec-1',
      status: 'ok',
    });
  });

  it('CommandExecution / FileChange go to the one open exec call or the matching one, else nowhere', () => {
    const exec = (id: string, cmd: string) =>
      ri({
        type: 'function_call',
        name: 'exec_command',
        call_id: id,
        arguments: JSON.stringify({ cmd }),
      });
    const ce = (cmd: string) =>
      ev({
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          id: 'exec-x',
          command: ['/bin/zsh', '-lc', cmd],
          exit_code: 0,
          aggregated_output: cmd,
          source: 'unified_exec_startup',
        },
      });
    const { events } = run([
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      exec('c1', 'ls -la'),
      exec('c2', 'git status'),
      ce('git status'), // matches c2
      ce('make build'), // two exec calls open, no match: dropped
      ri({
        type: 'function_call',
        name: 'spawn_agent',
        namespace: 'collaboration',
        call_id: 's1',
        arguments: '{}',
      }),
      tur('r1', usage(10, 0, 1)),
      ri({ type: 'function_call_output', call_id: 'c2', output: 'clean' }),
      ce('whoami'), // c1 is now the only open exec call
      ri({ type: 'function_call_output', call_id: 'c1', output: 'files' }),
      ce('late background'), // nothing open: dropped
      ev({ type: 'task_complete' }),
    ]);
    const extra = (id: string) =>
      events.find((e) => e.type === 'tool/result' && e.nativeCallId === id) as {
        extra?: { commands?: { output?: string }[] };
      };
    expect(extra('c2').extra?.commands?.map((c) => c.output)).toEqual(['git status']);
    expect(extra('c1').extra?.commands?.map((c) => c.output)).toEqual(['whoami']);
  });

  it("an inherited compacted replaces the fork's earlier inherited context", () => {
    const { events } = run([
      meta({ forked_from_id: PARENT, subagent_history_start_ordinal: 5 }),
      {
        ordinal: 1,
        ...ri({
          type: 'message',
          role: 'user',
          id: 'old1',
          content: [{ type: 'input_text', text: 'before' }],
        }),
      },
      {
        ordinal: 2,
        type: 'compacted',
        payload: {
          message: '',
          replacement_history: [
            {
              type: 'message',
              id: 'kept',
              role: 'user',
              content: [{ type: 'input_text', text: 'kept' }],
            },
          ],
        },
      },
      {
        ordinal: 3,
        ...ri({
          type: 'message',
          role: 'assistant',
          id: 'after',
          content: [{ type: 'output_text', text: 'after' }],
        }),
      },
      { ordinal: 5, ...ev({ type: 'task_started', turn_id: 'new' }) },
      {
        ordinal: 6,
        ...ri({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'continue' }],
        }),
      },
      { ordinal: 7, ...ev({ type: 'task_complete' }) },
    ]);
    const replayed = events
      .flatMap((e) => (e.type === 'step/output' ? e.blocks : []))
      .filter((b) => b.flags?.includes('replayed'))
      .map((b) => b.nativeId);
    expect(replayed).toEqual(['kept', 'after']);
    expect(types(events)).not.toContain('compaction/start');
  });

  it("a spawned thread's first turn is a subagent turn whatever its attribution", () => {
    const { events } = run([
      meta({ parent_thread_id: PARENT }),
      ev({ type: 'task_started', turn_id: 't1', turn_attribution: { turn_trigger: 'user' } }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'task' }] }),
      ev({ type: 'task_complete' }),
      ev({ type: 'task_started', turn_id: 't2', turn_attribution: { turn_trigger: 'user' } }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'more' }] }),
      ev({ type: 'task_complete' }),
    ]);
    expect(events.flatMap((e) => (e.type === 'turn/start' ? [e.trigger] : []))).toEqual([
      'subagent',
      'human',
    ]);
  });

  it('a .jsonl that is not live (final) emits its last step on flush; legacy output truncation is flagged', () => {
    const lines = [
      meta(),
      ev({ type: 'task_started', turn_id: 't1' }),
      ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }),
      ri({
        type: 'function_call',
        name: 'shell',
        call_id: 'c1',
        arguments: '{"command":["cat","big"]}',
      }),
      ev({
        type: 'exec_command_end',
        call_id: 'c1',
        exit_code: 0,
        aggregated_output: 'x'.repeat(70_000),
      }),
      ri({ type: 'function_call_output', call_id: 'c1', output: 'x' }),
    ];
    expect(types(run(lines).events)).not.toContain('step/start');
    const done = run(lines, 'none', true).events;
    expect(types(done)).toContain('step/start');
    expect(done.find((e) => e.type === 'tool/result')).toMatchObject({
      extra: { commands: [{ outputTruncated: true }] },
    });
    // One parser, flushed while the session is live and again once it has ended: the second
    // flush emits exactly what a parser that only ever saw the finished file emits.
    const p = codexAdapter.createParser({
      file: file('none'),
      fileId: 1,
      startOffset: 0,
      startLine: 0,
    });
    const seen: ObsEvent[] = [];
    let offset = 0;
    lines.forEach((l, line) => {
      const json = { timestamp: at(), ...(l as object) };
      const len = JSON.stringify(json).length;
      seen.push(...p.push({ fileId: 1, line, offset, len, json }));
      offset += len + 1;
    });
    expect(p.flush()).toEqual([]);
    expect(p.flush(false)).toEqual([]);
    const late = [...seen, ...p.flush(true)];
    expect(types(late)).toEqual(types(done));
    // A `.zst` is finished whatever the flush is told.
    expect(types(run(lines, 'zstd').events)).toEqual(types(done));
  });
});
