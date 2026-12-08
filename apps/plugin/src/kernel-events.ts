export type PublishSignal = { kind: 'saved'; documentId: string } | { kind: 'sync-start' | 'sync-end' | 'sync-fail' | 'reconcile' };

const documentIdPattern = /^\d{14}-[a-z0-9]{7}$/;

export function parsePublishSignal(frame: unknown): PublishSignal | undefined {
  if (typeof frame !== 'string') return;
  try {
    const message = JSON.parse(frame) as { cmd?: unknown; code?: unknown; data?: { rootID?: unknown } } | null;
    if (message?.cmd === 'savedoc' && message.code === 0 && typeof message.data?.rootID === 'string' &&
        documentIdPattern.test(message.data.rootID)) return { kind: 'saved', documentId: message.data.rootID };
    if (message?.cmd !== 'syncing') return;
    if (message.code === 0) return { kind: 'sync-start' };
    if (message.code === 1) return { kind: 'sync-end' };
    if (message.code === 2) return { kind: 'sync-fail' };
  } catch { /* 内部广播格式不兼容时忽略，启动和低频核对仍可补漏。 */ }
}

type KernelSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  onping: ((event: { data: string }) => void) | null;
  pong(data: string): Promise<void>;
  open(): Promise<void>;
  close(): Promise<void>;
};

export function watchPublishSignals(connect: () => Promise<KernelSocket>, receive: (signal: PublishSignal) => void) {
  let stopped = false;
  let current: KernelSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;

  const close = (socket: KernelSocket) => {
    // 插件主动关闭也可能收到 onerror；先解绑，避免卸载后重新连接。
    socket.onmessage = socket.onerror = socket.onclose = socket.onping = null;
    void socket.close().catch(() => {});
  };
  const retry = () => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void open(); }, delay);
    delay = Math.min(delay * 2, 60_000);
  };
  const open = async () => {
    let socket: KernelSocket | undefined;
    try {
      socket = await connect();
      if (stopped) { close(socket); return; }
      const active = current = socket;
      const disconnected = () => {
        if (current !== active) return;
        current = undefined;
        close(active);
        retry();
      };
      active.onerror = active.onclose = disconnected;
      // 内核沙箱不会替插件应答服务端心跳，空闲时也必须保持主消息连接。
      active.onping = ({ data }) => {
        if (current === active) void active.pong(data).catch(disconnected);
      };
      active.onmessage = ({ data }) => {
        const signal = parsePublishSignal(data);
        if (current === active && signal) receive(signal);
      };
      await active.open();
      if (stopped || current !== active) return;
      delay = 1_000;
      // 主消息连接不补发断线期间的事件，每次连上都请求一次内容核对。
      receive({ kind: 'reconcile' });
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
