// @vitest-environment happy-dom
import type { RawBodiesStatus, RawBodyResponse } from '@agent-observer/model';
import { afterEach, describe, expect, it } from 'vitest';
import { SID } from '../testing/data';
import { byText, click, type Rendered, render } from '../testing/dom';
import { ExactContext, RawBodiesPage, StepRawBody } from './RawBody';

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

const base = `/api/sessions/${encodeURIComponent(SID)}/steps/3/raw-body`;
const blob = (c: string, size: number) => ({
  hash: c.repeat(64),
  size,
  mediaType: 'application/json',
});
const captured: RawBodyResponse = {
  body: {
    requestId: 'req_1',
    messageId: 'msg_1',
    querySource: 'repl_main_thread',
    model: 'claude-opus-5-5',
    at: 1,
    thread: { type: 'create' },
    request: {
      bytes: 75_254,
      params: { model: 'claude-opus-5-5', max_tokens: 128000, betas: ['a', 'b'], stream: true },
      parts: [
        { kind: 'system', bytes: 2048, blob: blob('1', 2048) },
        { kind: 'tool', name: 'Bash', bytes: 4096, blob: blob('2', 4096) },
        { kind: 'tool', name: 'Read', bytes: 1024, blob: blob('3', 1024) },
        { kind: 'message', role: 'user', bytes: 512, blob: blob('4', 512) },
      ],
    },
    response: { bytes: 1163, blob: blob('5', 1163) },
    exact: {
      messages: 8,
      messageBytes: 42_305,
      systemBytes: 10_785,
      tools: 12,
      toolBytes: 23_091,
      priorResponseBytes: 0,
      complete: true,
    },
  },
};

const STATUS = '/api/raw-bodies/status';
const status = (over: Partial<RawBodiesStatus> = {}): RawBodiesStatus => ({
  dir: '/home/u/.agent-observer/raw-bodies',
  exists: true,
  files: 13,
  bytes: 344_064,
  unindexed: 1,
  envLine: 'export OTEL_LOG_RAW_API_BODIES=file:/home/u/.agent-observer/raw-bodies',
  settingsLine: '"env": { "OTEL_LOG_RAW_API_BODIES": "file:/home/u/.agent-observer/raw-bodies" }',
  maxAgeDays: 30,
  lastExpiry: null,
  everCaptured: true,
  indexLines: 6,
  badLines: 2,
  bodies: { linked: 5, unlinked: 1, expired: 3, pruned: 4, missing: 0, pending: 0 },
  firstAt: 1_794_000_000_000,
  lastAt: 1_794_204_926_796,
  storedBytes: 102_591,
  ...over,
});
/** Capture is in use: the session pages show raw bodies. */
const on = { [STATUS]: status() };

