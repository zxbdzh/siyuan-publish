import { createAutoPostRunner } from './auto-post.js';
import { autoShareFlags, autoSharesFile, autoShareStatusFile, createAutoShareRunner, readAutoShares } from './auto-share.js';
import { readShareStatus, type BackgroundShareFailure, type BackgroundSharePending } from './background-status.js';
import { backgroundVerifyChannel, watchBackgroundVerification, type VerificationConfig } from './background-verify.js';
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
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

/** 本机密钥只接受完整绑定；损坏时返回 undefined，由调用方按未配置或损坏处理。 */
function readSecretConfig(value: string): VerificationConfig | undefined {
  if (!value || value === secret) return;
  try {
    const config = JSON.parse(value) as { origin?: unknown; deviceId?: unknown; deviceToken?: unknown } | null;
    if (!config || typeof config.origin !== 'string' || typeof config.deviceId !== 'string' || !uuidPattern.test(config.deviceId) ||
        typeof config.deviceToken !== 'string' || !tokenPattern.test(config.deviceToken)) return;
    return { origin: config.origin, deviceId: config.deviceId, deviceToken: config.deviceToken };
  } catch { return; }
}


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
      'EPOCH_STALE', 'DYNAMIC_SCOPE_EXPANDED', 'POLL_TIMEOUT', 'UNREACHABLE', 'INVALID_MANIFEST', 'INVALID_RESPONSE',
      'UPLOAD_TOO_LARGE', 'SHARE_INACTIVE', 'SHARE_MEMBERS_CHANGED', 'SHARE_AUTO_UNAVAILABLE', 'RATE_LIMITED',
      'WORKFLOW_DISABLED', 'POLICY_VERSION_MISMATCH', 'SCOPE_MISMATCH', 'TREE_PATH_INVALID', 'EXCLUDED',
      'BASELINE_DOCUMENT', 'BEFORE_ENABLED', 'ALREADY_INCLUDED', 'NOT_FOUND']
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
  // 状态里的失败尽量落到具体文档；待确认只保留仍开启“跟随目录新增”的链接。
  let shareFailures: Record<string, string> = {};
  let shareDocuments: BackgroundShareFailure[] = [];
  let sharePending: BackgroundSharePending[] = [];
  const shares = createAutoScheduler(async (work, signal) => {
    if (!work.documentIds.length && !work.creations.length && !work.reconcile) return;
    const stored = await siyuan.storage.get(autoSharesFile).then((file) => file.json(), () => []);
    if (!Array.isArray(stored) || !stored.length) return;
    const previous = await siyuan.storage.get(autoShareStatusFile).then((file) => file.json(), () => undefined);
    const reportShare = async (status: object) => {
      // 状态文件也参与思源云同步。只刷新时间戳会让同步结束后的核对再次制造变更。
      // 内核读回的对象键序可能变化，包含按链接 ID 索引的 failures；数组顺序仍有意义。
      const snapshot = (data: object) => JSON.stringify(data, (key, value) => {
        if (key === 'at') return undefined;
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]]));
      });
      if (previous && typeof previous === 'object' && snapshot(previous) === snapshot(status)) return;
      await siyuan.storage.put(autoShareStatusFile, JSON.stringify({ ...status, at: Date.now() })).catch(() => undefined);
    };
    const value = siyuan.secrets.resolve(secret);
    if (!value || value === secret) return reportShare({ noSecret: true });
    const config = readSecretConfig(value);
    if (!config) return reportShare({ broken: true });
    const { origin, deviceId, deviceToken } = config;
    const entries = readAutoShares(stored, origin, deviceId);
    if (!entries.length) return;
    const transport = createKernelTransport((...args) => siyuan.client.fetch(...args), origin);
    const site = new PublishSite(origin, transport);
    if (site.origin !== origin) return;
    // 只继承当前站点+设备的状态；旧格式或别的设备不能让本机显示“已就绪”。
    const prior = readShareStatus(previous, { origin, deviceId });
    // 只省去已知没有待办的空同步。状态未知仍查站点，跳过时也不刷新上次成功时间。
    if (work.syncOnly && prior.kind === 'ready' && !prior.pending.length &&
        !prior.documents.length && !Object.keys(prior.failures).length) return;
    shareFailures = prior.kind === 'ready' ? prior.failures : {};
    shareDocuments = prior.kind === 'ready' ? prior.documents : [];
    sharePending = prior.kind === 'ready' ? prior.pending : [];
    try {
      await createAutoShareRunner(site, { deviceId, deviceToken }, transport)(entries, work, signal, async (entry) => {
        // 执行到一半关闭开关或换密钥时立即停手，不用启动时的旧授权继续提交。
        if (siyuan.secrets.resolve(secret) !== value) return undefined;
        const latest = await siyuan.storage.get(autoSharesFile).then((file) => file.json(), () => []);
        const found = readAutoShares(latest, origin, deviceId).find((item) =>
          item.publicationId === entry.publicationId && item.documentId === entry.documentId &&
          item.notebookId === entry.notebookId);
        return found ? autoShareFlags(found) : undefined;
      }, async (result) => {
        const { publicationId } = result;
        if (result.kind === 'checked') {
          // 只清理已恢复的查询错误。单篇更新失败仍需真正发布成功才能消除。
          const code = shareFailures[publicationId];
          if (code && ['INVALID_RESPONSE', 'UNREACHABLE', 'RATE_LIMITED', 'AUTH_REQUIRED', 'FORBIDDEN',
            'DEVICE_REVOKED', 'SHARE_INACTIVE', 'NOT_FOUND'].includes(code)) {
            const failed = shareDocuments.find((item) => item.publicationId === publicationId);
            if (failed) shareFailures[publicationId] = failed.code;
            else delete shareFailures[publicationId];
          }
        } else if (result.kind === 'ok') {
          if (result.documentId) {
            shareDocuments = shareDocuments.filter((item) =>
              !(item.publicationId === publicationId && item.documentId === result.documentId));
            sharePending = sharePending.filter((item) =>
              !(item.publicationId === publicationId && item.documentId === result.documentId));
            if (!shareDocuments.some((item) => item.publicationId === publicationId)) delete shareFailures[publicationId];
          } else {
            // 旧站整条链接成功时没有单篇定位，清除这条链接下的全部失败与待确认。
            delete shareFailures[publicationId];
            shareDocuments = shareDocuments.filter((item) => item.publicationId !== publicationId);
            sharePending = sharePending.filter((item) => item.publicationId !== publicationId);
          }
        } else if (result.kind === 'failed') {
          const code = failureCode(result.error);
          shareFailures[publicationId] = code;
          if (result.documentId) {
            shareDocuments = [...shareDocuments.filter((item) =>
              !(item.publicationId === publicationId && item.documentId === result.documentId)),
              { publicationId, code, documentId: result.documentId }];
          }
        } else if (result.kind === 'pending-cleared') {
          // 范围/排除/成员关系变化后，旧提示不再成立。
          sharePending = sharePending.filter((item) =>
            !(item.publicationId === publicationId && item.documentId === result.documentId));
        } else {
          sharePending = [...sharePending.filter((item) =>
            !(item.publicationId === publicationId && item.documentId === result.documentId)),
            { publicationId, documentId: result.documentId, code: result.code,
              ...(result.title ? { title: result.title } : {}) }];
        }
      }, (publicationId) => sharePending
        .filter((item) => item.publicationId === publicationId)
        .map((item) => item.documentId));
    } finally {
      if (!signal.aborted && siyuan.secrets.resolve(secret) === value) {
        // 以写盘时的本机开关为准过滤，关闭链接或跟随开关后旧提示不会继续出现。
        const latest = await siyuan.storage.get(autoSharesFile).then((file) => file.json(), () => []);
        const active = new Map(readAutoShares(latest, origin, deviceId)
          .map((entry) => [entry.publicationId, autoShareFlags(entry)]));
        const failures = Object.fromEntries(Object.entries(shareFailures).filter(([id]) => active.has(id)));
        const documents = shareDocuments.filter((item) => active.has(item.publicationId));
        const pending = sharePending.filter((item) => active.get(item.publicationId)?.follow === true);
        await reportShare({ origin, deviceId, failures, documents, pending });
      }
    }
  });
  // 本机广播只用于一次性核验：请求只带随机值、站点和设备 ID，回执不携带任何凭据。
  // 内核必须先用密钥里的设备令牌向发布站 getDevice 成功，才允许回执 ready。
  const verificationStop = watchBackgroundVerification({
    connect: () => siyuan.client.socket(`/ws/broadcast?channel=${encodeURIComponent(backgroundVerifyChannel)}`),
    post: async (message) => {
      const response = await siyuan.client.fetch('/api/broadcast/postMessage', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: backgroundVerifyChannel, message }),
      });
      if (!response.ok) throw new Error('broadcast failed');
      const envelope = await response.json() as { code?: unknown } | null;
      if (envelope?.code !== 0) throw new Error('broadcast failed');
    },
    getConfig: () => {
      let value = '';
      try { value = siyuan.secrets.resolve(secret); } catch { return undefined; }
      if (!value || value === secret) return undefined;
      return readSecretConfig(value) ?? 'invalid';
    },
    verify: async (config) => {
      try {
        const transport = createKernelTransport((...args) => siyuan.client.fetch(...args), config.origin);
        const site = new PublishSite(config.origin, transport);
        if (site.origin !== config.origin) return 'INVALID_MANIFEST';
        await site.getDevice(config);
        return undefined;
      } catch (error) {
        // 只回固定分类码，绝不把站点原文或凭据带回本机广播。
        return error instanceof SiteError ? error.code : 'VERIFY_FAILED';
      }
    },
  });
  const disconnect = watchPublishSignals(() => siyuan.client.socket('/ws?app=siyuan-publish-kernel&id=auto&type=main'), (event) => {
    // 博客自动更新仍只跟随保存/同步；新建与移动交给分享，避免无意扩大博客的公开范围。
    if (event.kind !== 'created' && event.kind !== 'moved') scheduler.receive(event);
    // 固定链接的常规核对只清理过期待确认，不会在没有保存/可信新建时提交公开内容。
    shares.receive(event);
  });
  stop = () => { disconnect(); scheduler.stop(); shares.stop(); verificationStop(); };
};

siyuan.plugin.lifecycle.onunload = () => { stop?.(); stop = undefined; };
