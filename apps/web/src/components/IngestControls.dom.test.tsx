// @vitest-environment happy-dom
import type { IngestJobState } from '@agent-observer/model';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { StatusResponse } from '../api/client';
import { SessionList } from '../pages/SessionList';
import { byText, click, type Rendered, render, settle } from '../testing/dom';
import { IngestControls, IngestNotice } from './IngestControls';

/** The header controls and, as in the app, the banner below the header. */
const ui = (
  <>
    <IngestControls />
    <IngestNotice />
  </>
);

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

const status = (over: Partial<StatusResponse> = {}): StatusResponse => ({
  ok: true,
  ingestMode: 'live',
  job: null,
  ingest: { running: true, progress: { phase: 'idle', filesDone: 3, filesTotal: 3 } },
  ...over,
});
const running: IngestJobState = { id: 1, kind: 'scan', state: 'running', startedAt: 1 };
const scanButton = (c: ParentNode) =>
  byText(c, 'button', /立即扫描|扫描中|导入中/)[0] as HTMLButtonElement;
const modeButton = (c: ParentNode, label: string) =>
  byText(c, 'fieldset button', label)[0] as HTMLButtonElement;
/** What `/api/status` answers now. */
let served: StatusResponse | undefined;
/** What the SSE `progress` event does: replace the cached status. */
async function push(next: StatusResponse): Promise<void> {
  served = next;
  await act(async () => {
    r?.client.setQueryData(['status', 'progress'], next);
  });
  await settle();
}

