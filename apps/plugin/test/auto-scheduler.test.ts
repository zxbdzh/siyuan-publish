import { afterEach, expect, it, vi } from 'vitest';
import { createAutoScheduler } from '../src/auto-scheduler.js';

const id = '20261208120000-test001';
afterEach(() => vi.useRealTimers());

it('连续保存合并，最后一次保存静默 30 秒才检查', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  const scheduler = createAutoScheduler(run);
  scheduler.receive({ kind: 'saved', documentId: id });
  await vi.advanceTimersByTimeAsync(20_000);
  scheduler.receive({ kind: 'saved', documentId: id });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledExactlyOnceWith({ reconcile: false, documentIds: [id] }, expect.any(AbortSignal));
  scheduler.stop();
});

it('同步期间保留事件，成功后合并对账，卸载后停止', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  const scheduler = createAutoScheduler(run);
  scheduler.receive({ kind: 'sync-start' });
  scheduler.receive({ kind: 'saved', documentId: id });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).not.toHaveBeenCalled();
  scheduler.receive({ kind: 'sync-end' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledExactlyOnceWith({ reconcile: true, documentIds: [id] }, expect.any(AbortSignal));
  scheduler.receive({ kind: 'reconcile' });
  scheduler.stop();
  await vi.advanceTimersByTimeAsync(7 * 60 * 60_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it('检查失败后保留待处理文档，执行期间新保存留给下一轮', async () => {
  vi.useFakeTimers();
  const nextId = '20261208120000-test002';
  const first = Promise.withResolvers<void>();
  const run = vi.fn(async () => {}).mockImplementationOnce(() => first.promise);
  const scheduler = createAutoScheduler(run);
  scheduler.receive({ kind: 'saved', documentId: id });
  await vi.advanceTimersByTimeAsync(30_000);
  scheduler.receive({ kind: 'saved', documentId: nextId });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(run).toHaveBeenCalledTimes(1);
  first.reject(new Error('检查失败'));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.[0]).toEqual({ reconcile: false, documentIds: [nextId, id] });
  scheduler.stop();
});
