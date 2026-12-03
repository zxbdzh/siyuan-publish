import pino from 'pino';
import type { Config } from './config.js';

/** 统一脱敏，避免令牌、Cookie 和密码进入日志。 */
export function createLogger(config: Config) {
  return pino({
    level: config.logLevel,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'password',
        'token',
        '*.password',
        '*.token',
      ],
      censor: '[redacted]',
    },
  });
}
