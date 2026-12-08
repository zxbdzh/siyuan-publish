import { afterEach, expect, it, vi } from 'vitest';
import { parsePublishSignal, watchPublishSignals } from '../src/kernel-events.js';

const id = '20261208120000-test001';
const save = JSON.stringify({ cmd: 'savedoc', code: 0, data: { rootID: id } });

function socket() {
  return {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onping: null as ((event: { data: string }) => void) | null,
    open: vi.fn(async () => {}), close: vi.fn(async () => {}), pong: vi.fn(async (_data: string) => {}),
  };
}

afterEach(() => vi.useRealTimers());

it('只识别有效保存事件和明确的同步状态', () => {
  expect(parsePublishSignal(save)).toEqual({ kind: 'saved', documentId: id });
  for (const [code, kind] of ['sync-start', 'sync-end', 'sync-fail'].entries()) {
    expect(parsePublishSignal(JSON.stringify({ cmd: 'syncing', code }))).toEqual({ kind });
  }
  for (const invalid of [null, 'null', 'truncated', '{}', '{"cmd":"savedoc","code":0,"data":{"rootID":"bad"}}',
    '{"cmd":"syncing","code":"1"}', '{"cmd":"transactions","code":0}']) expect(parsePublishSignal(invalid)).toBeUndefined();
});

it('断线后只重连一次、补查漏收事件，并在卸载后停止', async () => {
  vi.useFakeTimers();
  const first = socket(), second = socket();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const receive = vi.fn();
  const stop = watchPublishSignals(connect, receive);
  await vi.advanceTimersByTimeAsync(0);
  first.onmessage?.({ data: save });
  const stalePing = first.onping;
  stalePing?.({ data: 'heartbeat' });
  expect(first.pong).toHaveBeenCalledExactlyOnceWith('heartbeat');
  const staleError = first.onerror;
  staleError?.();
  staleError?.();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(receive.mock.calls.flat()).toEqual([{ kind: 'reconcile' }, { kind: 'saved', documentId: id }, { kind: 'reconcile' }]);
  second.onerror?.();
  stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(first.close).toHaveBeenCalledOnce();
  expect(second.close).toHaveBeenCalledOnce();
});

it('卸载时正在建立的连接不会在事后订阅', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<ReturnType<typeof socket>>();
  const late = socket();
  const receive = vi.fn();
  watchPublishSignals(() => pending.promise, receive)();
  pending.resolve(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.close).toHaveBeenCalledOnce();
  expect(late.open).not.toHaveBeenCalled();
  expect(receive).not.toHaveBeenCalled();
});
