// @vitest-environment happy-dom
import { focusManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyChange } from '../api/live';
import { byText, click, type Rendered, render, settle } from '../testing/dom';
import { RawView } from './blocks';

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

const RAW = { fileId: 7, line: 4, offset: 120, len: 33 };
const CHANGED = '源文件在上次导入之后有变化，下一次扫描后可以查看原始记录';
const GONE = '原始记录不可用：源文件已删除（或已被清理），或者这不是一条已导入的记录';
const fail = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ error: { code, message } }), { status });
const status = (ingestMode: 'live' | 'manual') => ({ ok: true, ingestMode, job: null });

describe('RawView (DOM)', () => {
  it('409: says the source changed, how to get it back in manual mode, and retries on demand', async () => {
    let answer: () => unknown = () => fail(409, 'source_changed', CHANGED);
    r = await render(<RawView raw={RAW} />, {
      '/api/status': status('manual'),
      '/api/raw': () => answer(),
    });
    const c = r.container;
    await click(byText(c, 'button', 'show line 5')[0]);
    expect(c.querySelector('[role="status"]')?.textContent).toBe(
      `${CHANGED}。现在是手动模式：点「立即扫描」 重试`,
    );
    // Asked once: a 409 is not retried behind the reader's back.
    const asked = () => r?.requests.filter((u) => u.startsWith('/api/raw')).length;
    expect(asked()).toBe(1);
    expect(r.requests.find((u) => u.startsWith('/api/raw'))).toBe(
      '/api/raw?file=7&offset=120&len=33&line=4',
    );
    // Still changed: the retry asks again and the message stays.
    await click(byText(c, 'button', '重试')[0]);
    expect(asked()).toBe(2);
    expect(c.textContent).toContain(CHANGED);
    // After the scan the record is back.
    answer = () => ({ ref: RAW, json: { type: 'user', n: 1 } });
    await click(byText(c, 'button', '重试')[0]);
    expect(asked()).toBe(3);
    expect(c.querySelector('pre')?.textContent).toContain('"type": "user"');
    expect(c.querySelector('[role="status"]')).toBeNull();
  });

  it('409 in live mode: no manual hint; a change event brings the record back by itself', async () => {
    let answer: () => unknown = () => fail(409, 'source_changed', CHANGED);
    r = await render(<RawView raw={RAW} />, {
      '/api/status': status('live'),
      '/api/raw': () => answer(),
    });
    const c = r.container;
    await click(byText(c, 'button', 'show line 5')[0]);
    expect(c.querySelector('[role="status"]')?.textContent).toBe(`${CHANGED} 重试`);
    answer = () => ({ ref: RAW, json: { ok: true } });
    // What the event stream does when ingest wrote something (the next scan read the file).
    await act(async () => {
      if (r) applyChange(r.client, { seq: 2, sessions: [] });
    });
    await settle();
    expect(c.querySelector('pre')?.textContent).toContain('"ok": true');
  });

  it('shows the refusal in a tab that does not have the focus (nothing waits for a retry)', async () => {
    focusManager.setFocused(false);
    try {
      r = await render(<RawView raw={RAW} />, {
        '/api/status': status('live'),
        '/api/raw': () => fail(409, 'source_changed', CHANGED),
      });
      const c = r.container;
      // As in the app, where queries retry by default (the test harness turns that off):
      // a retry waits for the tab to get the focus, and the view would stay on "loading…".
      r.client.setDefaultOptions({ queries: { retry: 3 } });
      await click(byText(c, 'button', 'show line 5')[0]);
      expect(c.textContent).not.toContain('loading…');
      expect(c.querySelector('[role="status"]')?.textContent).toBe(`${CHANGED} 重试`);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('404: 原始记录不可用, with no retry (the source is gone)', async () => {
    r = await render(<RawView raw={RAW} />, {
      '/api/status': status('manual'),
      '/api/raw': () => fail(404, 'not_found', GONE),
    });
    const c = r.container;
    await click(byText(c, 'button', 'show line 5')[0]);
    expect(c.querySelector('[role="status"]')?.textContent?.trim()).toBe(GONE);
    expect(byText(c, 'button', '重试')).toEqual([]);
    expect(r.requests.filter((u) => u.startsWith('/api/raw'))).toHaveLength(1);
  });
});