describe('StepRawBody (DOM)', () => {
  it('shows the request by piece with sizes, a piece on demand, the whole JSON, and the response', async () => {
    r = await render(<StepRawBody sessionId={SID} stepSeq={3} />, {
      ...on,
      [base]: captured,
      [`${base}/request`]: { json: { model: 'claude-opus-5-5', messages: [{ role: 'user' }] } },
      [`${base}/response`]: { json: { stop_reason: 'end_turn' } },
      [`/api/blobs/${'2'.repeat(64)}`]: { name: 'Bash', description: 'runs a command' },
    });
    const c = r.container;
    const sections = [...c.querySelectorAll('section')];
    expect(sections.map((s) => s.querySelector('h3')?.textContent)).toEqual([
      '原始请求',
      '原始响应',
    ]);
    const req = sections[0]?.textContent ?? '';
    expect(req).toContain('73.5 KiB');
    expect(req).toContain('repl_main_thread');
    expect(req).toContain('create（完整上下文）');
    expect(req).toContain('max_tokens128000');
    expect(req).toContain('betas2 项');
    expect(req).toContain('system：1 项 · 2.0 KiB');
    expect(req).toContain('tools：2 项 · 5.0 KiB');
    expect(req).toContain('messages：1 项 · 512 B');
    // Nothing is fetched until asked for.
    expect(r.requests).toEqual([STATUS, base]);
    await click(byText(c, 'button', 'tools：')[0]);
    await click(byText(c, 'button', '#1 Bash')[0]);
    expect(r.requests).toContain(`/api/blobs/${'2'.repeat(64)}`);
    await click(byText(sections[0] as Element, 'button', '显示原始 JSON')[0]);
    expect(sections[0]?.textContent).toContain('"model": "claude-opus-5-5"');
    expect(sections[1]?.textContent).toContain('1.1 KiB');
    await click(byText(sections[1] as Element, 'button', '显示原始 JSON')[0]);
    expect(sections[1]?.textContent).toContain('"stop_reason": "end_turn"');
  });

  it('shows nothing and asks nothing per step while raw bodies were never captured', async () => {
    for (const routes of [
      // The directory does not exist, or nothing was ever read from it.
      { [STATUS]: status({ exists: false, everCaptured: false, indexLines: 0 }) },
      { [STATUS]: status({ everCaptured: false, indexLines: 0 }) },
      // A server that has no such status at all.
      {},
    ]) {
      r = await render(
        <>
          <ExactContext sessionId={SID} stepSeq={3} />
          <StepRawBody sessionId={SID} stepSeq={3} />
        </>,
        { ...routes, [base]: captured },
      );
      expect(r.container.textContent).toBe('');
      expect(r.requests).toEqual([STATUS]);
      r.unmount();
      r = undefined;
    }
  });

  it('capture is on but this step has none: one collapsed line, the reason on demand', async () => {
    for (const [absent, short, text] of [
      ['not_captured', '未捕获', '这次调用没有原始请求记录'],
      [
        'expired',
        '已超过保留期限',
        '已超过保留期限（retention.rawBodies.maxAgeDays），原始内容已自动清除',
      ],
      ['file_removed', '文件已不在', '索引里提到的文件在读取之前已经不在了'],
      ['pending', '等待文件写出', '写好后会自动读入（最多等 10 分钟）'],
      ['pruned', '会话已清理', '原始请求随它的内容一起清除了'],
    ] as const) {
      r = await render(<StepRawBody sessionId={SID} stepSeq={3} />, {
        ...on,
        [base]: {
          body: absent === 'not_captured' ? null : { requestId: 'r', querySource: 'sdk', at: 1 },
          absent,
        },
      });
      const c = r.container;
      expect(c.querySelectorAll('section')).toHaveLength(0);
      const line = c.querySelector('[data-testid="raw-body-absent"]');
      expect(line?.textContent, absent).toBe(`▸ 原始请求：无（${short}）`);
      await click(line?.querySelector('button'));
      expect(line?.textContent, absent).toContain(text);
      r.unmount();
      r = undefined;
    }
  });

  it('ExactContext labels the exact numbers of the request and says what the others are', async () => {
    r = await render(<ExactContext sessionId={SID} stepSeq={3} />, { ...on, [base]: captured });
    const text = r.container.querySelector('[data-testid="exact-context"]')?.textContent ?? '';
    expect(text).toContain('精确（取自原始请求）：8 条消息 · 41.3 KiB');
    expect(text).toContain('12 个工具定义 22.5 KiB');
    expect(text).toContain('estimate / items 是按 transcript 估算的');
    expect(text).not.toContain('近似');
    r.unmount();
    // A `continue` request: the part that comes from earlier responses is an approximation.
    // An incomplete thread says the numbers are low; no body, no line.
    const partial = {
      body: {
        ...captured.body,
        exact: { ...captured.body?.exact, complete: false, priorResponseBytes: 2048 },
      },
    };
    r = await render(<ExactContext sessionId={SID} stepSeq={3} />, { ...on, [base]: partial });
    expect(r.container.textContent).toContain('thread 中有一段没有捕获，数字偏小');
    expect(r.container.textContent).toContain(
      '其中 2.0 KiB 是 thread 里此前各次响应的 content，按捕获到的响应计，是近似值',
    );
    r.unmount();
    r = await render(<ExactContext sessionId={SID} stepSeq={3} />, {
      ...on,
      [base]: { body: null, absent: 'not_captured' },
    });
    expect(r.container.textContent).toBe('');
  });
});

