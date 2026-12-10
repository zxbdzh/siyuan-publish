import { randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createLogger } from './logger.js';
import type { FastifyServerOptions } from 'fastify';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = await openDatabase(config.dataDir);
  const logger = createLogger(config);
  const setupToken = randomBytes(32).toString('base64url');
  // Setup token 在初始化完成前持续有效，每次进程启动都会轮换。
  logger.info({ setupTokenId: randomUUID(), setupToken }, '请在首次初始化页面提交 setup 令牌');
  const app = buildApp({ config, db, setupToken, startBackupScheduler: true, startBurnCleanupScheduler: true,
    loggerInstance: logger as unknown as FastifyServerOptions['loggerInstance'] });

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    app.log.info({ signal }, '正在关闭服务');
    await app.close();
    db.close();
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown(signal).then(
        () => process.exit(0),
        (error: unknown) => {
          console.error(error);
          process.exit(1);
        },
      );
    });
  }

  await app.listen({ host: config.host, port: config.port });
}

void main().catch((error: unknown) => {
  console.error('服务启动失败', error);
  process.exit(1);
});
