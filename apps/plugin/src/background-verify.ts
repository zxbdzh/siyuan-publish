/**
 * 本机后台密钥握手。
 * 前端只通过思源本机 broadcast 发随机 challenge（站点和设备 ID，不含任何凭据）；
 * 内核收到后必须用密钥里的设备令牌向发布站 getDevice 核验，成功才回执 ok。
 * 共享存储不参与这次请求/回复，避免同步到其他设备后由另一台内核抢先回执。
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const backgroundVerifyChannel = 'siyuan-publish-kernel-verify';

export type VerificationConfig = { origin: string; deviceId: string; deviceToken: string };
export type VerificationState = 'ready' | 'unconfigured' | 'other-device' | 'invalid' | 'unreachable' | 'timeout';

const requestType = 'siyuan-publish:verify-request';
const resultType = 'siyuan-publish:verify-result';
const challengePattern = /^[A-Za-z0-9_-]{32,64}$/;
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const maxMessage = 4096;

type VerificationSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  onping?: ((event: { data: string }) => void) | null;
  pong?: (data: string) => Promise<void>;
  open(): Promise<void>;
  close(): Promise<void>;
};

type VerificationRequest = { challenge: string; origin: string; deviceId: string };

function verifiedReceipt(request: VerificationRequest, deviceToken: string) {
  // 广播对本机其他插件可见；只有持有相同设备凭据的一方才能为这次随机请求出具成功回执。
  const bytes = new TextEncoder();
  const message = bytes.encode(JSON.stringify([resultType, request.challenge, request.origin, request.deviceId]));
  return bytesToHex(hmac(sha256, bytes.encode(deviceToken), message));
}

function parseRequest(data: unknown): VerificationRequest | undefined {
  if (typeof data !== 'string' || data.length > maxMessage) return;
  try {
    const value = JSON.parse(data) as Record<string, unknown> | null;
    if (!value || value.type !== requestType || typeof value.challenge !== 'string' ||
        !challengePattern.test(value.challenge) || typeof value.origin !== 'string' ||
        !value.origin || value.origin.length > 2048 || typeof value.deviceId !== 'string' ||
        !uuidPattern.test(value.deviceId)) return;
    return { challenge: value.challenge, origin: value.origin, deviceId: value.deviceId };
  } catch { return; }
}

function result(request: VerificationRequest, config: VerificationConfig | 'invalid' | undefined,
  code?: string): string {
  if (!config) return JSON.stringify({ type: resultType, challenge: request.challenge, ok: false, code: 'NO_SECRET' });
  if (config === 'invalid') {
    return JSON.stringify({ type: resultType, challenge: request.challenge, ok: false, code: 'INVALID_MANIFEST' });
  }
  if (config.origin !== request.origin || config.deviceId !== request.deviceId) {
    return JSON.stringify({ type: resultType, challenge: request.challenge, ok: false, code: 'DEVICE_MISMATCH' });
  }
  return code
    ? JSON.stringify({ type: resultType, challenge: request.challenge, ok: false, code })
    : JSON.stringify({ type: resultType, challenge: request.challenge, ok: true,
      origin: config.origin, deviceId: config.deviceId, proof: verifiedReceipt(request, config.deviceToken) });
}

export type VerificationDeps = {
  /** 连接思源本机广播频道；只在当前思源实例内广播。 */
  connect: () => Promise<VerificationSocket>;
  /** 向同一频道回执；失败时保持静默，前端按超时处理。 */
  post: (message: string) => Promise<void>;
  /** 当前内核密钥配置；'invalid' 表示密钥存在但内容损坏。 */
  getConfig: () => VerificationConfig | 'invalid' | undefined;
  /** 用设备令牌向发布站核验；返回固定错误码，成功返回 undefined。 */
  verify: (config: VerificationConfig) => Promise<string | undefined>;
};

