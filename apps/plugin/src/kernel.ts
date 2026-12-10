import { createAutoPostRunner } from './auto-post.js';
import { autoSharesFile, autoShareStatusFile, createAutoShareRunner, readAutoShares } from './auto-share.js';
import { PluginMessageError } from './message-error.js';
import { createAutoScheduler } from './auto-scheduler.js';
import type { PublishRoot } from './blog-root.js';
import { watchPublishSignals } from './kernel-events.js';
import { createKernelTransport } from './kernel-transport.js';
import { PublishSite, SiteError } from './site.js';

// 原生密钥同时绑定地址与设备，避免同步过来的目录配置把凭据送往其他站点。
const secret = '{{secrets.SIYUAN_PUBLISH_BACKGROUND}}';
// 后台状态只给作者看，不含正文与凭据；前端读取同一份文件显示当前为什么没有更新。
const statusFile = 'background-status.json';
const idPattern = /^\d{14}-[a-z0-9]{7}$/;
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

declare const siyuan: {
  client: { fetch: Parameters<typeof createKernelTransport>[0]; socket: (path: string) => ReturnType<Parameters<typeof watchPublishSignals>[0]> };
  plugin: { lifecycle: { onrunning: () => void; onunload: () => void } };
  secrets: { resolve: (template: string) => string };
  storage: { get: (path: string) => Promise<{ json: () => Promise<unknown> }>; put: (path: string, content: string) => Promise<unknown> };
  logger: { warn: (message: string, code: string) => void };
};

