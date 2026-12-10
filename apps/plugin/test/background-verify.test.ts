import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { backgroundVerifyChannel, verifyLocalBackground, watchBackgroundVerification,
  type VerificationConfig } from '../src/background-verify.js';

const origin = 'https://publish.example.test';
const deviceId = '00000000-0000-4000-8000-000000000001';
const config: VerificationConfig = { origin, deviceId, deviceToken: 'a'.repeat(43) };
const challenge = 'bc'.repeat(32);
const proofFor = (nonce: string) => createHmac('sha256', config.deviceToken)
  .update(JSON.stringify(['siyuan-publish:verify-result', nonce, origin, deviceId])).digest('hex');
const request = JSON.stringify({ type: 'siyuan-publish:verify-request', challenge, origin, deviceId });

function socket() {
  return {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onping: null as ((event: { data: string }) => void) | null,
    open: vi.fn(async () => {}), close: vi.fn(async () => {}), pong: vi.fn(async (_data: string) => {}),
  };
}

it('内核只在密钥匹配且发布站核验成功后回执 ok，消息不含凭据', async () => {
  const active = socket();
  const post = vi.fn(async (_message: string) => {});
  const verify = vi.fn(async () => undefined);
  const stop = watchBackgroundVerification({ connect: async () => active, post, getConfig: () => config, verify });
  await vi.waitFor(() => expect(active.open).toHaveBeenCalledOnce());
  active.onmessage?.({ data: request });
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(verify).toHaveBeenCalledExactlyOnceWith(config);
  expect(JSON.parse(post.mock.calls[0]![0])).toEqual({ type: 'siyuan-publish:verify-result',
    challenge, ok: true, origin, deviceId, proof: proofFor(challenge) });
  expect(post.mock.calls[0]![0]).not.toContain(config.deviceToken);
  // 重复广播同一 challenge 不会重复核验或回执。
  active.onmessage?.({ data: request });
  await Promise.resolve();
  expect(verify).toHaveBeenCalledOnce();
  stop();
  expect(active.close).toHaveBeenCalledOnce();
});

it('密钥缺失、损坏或绑定其他设备时给出固定分类，仍不触发发布站核验', async () => {
  const cases = [
    [{ getConfig: () => undefined, code: 'NO_SECRET' }],
    [{ getConfig: () => 'invalid' as const, code: 'INVALID_MANIFEST' }],
    [{ getConfig: () => ({ ...config, deviceId: '00000000-0000-4000-8000-000000000099' }), code: 'DEVICE_MISMATCH' }],
  ] as const;
  for (const [item] of cases) {
    const active = socket();
    const post = vi.fn(async (_message: string) => {});
    const verify = vi.fn(async () => undefined);
    const stop = watchBackgroundVerification({ connect: async () => active, post, getConfig: item.getConfig, verify });
    await vi.waitFor(() => expect(active.open).toHaveBeenCalledOnce());
    active.onmessage?.({ data: request });
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(JSON.parse(post.mock.calls[0]![0])).toMatchObject({ challenge, ok: false, code: item.code });
    expect(verify).not.toHaveBeenCalled();
    stop();
  }
});

it('发布站核验失败时只回固定错误码', async () => {
  const active = socket();
  const post = vi.fn(async (_message: string) => {});
  const stop = watchBackgroundVerification({ connect: async () => active, post,
    getConfig: () => config, verify: async () => 'UNREACHABLE' });
  await vi.waitFor(() => expect(active.open).toHaveBeenCalledOnce());
  active.onmessage?.({ data: request });
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(JSON.parse(post.mock.calls[0]![0])).toEqual({ type: 'siyuan-publish:verify-result',
    challenge, ok: false, code: 'UNREACHABLE' });
  stop();
});

it('格式不符或非核验消息不回执', async () => {
  const active = socket();
  const post = vi.fn(async (_message: string) => {});
  const stop = watchBackgroundVerification({ connect: async () => active, post, getConfig: () => config,
    verify: async () => undefined });
  await vi.waitFor(() => expect(active.open).toHaveBeenCalledOnce());
  active.onmessage?.({ data: '{}' });
  active.onmessage?.({ data: JSON.stringify({ type: 'other', challenge }) });
  active.onmessage?.({ data: request.replace(challenge, 'short') });
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  stop();
});

