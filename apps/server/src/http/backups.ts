import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import { BackupBusyError, type BackupService } from '../backup/snapshot.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';

const createInput = z.object({ target: z.enum(['local', 's3']).default('local') }).strict();
const listQuery = z.object({ target: z.enum(['local', 's3']).default('local') }).strict();

export type BackupRouteOptions = {
  /** 未配置备份密钥时手动备份返回 503，站点其他功能不受影响。 */
  services: Partial<Record<'local' | 's3', BackupService>>;
};

export function registerBackupRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, options: BackupRouteOptions): void {
  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    reply.header('cache-control', 'no-store');
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function requireAuthor(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (!authorAuth.isSiteJsonWrite(request)) return fail(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站提交。');
    return undefined;
  }

  app.post('/api/backups', { bodyLimit: 4096 }, async (request, reply) => {
    const denied = requireAuthor(request, reply);
    if (denied) return denied;
    const input = createInput.safeParse(request.body ?? {});
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供有效的备份目标。');
    const service = options.services[input.data.target];
    if (!service) {
      return fail(request, reply, 503, 'BACKUP_DISABLED',
        input.data.target === 's3' ? '未配置 S3 备份。' : '未配置 BACKUP_KEY，无法创建备份。');
    }
    try {
      const snapshot = await service.create();
      return reply.code(201).send({ code: 0, message: '', data: snapshot, requestId: request.id });
    } catch (error) {
      if (error instanceof BackupBusyError) return fail(request, reply, 409, 'BACKUP_BUSY', '已有备份正在进行。');
      throw error;
    }
  });

  app.get('/api/backups', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    const input = listQuery.safeParse(request.query);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请提供有效的备份目标。');
    const service = options.services[input.data.target];
    if (!service) return fail(request, reply, 503, 'BACKUP_DISABLED', '未配置该备份目标。');
    return { code: 0, message: '', data: { snapshots: service.list() }, requestId: request.id };
  });
}
