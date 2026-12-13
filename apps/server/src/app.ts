import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, {
  LogController,
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { Config } from './config.js';
import type { AppDatabase } from './db.js';
import { createBackupKey } from './backup/crypto.js';
import { createBackupService } from './backup/snapshot.js';
import { createLocalTarget, createS3Target } from './backup/targets.js';
import { registerBackupRoutes } from './http/backups.js';
import { GITHUB_CALLBACK_PATH, registerAuthorAuthRoutes } from './http/author-auth.js';
import { registerBlogRootRoutes } from './http/blog-roots.js';
import { registerCommentRoutes } from './http/comments.js';
import { registerDeviceAuthRoutes } from './http/device-auth.js';
import { registerPublishJobRoutes } from './http/publish-jobs.js';
import { registerPublishPreviewRoutes } from './http/publish-preview.js';
import { registerHistoryRoutes } from './publish/history.js';
import { registerGraphRoutes } from './http/graph.js';
import { registerPostRoutes } from './http/posts.js';
import { registerShareRoutes } from './http/shares.js';
import { registerStaticRoutes } from './http/static.js';
import { registerVisitRoutes } from './http/visits.js';
import { registerShareJobs } from './publish/share-jobs.js';
import { registerShareWorkflowRoutes } from './publish/share-workflows.js';
import { cleanupExpiredBurns } from './publish/burn.js';
import { createCommentNotifier } from './notifications/comment-notifier.js';
import { createEmailCrypto } from './notifications/email.js';
import { createSmtpMailer, type Mailer } from './notifications/mailer.js';
import { DEFAULT_HISTORY_RETENTION, DEFAULT_MIN_FREE_SPACE } from './publish/retention.js';
import { readStaticManifest } from './static-assets.js';
import { isSetupComplete, registerSetupRoutes } from './http/setup.js';

export const SERVER_VERSION = '0.1.16';

export type BuildAppOptions = {
  config: Config;
  db: AppDatabase;
  setupToken: string;
  githubFetch?: typeof fetch;
  /** 测试注入的发信实现；生产环境按 SMTP 配置构造。 */
  mailer?: Mailer;
  /** 生产进程启动每日备份检查；测试默认不启动定时器。 */
  startBackupScheduler?: boolean;
  /** 生产入口开启焚毁内容启动补清与周期清理；测试默认关闭。 */
  startBurnCleanupScheduler?: boolean;
  logger?: FastifyServerOptions['logger'];
  /** 生产环境传入 pino 实例；Fastify 5 要求实例走 loggerInstance，而不是 logger。 */
  loggerInstance?: FastifyServerOptions['loggerInstance'];
};

/**
 * 这些地址的查询串本身就是凭据：分享/资源 URL 带访问令牌，GitHub 回调带授权码，
 * 退订链接带邮箱签名；请求日志只记录完整 URL，所以必须整条跳过（DESIGN 16 日志脱敏）。
 */
function skipRequestLogging(url: string): boolean {
  const pathname = url.split('?')[0] ?? '';
  return pathname === GITHUB_CALLBACK_PATH || pathname === '/unsubscribe'
    || /^\/(?:p|assets)(?:\/|\?|$)/i.test(url);
}

/**
 * 构建 HTTP 应用。数据库由调用方打开和关闭，测试可以注入临时数据库。
 * 统一响应结构为 { code, message, data, requestId }，方便插件按错误码处理。
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const fastifyOptions: FastifyServerOptions = {
    logController: new LogController({ disableRequestLogging: (request) => skipRequestLogging(request.url) }),
    // 位于反向代理后才信任 X-Forwarded-For；空列表时保持直连地址，防止伪造来源绕过限流。
    ...(options.config.trustProxy?.length ? { trustProxy: options.config.trustProxy } : {}),
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      return typeof header === 'string' && header.length > 0 ? header : randomUUID();
    },
  };
  if (options.loggerInstance) {
    fastifyOptions.loggerInstance = options.loggerInstance;
  } else {
    fastifyOptions.logger = options.logger ?? true;
  }

  const app = Fastify(fastifyOptions);

  // 随应用打包，首次部署时也可读取，不依赖已导入的思源主题资源。
  const favicon = readFileSync(new URL('../assets/favicon.ico', import.meta.url));
  app.get('/favicon.ico', async (_request, reply) => reply.type('image/x-icon')
    .header('cache-control', 'public, max-age=3600').send(favicon));

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? '';
    if (['/setup', '/setup/complete', '/api/setup', '/healthz', '/favicon.ico', '/api/auth/device/info'].includes(pathname)) return;
    if (!isSetupComplete(options.db)) return reply.redirect('/setup');
  });

  registerSetupRoutes(app, options.db, options.config, options.setupToken);
  const authorAuth = registerAuthorAuthRoutes(app, options.db, options.config, options.githubFetch ?? fetch);
  registerBlogRootRoutes(app, options.db, authorAuth);
  // 邮箱加密与 SMTP 都配置好才启用通知；任一缺失时评论照常工作。恢复实例一律不发信。
  const emailCrypto = options.config.masterKey ? createEmailCrypto(options.config.masterKey) : undefined;
  const mailer = options.mailer ?? (options.config.smtpHost && options.config.smtpFrom
    ? createSmtpMailer({ host: options.config.smtpHost, port: options.config.smtpPort ?? 587,
      secure: options.config.smtpSecure ?? false, user: options.config.smtpUser,
      pass: options.config.smtpPass, from: options.config.smtpFrom })
    : undefined);
  const notifier = !options.config.restoreMode && emailCrypto && mailer && options.config.siteUrl
    ? createCommentNotifier(options.db, { mailer, crypto: emailCrypto, siteUrl: options.config.siteUrl,
      authorEmail: options.config.authorEmail,
      onError: (error) => app.log.warn({ err: error }, '评论通知发送失败') })
    : undefined;
  // 分享域名未配置时沿用站点主地址；测试可直接构造 Config 而无需补齐该字段。
  const shareUrl = options.config.shareUrl ?? options.config.siteUrl;
  // 未配置 BACKUP_KEY 时备份不可用，但站点其他功能照常（D93、D125）。
  const backupServices: Partial<Record<'local' | 's3', ReturnType<typeof createBackupService>>> = {};
  if (options.config.backupKey) {
    const key = createBackupKey(options.config.backupKey);
    const common = { db: options.db, dataDir: options.config.dataDir, key,
      retention: options.config.backupRetention, maxBytes: options.config.backupMaxBytes };
    backupServices.local = createBackupService({ ...common, target: createLocalTarget(join(options.config.dataDir, 'backups')) });
    if (options.config.s3Endpoint && options.config.s3Bucket && options.config.s3AccessKeyId
      && options.config.s3SecretAccessKey) {
      backupServices.s3 = createBackupService({ ...common, target: createS3Target({
        endpoint: options.config.s3Endpoint, bucket: options.config.s3Bucket,
        accessKeyId: options.config.s3AccessKeyId, secretAccessKey: options.config.s3SecretAccessKey,
        region: options.config.s3Region, prefix: options.config.s3Prefix,
        forcePathStyle: options.config.s3ForcePathStyle,
      }) });
    }
  }
  registerBackupRoutes(app, options.db, authorAuth, { services: backupServices });
  if (options.startBurnCleanupScheduler && !options.config.restoreMode) {
    let run: Promise<void> = Promise.resolve();
    let cleaning = false;
    const sweep = () => {
      if (cleaning) return run;
      cleaning = true;
      run = cleanupExpiredBurns(options.db, options.config.dataDir, Date.now(), (_error, publicationId) =>
        app.log.error({ publicationId, code: 'BURN_CLEANUP_FAILED' }, '焚毁内容清理失败'))
        .then(() => undefined)
        .catch(() => { app.log.error({ code: 'BURN_CLEANUP_FAILED' }, '焚毁内容清理失败'); })
        .finally(() => { cleaning = false; });
      return run;
    };
    // 启动先补清，之后定期重试；关闭时等待在途清理再关数据库。
    let timer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onReady', async () => {
      await sweep();
      timer = setInterval(() => { void sweep(); }, 10 * 60 * 1000);
      timer.unref();
    });
    app.addHook('onClose', async () => {
      if (timer) clearInterval(timer);
      await run;
    });
  }
  if (options.startBackupScheduler && backupServices.local && !options.config.restoreMode) {
    const service = backupServices.local;
    const run = () => { void service.runScheduled(undefined, (error) => app.log.error({ err: error }, '定时备份失败')); };
    const timer = setInterval(run, 60 * 60 * 1000);
    timer.unref();
    app.addHook('onClose', () => clearInterval(timer));
    run();
  }
  const retention = {
    historyRetention: options.config.historyRetention ?? DEFAULT_HISTORY_RETENTION,
    minFreeSpace: options.config.minFreeSpace ?? DEFAULT_MIN_FREE_SPACE,
  };
  if (!options.config.restoreMode) {
    const startShareJobs = registerShareJobs(app, options.db, options.config.dataDir, shareUrl, retention);
    registerPublishJobRoutes(app, options.db, options.config.dataDir, options.config.siteUrl,
      shareUrl, startShareJobs, retention);
    // 相关链接与跟随策略独立注册；恢复实例不开放设备接口，也不挂载这些路由。
    registerShareWorkflowRoutes(app, options.db, shareUrl);
    // 恢复出的旧设备凭据也不能读取线上稿预览。
    registerPublishPreviewRoutes(app, options.db, options.config.dataDir, options.config.publicTags);
  }
  // 主题清单在启动时读一次；重新导入资源后需要重启服务才能换版本。
  const page = {
    manifest: readStaticManifest(options.config.dataDir),
    theme: options.config.theme ?? 'daylight',
    darkTheme: options.config.darkTheme ?? 'midnight',
    codeTheme: options.config.codeTheme ?? 'github',
    codeDarkTheme: options.config.codeDarkTheme ?? 'base16/dracula',
    siteName: options.config.siteName,
    commentEmail: !!notifier,
  };
  // 恢复实例不接受设备授权。状态页核对本进程实际使用的清单和备份目标。
  if (!options.config.restoreMode) {
    registerDeviceAuthRoutes(app, options.db, options.config, authorAuth, page, Object.keys(backupServices));
  }
  const readableShare = registerShareRoutes(app, options.db, options.config.dataDir, authorAuth, page, options.config,
    // 分域时分享页的「返回首页」指向博客主域；单域名时保持相对路径。
    options.config.siteUrl ? new URL('/', options.config.siteUrl).href : '/');
  registerCommentRoutes(app, options.db, authorAuth, readableShare, {
    ...(emailCrypto ? { emailCrypto } : {}), ...(notifier ? { notifier } : {}),
  });
  registerVisitRoutes(app, options.db, authorAuth, readableShare, {
    retentionDays: options.config.visitRetentionDays, siteUrl: options.config.siteUrl, shareUrl,
  });
  registerPostRoutes(app, options.db, page, options.config, authorAuth);
  registerGraphRoutes(app, options.db, options.config);
  registerHistoryRoutes(app, options.db, authorAuth, page, retention.historyRetention, options.config.dataDir, shareUrl);
  registerStaticRoutes(app, options.config.dataDir);

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.id);
    // 让运维一眼确认当前进程是恢复实例，避免在错误实例上操作。
    if (options.config.restoreMode) reply.header('x-restore-mode', '1');
    return payload;
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, '请求处理失败');
    const status = error.statusCode ?? 500;
    reply.status(status).send({
      code: status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
      message: status >= 500 ? '服务内部错误' : error.message,
      data: null,
      requestId: request.id,
    });
  });

  app.get('/healthz', async (request, reply) => {
    try {
      options.db.prepare('SELECT 1').get();
      return {
        status: 'ok',
        version: SERVER_VERSION,
        database: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
        ...(options.config.restoreMode ? { restoreMode: true } : {}),
        requestId: request.id,
      };
    } catch (error) {
      request.log.error({ err: error }, '健康检查失败');
      reply.status(503);
      return {
        status: 'error',
        version: SERVER_VERSION,
        database: 'error',
        requestId: request.id,
      };
    }
  });

  return app;
}
