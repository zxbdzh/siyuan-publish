export type CreatedDocument = { documentId: string; notebookId: string; treePath: string };
export type MovedDocument = CreatedDocument;

export type PublishSignal =
  | { kind: 'saved'; documentId: string }
  | { kind: 'created'; document: CreatedDocument }
  | { kind: 'moved'; documents: MovedDocument[]; uncertain?: boolean }
  | { kind: 'sync-start' | 'sync-end' | 'sync-fail' | 'reconcile' };

const documentIdPattern = /^\d{14}-[a-z0-9]{7}$/;
// 思源内部路径只含文档 ID；创建/移动广播的 path 以此结尾，不能从标题或人类路径推断。
const treePathPattern = /^(?:\/\d{14}-[a-z0-9]{7})+$/;
const maxMoves = 100;

/**
 * 思源 create/moveDocs 广播里的文档路径。
 * 只接受完整内部路径，并从中取出根文档 ID；格式不符时整条事件丢弃，绝不猜测。
 */
function parseDocumentPath(value: unknown): { documentId: string; treePath: string } | undefined {
  if (typeof value !== 'string' || value.length > 1024 || !value.endsWith('.sy')) return;
  const treePath = value.slice(0, -3);
  if (!treePathPattern.test(treePath)) return;
  return { documentId: treePath.slice(treePath.lastIndexOf('/') + 1), treePath };
}

function isNotebookId(value: unknown): value is string {
  return typeof value === 'string' && documentIdPattern.test(value);
}

export function parsePublishSignal(frame: unknown): PublishSignal | undefined {
  if (typeof frame !== 'string') return;
  try {
    const message = JSON.parse(frame) as { cmd?: unknown; code?: unknown;
      data?: { rootID?: unknown; box?: { id?: unknown }; path?: unknown; moves?: unknown } } | null;
    const data = message?.data;
    if (message?.cmd === 'savedoc' && message.code === 0 && data && typeof data.rootID === 'string' &&
        documentIdPattern.test(data.rootID)) return { kind: 'saved', documentId: data.rootID };
    // 只有内核明确报告成功的 create 才是新增证据；普通 savedoc 不能证明文档刚创建。
    if (message?.cmd === 'create' && message.code === 0) {
      const path = parseDocumentPath(data?.path);
      const notebookId = data?.box?.id;
      if (path && isNotebookId(notebookId)) {
        return { kind: 'created', document: { ...path, notebookId } };
      }
    }
    // 移动只用于撤回创建证据并重新核对，不把它当成新建；任何字段不完整都按不可信处理。
    if (message?.cmd === 'moveDocs' && message.code === 0 && data) {
      if (!Array.isArray(data.moves)) return { kind: 'moved', documents: [], uncertain: true };
      const documents: MovedDocument[] = [];
      const seen = new Set<string>();
      const moves = data.moves.slice(0, maxMoves);
      for (const value of moves) {
        const move = (value ?? {}) as { fromPath?: unknown; newPath?: unknown; toNotebook?: unknown };
        const from = parseDocumentPath(move.fromPath);
        const to = parseDocumentPath(move.newPath);
        // 源路径和目标路径必须指向同一篇，笔记本 ID 也必须有效，否则无法确认这次移动。
        if (!from || !to || from.documentId !== to.documentId || !isNotebookId(move.toNotebook) ||
            seen.has(to.documentId)) continue;
        seen.add(to.documentId);
        documents.push({ documentId: to.documentId, notebookId: move.toNotebook, treePath: to.treePath });
      }
      // 有无法解析的移动或批量被截断时，不能只撤回一部分创建证据。
      return { kind: 'moved', documents,
        ...(documents.length !== data.moves.length || data.moves.length > maxMoves ? { uncertain: true } : {}) };
    }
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