let stop: (() => void) | undefined;
siyuan.plugin.lifecycle.onrunning = () => {
  stop?.();
  let binding = '';
  let run: ReturnType<typeof createAutoPostRunner> | undefined;
  let reported = '';
  let identity: { origin: string; deviceId: string } | undefined;
  let documents: { id: string; notebookId: string; path: string; title: string; code: string }[] = [];
  const failureCode = (error: unknown) => error instanceof PluginMessageError && error.key === 'dynamicSnapshotUnsupported'
    ? 'DYNAMIC_UNSUPPORTED' : error instanceof SiteError && ['AUTH_REQUIRED', 'FORBIDDEN', 'DEVICE_REVOKED', 'BASE_CONFLICT',
      'EPOCH_STALE', 'DYNAMIC_SCOPE_EXPANDED', 'POLL_TIMEOUT', 'UNREACHABLE', 'INVALID_MANIFEST', 'INVALID_RESPONSE', 'UPLOAD_TOO_LARGE']
      .includes(error.code) ? error.code : 'PUBLISH_SKIPPED';
  // 只有写盘成功才去重；某篇成功不能清掉其它篇尚待确认的原因。
  const report = async (state: string, code?: string) => {
    const snapshot = JSON.stringify({ ...identity, state, code, documents });
    if (snapshot === reported) return;
    try {
      await siyuan.storage.put(statusFile, JSON.stringify({ ...JSON.parse(snapshot), at: Date.now() }));
      reported = snapshot;
    } catch { /* 状态仅供展示 */ }
  };
  const scheduler = createAutoScheduler(async (work, signal) => {
    const value = siyuan.secrets.resolve(secret);
    if (!value || value === secret) { binding = ''; run = undefined; await report('no-secret'); return; }
    let config: { origin?: unknown; deviceId?: unknown; deviceToken?: unknown } | null;
    try { config = JSON.parse(value); } catch { throw new SiteError('INVALID_MANIFEST'); }
    if (typeof config?.origin !== 'string' || typeof config.deviceId !== 'string' || !uuidPattern.test(config.deviceId) ||
      typeof config.deviceToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.deviceToken)) throw new SiteError('INVALID_MANIFEST');
    const { origin, deviceId, deviceToken } = config;
    const readRoots = async () => {
      const entries = await siyuan.storage.get('background-roots.json').then((file) => file.json(), () => []);
      if (!Array.isArray(entries)) throw new SiteError('INVALID_MANIFEST');
      return entries.flatMap((item): PublishRoot[] => {
        if (item?.origin !== origin || item?.deviceId !== deviceId || typeof item.notebookId !== 'string' ||
            !idPattern.test(item.notebookId) || typeof item.path !== 'string' ||
            (item.path !== '/' && (!item.path.startsWith('/') || !item.path.slice(1).split('/').every((part: string) => idPattern.test(part))))) return [];
        return [{ documentId: item.path === '/' ? item.notebookId : item.path.split('/').at(-1)!,
          notebookId: item.notebookId, path: item.path, hpath: typeof item.hpath === 'string' && item.hpath.startsWith('/') ? item.hpath : '/' }];
      });
    };
    try {
      if (value !== binding || !run) {
        identity = { origin, deviceId };
        const stored = await siyuan.storage.get(statusFile).then((file) => file.json(), () => undefined) as
          { origin?: unknown; deviceId?: unknown; documents?: typeof documents } | undefined;
        documents = stored?.origin === origin && stored.deviceId === deviceId && Array.isArray(stored.documents)
          ? stored.documents.filter((entry) => entry && idPattern.test(entry.id) && idPattern.test(entry.notebookId) &&
            typeof entry.path === 'string' && entry.path.endsWith(`/${entry.id}.sy`) && typeof entry.title === 'string' &&
            ['DYNAMIC_SCOPE_EXPANDED', 'DYNAMIC_UNSUPPORTED'].includes(entry.code)) : [];
        const transport = createKernelTransport((...args) => siyuan.client.fetch(...args), origin);
        const site = new PublishSite(origin, transport);
        if (site.origin !== origin) throw new SiteError('INVALID_MANIFEST');
        run = createAutoPostRunner(site, { deviceId, deviceToken }, transport);
        binding = value;
      }
      const roots = await readRoots();
      // 没有启用目录时不写状态，避免把“没开启”显示成“已就绪”。
      if (!roots.length) return;
      await run(roots, work, signal, async (root) => siyuan.secrets.resolve(secret) === value &&
        (await readRoots()).some((entry) => entry.notebookId === root.notebookId && entry.path === root.path), async (status) => {
        const code = status.error ? failureCode(status.error) : undefined;
        if (!code || ['DYNAMIC_SCOPE_EXPANDED', 'DYNAMIC_UNSUPPORTED'].includes(code)) {
          documents = documents.filter((entry) => entry.id !== status.id);
          if (code) documents.push({ id: status.id, notebookId: status.notebookId, path: status.path, title: status.title, code });
          await report('ready');
        }
      });
      await report('ready');
    } catch (error) {
      if (signal.aborted) return;
      const code = failureCode(error);
      // 任意传输或导出异常都只记录固定错误码，避免正文和凭据进日志。
      siyuan.logger.warn('博客后台更新未完成', code);
      // 暂停、换设备和导出失败都只留固定分类码，前端据此说明当前为什么没有更新。
      await report('error', code);
      throw error;
    }
  });
  // 分享是逐链接授权，博客切换自动设备或某篇失败也不能阻断分享。
  const shares = createAutoScheduler(async (work, signal) => {
    if (!work.documentIds.length) return;
    const stored = await siyuan.storage.get(autoSharesFile).then((file) => file.json(), () => []);
    if (!Array.isArray(stored) || !stored.length) return;
    const value = siyuan.secrets.resolve(secret);
    if (!value || value === secret) {
      await siyuan.storage.put(autoShareStatusFile, JSON.stringify({ noSecret: true, at: Date.now() })).catch(() => undefined);
      return;
    }
    let config: { origin?: unknown; deviceId?: unknown; deviceToken?: unknown } | null;
    try {
      config = JSON.parse(value);
    } catch {
      // 密钥内容损坏时无法确认属于哪台设备；写明确状态，前端按未知处理而不是沿用旧的就绪。
      await siyuan.storage.put(autoShareStatusFile, JSON.stringify({ broken: true, at: Date.now() })).catch(() => undefined);
      return;
    }
    if (typeof config?.origin !== 'string' || typeof config.deviceId !== 'string' || !uuidPattern.test(config.deviceId) ||
        typeof config.deviceToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.deviceToken)) {
      await siyuan.storage.put(autoShareStatusFile, JSON.stringify({ broken: true, at: Date.now() })).catch(() => undefined);
      return;
    }
    const { origin, deviceId, deviceToken } = config;
    const entries = readAutoShares(stored, origin, deviceId);
    if (!entries.length) return;
    const transport = createKernelTransport((...args) => siyuan.client.fetch(...args), origin);
    const site = new PublishSite(origin, transport);
    if (site.origin !== origin) return;
    const previous = await siyuan.storage.get(autoShareStatusFile).then((file) => file.json(), () => undefined) as
      { origin?: unknown; deviceId?: unknown; failures?: Record<string, string> } | undefined;
    const failures: Record<string, string> = {};
    for (const { publicationId } of entries) {
      const code = previous?.origin === origin && previous.deviceId === deviceId ? previous.failures?.[publicationId] : undefined;
      if (typeof code === 'string') failures[publicationId] = code;
    }
    try {
      await createAutoShareRunner(site, { deviceId, deviceToken }, transport)(entries, work, signal, async (entry) => {
        if (siyuan.secrets.resolve(secret) !== value) return false;
        const latest = await siyuan.storage.get(autoSharesFile).then((file) => file.json(), () => []);
        return readAutoShares(latest, origin, deviceId).some((item) => item.publicationId === entry.publicationId &&
          item.documentId === entry.documentId && item.notebookId === entry.notebookId);
      }, (publicationId, error) => {
        if (!error) delete failures[publicationId];
        else failures[publicationId] = error instanceof SiteError && ['SHARE_INACTIVE', 'SHARE_MEMBERS_CHANGED', 'SHARE_AUTO_UNAVAILABLE',
          'NOT_FOUND', 'RATE_LIMITED'].includes(error.code) ? error.code : failureCode(error);
      });
    } finally {
      if (!signal.aborted && siyuan.secrets.resolve(secret) === value) {
        await siyuan.storage.put(autoShareStatusFile, JSON.stringify({ origin, deviceId, failures })).catch(() => undefined);
      }
    }
  });
  const disconnect = watchPublishSignals(() => siyuan.client.socket('/ws?app=siyuan-publish-kernel&id=auto&type=main'), (event) => {
    scheduler.receive(event);
    // 固定链接只响应保存，不因启动、重连或定期核对自动公开当前快照。
    if (event.kind !== 'reconcile') shares.receive(event);
  });
  stop = () => { disconnect(); scheduler.stop(); shares.stop(); };
};

siyuan.plugin.lifecycle.onunload = () => { stop?.(); stop = undefined; };
