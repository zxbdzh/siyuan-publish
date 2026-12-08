import { createAutoPostRunner } from './auto-post.js';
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
  // 状态没有变化时不重复写盘；写失败只影响提示，不影响后台发布。
  const report = async (state: string, code?: string) => {
    if (`${state}|${code ?? ''}` === reported) return;
    reported = `${state}|${code ?? ''}`;
    try { await siyuan.storage.put(statusFile, JSON.stringify({ state, code, at: Date.now() })); } catch { /* 状态仅供展示 */ }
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
        (await readRoots()).some((entry) => entry.notebookId === root.notebookId && entry.path === root.path));
      await report('ready');
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof SiteError && ['AUTH_REQUIRED', 'FORBIDDEN', 'DEVICE_REVOKED', 'BASE_CONFLICT',
        'EPOCH_STALE', 'POLL_TIMEOUT', 'UNREACHABLE', 'INVALID_MANIFEST', 'INVALID_RESPONSE', 'UPLOAD_TOO_LARGE']
        .includes(error.code) ? error.code : 'PUBLISH_SKIPPED';
      // 任意传输或导出异常都只记录固定错误码，避免正文和凭据进日志。
      siyuan.logger.warn('博客后台更新未完成', code);
      // 暂停、换设备和导出失败都只留固定分类码，前端据此说明当前为什么没有更新。
      await report('error', code);
      throw error;
    }
  });
  const disconnect = watchPublishSignals(() => siyuan.client.socket('/ws?app=siyuan-publish-kernel&id=auto&type=main'), scheduler.receive);
  stop = () => { disconnect(); scheduler.stop(); };
};

siyuan.plugin.lifecycle.onunload = () => { stop?.(); stop = undefined; };