export function watchBackgroundVerification(deps: VerificationDeps) {
  let stopped = false;
  let current: VerificationSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;
  // 同一 challenge 可能被重复广播；去重避免重复请求发布站，也避免回执风暴。
  const seen = new Set<string>();

  const close = (socket: VerificationSocket) => {
    socket.onmessage = socket.onerror = socket.onclose = socket.onping = null;
    void socket.close().catch(() => {});
  };
  const retry = () => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void open(); }, delay);
    delay = Math.min(delay * 2, 60_000);
  };
  const handle = async (data: unknown) => {
    const request = parseRequest(data);
    if (!request) return;
    const key = `${request.challenge}:${request.origin}:${request.deviceId}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 200) seen.delete(seen.values().next().value!);
    const config = deps.getConfig();
    if (!config) { await deps.post(result(request, config)); return; }
    if (config === 'invalid') { await deps.post(result(request, config)); return; }
    if (config.origin !== request.origin || config.deviceId !== request.deviceId) {
      await deps.post(result(request, config));
      return;
    }
    let code: string | undefined;
    try { code = await deps.verify(config); } catch { code = 'VERIFY_FAILED'; }
    await deps.post(result(request, config, code));
  };
  const open = async () => {
    let socket: VerificationSocket | undefined;
    try {
      socket = await deps.connect();
      if (stopped) { close(socket); return; }
      const active = current = socket;
      const disconnected = () => {
        if (current !== active) return;
        current = undefined;
        close(active);
        retry();
      };
      active.onerror = active.onclose = disconnected;
      active.onping = ({ data }) => {
        if (current !== active) return;
        const pong = active.pong?.(data);
        if (pong) void pong.catch(disconnected);
      };
      active.onmessage = ({ data }) => {
        if (current === active) void handle(data).catch(() => undefined);
      };
      await active.open();
      if (stopped || current !== active) return;
      delay = 1_000;
    } catch {
      if (socket && current === socket) { current = undefined; close(socket); }
      retry();
    }
  };
  void open();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (current) close(current);
    current = undefined;
  };
}

export type VerifyOptions = {
  origin: string;
  deviceId: string;
  deviceToken: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  createSocket?: (url: string) => WebSocket;
  /** 测试注入；默认取当前页面的同源地址。 */
  location?: { origin: string };
};

function stateForCode(code: unknown): VerificationState {
  return code === 'NO_SECRET' ? 'unconfigured' : code === 'DEVICE_MISMATCH' ? 'other-device' :
    code === 'UNREACHABLE' ? 'unreachable' : code === 'VERIFY_TIMEOUT' ? 'timeout' : 'invalid';
}

/**
 * 前端发起一次本机核验。challenge 只存在本次调用内，消息不含设备令牌；
 * 收到匹配 challenge 的 ok 回执即表示当前内核已用本机密钥向发布站验证成功。
 */
export async function verifyLocalBackground(options: VerifyOptions): Promise<VerificationState> {
  let site: URL;
  try { site = new URL(options.origin); } catch { return 'invalid'; }
  if (site.origin !== options.origin || !uuidPattern.test(options.deviceId) || !/^[A-Za-z0-9_-]{43}$/.test(options.deviceToken)) return 'invalid';
  const base = options.location?.origin ?? (typeof window === 'undefined' ? undefined : window.location.origin);
  if (!base) return 'unreachable';
  let socketUrl: URL;
  try {
    socketUrl = new URL('/ws/broadcast', base);
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    socketUrl.searchParams.set('channel', backgroundVerifyChannel);
  } catch { return 'unreachable'; }
  const fetchFn = options.fetch ?? (typeof fetch === 'undefined' ? undefined : fetch);
  if (!fetchFn) return 'unreachable';
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const challenge = Array.from(crypto.getRandomValues(new Uint8Array(32)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
  const request = JSON.stringify({ type: requestType, challenge, origin: options.origin,
    deviceId: options.deviceId });

  return new Promise<VerificationState>((resolve) => {
    let settled = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (state: VerificationState) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { socket?.close(); } catch { /* 已关闭 */ }
      resolve(state);
    };
    timer = setTimeout(() => finish('timeout'), options.timeoutMs ?? 8_000);
    let active: WebSocket;
    try { active = createSocket(socketUrl.toString()); socket = active; }
    catch { finish('unreachable'); return; }
    active.addEventListener('message', (event) => {
      if (settled || typeof event.data !== 'string' || event.data.length > maxMessage) return;
      let message: Record<string, unknown> | null;
      try { message = JSON.parse(event.data) as Record<string, unknown> | null; } catch { return; }
      if (message?.type !== resultType || message.challenge !== challenge) return;
      if (message.ok === true && message.origin === options.origin && message.deviceId === options.deviceId &&
          message.proof === verifiedReceipt({ challenge, origin: options.origin, deviceId: options.deviceId }, options.deviceToken)) {
        finish('ready');
        return;
      }
      finish(message.ok === false ? stateForCode(message.code) : 'invalid');
    });
    active.addEventListener('error', () => finish('unreachable'));
    active.addEventListener('close', () => finish('unreachable'));
    active.addEventListener('open', () => {
      void fetchFn('/api/broadcast/postMessage', {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: backgroundVerifyChannel, message: request }),
      }).then(async (response) => {
        if (!response.ok) { finish('unreachable'); return; }
        const envelope = await response.json().catch(() => null) as { code?: unknown } | null;
        if (envelope?.code !== 0) finish('unreachable');
      }).catch(() => finish('unreachable'));
    });
  });
}
