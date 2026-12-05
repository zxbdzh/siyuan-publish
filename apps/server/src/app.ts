import { randomUUID } from 'node:crypto';
import Fastify, {
  LogController,
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { Config } from './config.js';
import type { AppDatabase } from './db.js';
import { GITHUB_CALLBACK_PATH, registerAuthorAuthRoutes } from './http/author-auth.js';
import { registerBlogRootRoutes } from './http/blog-roots.js';
import { registerCommentRoutes } from './http/comments.js';
import { registerDeviceAuthRoutes } from './http/device-auth.js';
import { registerPublishJobRoutes } from './http/publish-jobs.js';
import { registerPublishPreviewRoutes } from './http/publish-preview.js';
import { registerHistoryRoutes } from './publish/history.js';
import { registerPostRoutes } from './http/posts.js';
import { registerShareRoutes } from './http/shares.js';
import { registerStaticRoutes } from './http/static.js';
import { registerShareJobs } from './publish/share-jobs.js';
import { DEFAULT_HISTORY_RETENTION, DEFAULT_MIN_FREE_SPACE } from './publish/retention.js';
import { readStaticManifest } from './static-assets.js';
import { isSetupComplete, registerSetupRoutes } from './http/setup.js';

export const SERVER_VERSION = '0.1.0';

export type BuildAppOptions = {
  config: Config;
  db: AppDatabase;
  setupToken: string;
  githubFetch?: typeof fetch;
  logger?: FastifyServerOptions['logger'];
  /** 生产环境传入 pino 实例；Fastify 5 要求实例走 loggerInstance，而不是 logger。 */
  loggerInstance?: FastifyServerOptions['loggerInstance'];
};

/**
 * 构建 HTTP 应用。数据库由调用方打开和关闭，测试可以注入临时数据库。
 * 统一响应结构为 { code, message, data, requestId }，方便插件按错误码处理。
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const fastifyOptions: FastifyServerOptions = {
    // GitHub 回调含授权码，分享和资源 URL 含访问凭据，均不能记录完整 URL。
    logController: new LogController({
      disableRequestLogging: (request) => /^\/(?:p|assets)(?:\/|\?|$)/i.test(request.url) || request.url.split('?')[0] === GITHUB_CALLBACK_PATH,
    }),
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

  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? '';
    if (['/setup', '/setup/complete', '/api/setup', '/healthz'].includes(pathname)) return;
    if (!isSetupComplete(options.db)) return reply.redirect('/setup');
  });

  registerSetupRoutes(app, options.db, options.config, options.setupToken);
  const authorAuth = registerAuthorAuthRoutes(app, options.db, options.config, options.githubFetch ?? fetch);
  registerDeviceAuthRoutes(app, options.db, options.config, authorAuth);
  registerBlogRootRoutes(app, options.db, authorAuth);
  registerCommentRoutes(app, options.db, authorAuth);
  const retention = {
    historyRetention: options.config.historyRetention ?? DEFAULT_HISTORY_RETENTION,
    minFreeSpace: options.config.minFreeSpace ?? DEFAULT_MIN_FREE_SPACE,
  };
  const startShareJobs = registerShareJobs(app, options.db, options.config.dataDir, retention);
  registerPublishJobRoutes(app, options.db, options.config.dataDir, options.config.siteUrl, startShareJobs, retention);
  registerPublishPreviewRoutes(app, options.db);
  // 主题清单在启动时读一次；重新导入资源后需要重启服务才能换版本。
  const page = {
    manifest: readStaticManifest(options.config.dataDir),
    theme: options.config.theme ?? 'daylight',
    darkTheme: options.config.darkTheme ?? 'midnight',
    codeTheme: options.config.codeTheme ?? 'github',
    codeDarkTheme: options.config.codeDarkTheme ?? 'base16/dracula',
    siteName: options.config.siteName,
  };
  registerShareRoutes(app, options.db, options.config.dataDir, authorAuth, page);
  registerPostRoutes(app, options.db, page, options.config);
  registerHistoryRoutes(app, options.db, authorAuth, page);
  registerStaticRoutes(app, options.config.dataDir);

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.id);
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