class FakeSocket {
  static last: FakeSocket | undefined;
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  closed = false;
  constructor(readonly url: string) { FakeSocket.last = this; }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }
  close() { this.closed = true; }
  emit(type: string, event: unknown) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
}

function uiFixture() {
  FakeSocket.last = undefined;
  let sent = '';
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    sent = String((JSON.parse(String(init?.body)) as { message: string }).message);
    return Response.json({ code: 0, data: { channel: backgroundVerifyChannel } });
  });
  return { fetchMock, sent: () => sent };
}

const verifyOptions = () => ({ ...config, timeoutMs: 200,
  location: { origin: 'http://127.0.0.1:6806' },
  fetch: undefined as unknown as typeof fetch,
  createSocket: (url: string) => new FakeSocket(url) as unknown as WebSocket });

it('前端通过本机广播 challenge 收到匹配回执后才显示 ready', async () => {
  const { fetchMock, sent } = uiFixture();
  const pending = verifyLocalBackground({ ...verifyOptions(), fetch: fetchMock as unknown as typeof fetch });
  const socket = FakeSocket.last!;
  expect(socket.url).toContain('/ws/broadcast?channel=');
  socket.emit('open', {});
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  const message = JSON.parse(sent()) as { challenge: string };
  expect(sent()).not.toContain('deviceToken');
  socket.emit('message', { data: JSON.stringify({ type: 'siyuan-publish:verify-result',
    challenge: message.challenge, ok: true, origin, deviceId, proof: proofFor(message.challenge) }) });
  await expect(pending).resolves.toBe('ready');
  expect(socket.closed).toBe(true);
});

it('challenge 不符或回执失败按 invalid/other-device 处理，无回执超时', async () => {
  const mismatch = uiFixture();
  const pending = verifyLocalBackground({ ...verifyOptions(), fetch: mismatch.fetchMock as unknown as typeof fetch });
  FakeSocket.last!.emit('open', {});
  await vi.waitFor(() => expect(mismatch.fetchMock).toHaveBeenCalledOnce());
  const sentChallenge = (JSON.parse(mismatch.sent()) as { challenge: string }).challenge;
  // challenge 匹配但回执身份不符时不能当作 ready。
  FakeSocket.last!.emit('message', { data: JSON.stringify({ type: 'siyuan-publish:verify-result',
    challenge: sentChallenge, ok: true, origin: 'https://other.example.test', deviceId }) });
  await expect(pending).resolves.toBe('invalid');

  const unsigned = uiFixture();
  const unverified = verifyLocalBackground({ ...verifyOptions(), fetch: unsigned.fetchMock as unknown as typeof fetch });
  FakeSocket.last!.emit('open', {});
  await vi.waitFor(() => expect(unsigned.fetchMock).toHaveBeenCalledOnce());
  FakeSocket.last!.emit('message', { data: JSON.stringify({ type: 'siyuan-publish:verify-result',
    challenge: JSON.parse(unsigned.sent()).challenge, ok: true, origin, deviceId }) });
  await expect(unverified).resolves.toBe('invalid');

  const other = uiFixture();
  const otherPending = verifyLocalBackground({ ...verifyOptions(), fetch: other.fetchMock as unknown as typeof fetch });
  FakeSocket.last!.emit('open', {});
  await vi.waitFor(() => expect(other.fetchMock).toHaveBeenCalledOnce());
  const challengeSent = (JSON.parse(other.sent()) as { challenge: string }).challenge;
  FakeSocket.last!.emit('message', { data: JSON.stringify({ type: 'siyuan-publish:verify-result',
    challenge: challengeSent, ok: false, code: 'DEVICE_MISMATCH' }) });
  await expect(otherPending).resolves.toBe('other-device');

  const timeout = uiFixture();
  const timed = verifyLocalBackground({ ...verifyOptions(), timeoutMs: 5,
    fetch: timeout.fetchMock as unknown as typeof fetch });
  FakeSocket.last!.emit('open', {});
  await expect(timed).resolves.toBe('timeout');
});

it('本地参数不合法或无法建立广播时直接失败', async () => {
  await expect(verifyLocalBackground({ ...config, origin: 'not a url', location: { origin: 'http://127.0.0.1:6806' } }))
    .resolves.toBe('invalid');
  await expect(verifyLocalBackground({ ...verifyOptions(), origin: 'https://other.example.test',
    createSocket: () => { throw new Error('no socket'); } })).resolves.toBe('unreachable');
});
