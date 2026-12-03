import { randomUUID } from 'node:crypto';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { Config } from './config.js';
import type { AppDatabase } from './db.js';
import { registerSetupRoutes } from './http/setup.js';

export const SERVER_VERSION = '0.1.0';

function isSetupComplete(db: AppDatabase): boolean {
  return db.prepare("SELECT 1 FROM site_settings WHERE key = 'setup_complete' AND value = 'true'").get() !== undefined;
}

export type BuildAppOptions = {
  config: Config;
  db: AppDatabase;
  setupToken: string;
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
    if (isSetupComplete(options.db)) {
      if (request.method === 'GET' && pathname === '/') {
        return reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>初始化完成</title><h1>初始化完成</h1><p>请等待 GitHub 登录入口开放。</p></html>');
      }
      return;
    }
    if (pathname === '/setup/complete') return;
    if (['/setup', '/api/setup', '/healthz'].includes(pathname)) return;
    if (request.method === 'GET' && request.url === '/') {
      return reply.redirect('/setup');
    }
    return reply.redirect('/setup');
  });

  registerSetupRoutes(app, options.db, options.config, options.setupToken);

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