describe('IngestControls (DOM)', () => {
  it('scan now: posts with the custom header, shows progress while running, then the result', async () => {
    served = status();
    r = await render(ui, {
      '/api/status': () => served,
      '/api/ingest/scan': { started: true, job: running },
    });
    const c = r.container;
    // No EventSource in the test environment: the indicator says it is polling.
    expect(c.querySelector('[data-testid="live-indicator"]')?.textContent).toBe('○ polling');
    expect(scanButton(c).textContent).toBe('立即扫描');
    expect(scanButton(c).disabled).toBe(false);
    await click(scanButton(c));
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]).toMatchObject({ path: '/api/ingest/scan', method: 'POST', body: '{}' });
    expect(r.posts[0]?.headers).toMatchObject({
      'content-type': 'application/json',
      'x-agent-observer': '1',
    });
    // Running: disabled, no second request.
    expect(scanButton(c).disabled).toBe(true);
    expect(scanButton(c).textContent).toBe('扫描中…');
    await click(scanButton(c));
    expect(r.posts).toHaveLength(1);
    await push(
      status({
        job: running,
        ingest: { running: true, progress: { phase: 'scan', filesDone: 4, filesTotal: 12 } },
      }),
    );
    expect(scanButton(c).textContent).toBe('扫描中 4/12…');
    // Finished: enabled again, with what the scan did.
    await push(
      status({
        job: {
          ...running,
          state: 'done',
          finishedAt: 2,
          scan: {
            files: 12,
            sessions: 9,
            outcomes: { ingested: 2, rebuilt: 1, unchanged: 8, error: 1 },
            errors: ['/x.jsonl: bad'],
          },
        },
      }),
    );
    expect(scanButton(c).disabled).toBe(false);
    expect(scanButton(c).textContent).toBe('立即扫描');
    expect(c.querySelector('[role="status"]')?.textContent).toBe('已导入 3 · 未变 8 · 错误 1');
  });

  it('shows the server message when the scan is refused (409)', async () => {
    r = await render(ui, {
      '/api/status': status({ ingestMode: 'manual', ingest: { running: false, progress: null } }),
      '/api/ingest/scan': () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'writer_locked',
              message: 'another agent-observer process (pid 4242) is writing to /db',
            },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    });
    const c = r.container;
    await click(scanButton(c));
    // In full, in the banner below the header (not cut to fit, not only in a tooltip).
    const alert = c.querySelector('[role="alert"]');
    expect(alert?.querySelector('span')?.textContent).toBe(
      'another agent-observer process (pid 4242) is writing to /db',
    );
    expect(alert?.querySelector('span')?.className).toContain('whitespace-pre-wrap');
    expect(alert?.querySelector('span')?.className).not.toContain('truncate');
    expect(scanButton(c).disabled).toBe(false);
    // It can be dismissed.
    await click(alert?.querySelector('button'));
    expect(c.querySelector('[role="alert"]')).toBeNull();
  });

  it('mode switch: shows the mode, posts the other one, and says it is not saved', async () => {
    r = await render(ui, {
      '/api/status': status(),
      '/api/ingest/mode': { mode: 'manual' },
    });
    const c = r.container;
    expect(modeButton(c, '实时').getAttribute('aria-pressed')).toBe('true');
    expect(modeButton(c, '手动').getAttribute('aria-pressed')).toBe('false');
    expect(c.querySelector('fieldset')?.getAttribute('title')).toMatch(
      /只对这次运行有效，不会保存.*ingest\.mode.*serve --manual/,
    );
    await click(modeButton(c, '手动'));
    expect(r.posts).toEqual([
      expect.objectContaining({ path: '/api/ingest/mode', body: '{"mode":"manual"}' }),
    ]);
    expect(r.posts[0]?.headers['x-agent-observer']).toBe('1');
    expect(modeButton(c, '手动').getAttribute('aria-pressed')).toBe('true');
    expect(c.querySelector('[data-testid="live-indicator"]')?.textContent).toBe('手动');
    // The current mode's button does nothing.
    expect(modeButton(c, '手动').disabled).toBe(true);
    expect(modeButton(c, '实时').disabled).toBe(false);
  });

  it('a refused switch (lock held elsewhere) keeps the mode and shows why', async () => {
    r = await render(ui, {
      '/api/status': status({ ingestMode: 'manual' }),
      '/api/ingest/mode': () =>
        new Response(
          JSON.stringify({ error: { code: 'writer_locked', message: 'lock is held' } }),
          {
            status: 409,
          },
        ),
    });
    const c = r.container;
    await click(modeButton(c, '实时'));
    expect(c.querySelector('[role="alert"] span')?.textContent).toBe('lock is held');
    expect(modeButton(c, '手动').getAttribute('aria-pressed')).toBe('true');
  });

  it('a failed job says why, in the banner', async () => {
    served = status({
      job: { ...running, state: 'error', finishedAt: 2, error: 'ingest worker exited' },
    });
    r = await render(ui, { '/api/status': () => served });
    expect(r.container.querySelector('[role="status"]')?.textContent).toBe('扫描失败');
    expect(r.container.querySelector('[role="alert"] span')?.textContent).toBe(
      '扫描失败：ingest worker exited',
    );
  });

  it('the empty list says what to do in manual mode', async () => {
    const empty = { sessions: [], nextCursor: null };
    r = await render(<SessionList />, {
      '/api/status': status({ ingestMode: 'manual' }),
      '/api/sessions': empty,
    });
    expect(r.container.textContent).toContain('现在是手动模式，不会自动导入：点顶栏的“立即扫描”');
    expect(r.container.textContent).not.toContain('in the background');
    r.unmount();
    r = await render(<SessionList />, { '/api/status': status(), '/api/sessions': empty });
    expect(r.container.textContent).toContain('imports ~/.claude/projects');
  });

  it('refreshes the page data when a job finishes (manual mode has no other trigger)', async () => {
    served = status({ job: running });
    r = await render(ui, { '/api/status': () => served });
    r.client.setQueryData(['sessions', 'x'], { sessions: [] });
    await push(status({ job: { ...running, state: 'done', finishedAt: 2 } }));
    expect(r.client.getQueryState(['sessions', 'x'])?.isInvalidated).toBe(true);
  });
});