describe('RawBodiesPage (DOM)', () => {
  it('shows whether bodies arrive, the line to copy, the directory and that it is never cleaned', async () => {
    r = await render(<RawBodiesPage />, {
      [STATUS]: status({ lastExpiry: { at: 1_794_204_926_796, bodies: 3 } }),
    });
    const text = r.container.textContent ?? '';
    expect(r.container.querySelector('[data-testid="raw-bodies-state"]')?.textContent).toBe(
      '状态：正在接收（已读 6 条索引）',
    );
    const pres = [...r.container.querySelectorAll('pre')].map((p) => p.textContent);
    expect(pres).toEqual([
      'export OTEL_LOG_RAW_API_BODIES=file:/home/u/.agent-observer/raw-bodies',
      '"env": { "OTEL_LOG_RAW_API_BODIES": "file:/home/u/.agent-observer/raw-bodies" }',
    ]);
    expect(text).toContain('agent-observer 不会替你设置，也不会修改 Claude Code 的任何配置');
    expect(text).toContain('项目级和本地的');
    expect(text).toContain('可能随 Claude Code 版本变化');
    expect(text).toContain('13 个，336.0 KiB');
    expect(text).toContain('agent-observer 从不删除或修改这个目录里的文件');
    expect(text).toContain('已挂到步 / 压缩5');
    expect(text).toContain('超过保留期限（30 天），内容已清除3');
    expect(text).toContain('随被清理（prune）的会话一起清除4');
    expect(text).toContain('读不懂的索引行2');
    expect(text).toContain('占用数据库100.2 KiB');
    expect(text).toContain('Codex');
    // It happens by itself, and only in the database.
    expect(text).toMatch(/上次自动清除.*（3 次调用）/);
    const keep = r.container.querySelector('[data-testid="raw-bodies-retention"]')?.textContent;
    expect(keep).toContain('保留 30 天（retention.rawBodies.maxAgeDays，设为 0 表示永久保留）');
    expect(keep).toContain(
      '到期后自动清除——每次扫描结束时检查，不需要运行 prune，也和 retention.auto 无关',
    );
    expect(keep).toContain('被清除的只是数据库里的内容，上面那个目录里的文件不受影响');
    expect(keep).toContain('把期限改大并不会让已经清除的内容自己回来');
    expect(keep).toContain('agent-observer rebuild --raw-bodies');
  });

  it('not set up yet: says so and includes the mkdir; 0 days keeps everything', async () => {
    r = await render(<RawBodiesPage />, {
      [STATUS]: status({
        exists: false,
        files: 0,
        bytes: 0,
        indexLines: 0,
        everCaptured: false,
        maxAgeDays: 0,
        lastAt: null,
      }),
    });
    expect(r.container.querySelector('[data-testid="raw-bodies-state"]')?.textContent).toBe(
      '状态：未开启（目录不存在）',
    );
    expect(r.container.querySelector('pre')?.textContent).toBe(
      'mkdir -p /home/u/.agent-observer/raw-bodies\nexport OTEL_LOG_RAW_API_BODIES=file:/home/u/.agent-observer/raw-bodies',
    );
    expect(r.container.textContent).toContain('上次自动清除还没有');
    expect(
      r.container.querySelector('[data-testid="raw-bodies-retention"]')?.textContent,
    ).toContain('永久保留（retention.rawBodies.maxAgeDays 为 0）');
  });
});
