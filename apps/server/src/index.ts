import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createLogger } from './logger.js';
import type { FastifyServerOptions } from 'fastify';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = await openDatabase(config.dataDir);
  // pino 的 msgPrefix 在 exactOptionalPropertyTypes 下与 Fastify 类型不完全对齐，运行时兼容。
  const logger = createLogger(config) as unknown as FastifyServerOptions['loggerInstance'];
  const app = buildApp({ config, db, loggerInstance: logger });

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
