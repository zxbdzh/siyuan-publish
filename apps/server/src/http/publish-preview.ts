import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { publishPreviewSchema } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { computePostDiff } from '../publish/post-diff.js';
import { checkAutoPostDevice, getAutoPostBaseline, hasConfirmedAutoRoot } from '../publish/auto-post.js';
import { authenticateDevice } from './device-auth.js';
import { checkDynamicScope } from '../publish/dynamic-scope.js';

function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, data: null, requestId: request.id });
}

function ok(request: FastifyRequest, data: unknown) {
  return { code: 0, message: '', data, requestId: request.id };
}

/**
 * 设备接管前的差异预览（D24）：只读、不入队，插件据此让作者确认一次。
 * 清单里的正文不必上传，服务端只用元数据与摘要比对当前版本。
 */
export function registerPublishPreviewRoutes(app: FastifyInstance, db: AppDatabase): void {
  const currentEpoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck();
  // 与上传接口的 withdraw 同义：0 表示这次提交不会撤下缺席文章，也不恢复已下线文章。
  const withdrawSchema = z.enum(['0', '1']).optional();

  app.post<{ Querystring: { withdraw?: unknown; automatic?: unknown } }>('/api/publish/preview', { bodyLimit: 1_048_576 },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const auth = authenticateDevice(db, request.headers.authorization);
      if (auth.status === 'revoked') return fail(request, reply, 401, 'DEVICE_REVOKED', '设备授权已撤销。');
      if (auth.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请提供有效的设备令牌。');
      const withdraw = withdrawSchema.safeParse(request.query.withdraw);
      if (!withdraw.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '撤下选项格式无效。');
      const input = publishPreviewSchema.safeParse(request.body);
      if (!input.success) return fail(request, reply, 400, 'INVALID_MANIFEST', '文档清单格式无效。');
      const { target, documents } = input.data;
      // 与发布提交使用相同的范围规则；越界清单会让“撤下”清单失真，直接拒绝。
      const outOfScope = documents.some((doc) => {
        if (target.scope === 'doc' && doc.documentId !== target.documentId) return true;
        if (target.treePath === undefined) return doc.treePath !== undefined;
        if (!doc.treePath || !doc.treePath.endsWith(`/${doc.documentId}`)) return true;
        return !(target.treePath === '/' || target.treePath === doc.treePath ||
          doc.treePath.startsWith(`${target.treePath}/`));
      });
      if (outOfScope) return fail(request, reply, 400, 'INVALID_MANIFEST', '文档不在本次发布范围内。');
      const epoch = Number(currentEpoch.get() ?? 0);
      if (request.query.automatic === '1') {
        const error = checkAutoPostDevice(db, auth.device.id, epoch);
        if (error) return fail(request, reply, 403, error, '当前设备不能自动发布。');
        if (!hasConfirmedAutoRoot(db, auth.device.id, epoch, target)) {
          return fail(request, reply, 403, 'FORBIDDEN', '请先确认当前设备的目录发布。');
        }
        const baselines = documents.flatMap((doc) => {
          const baseline = getAutoPostBaseline(db, target, doc);
          if (baseline && checkDynamicScope(db, baseline.expectedRevisionId, doc.dynamicScope)) return [];
          return baseline === undefined ? [] : [{ documentId: doc.documentId, ...baseline }];
        });
        const blocked = documents.flatMap((doc) => {
          const baseline = getAutoPostBaseline(db, target, doc);
          return baseline && checkDynamicScope(db, baseline.expectedRevisionId, doc.dynamicScope)
            ? [{ documentId: doc.documentId, code: 'DYNAMIC_SCOPE_EXPANDED' }] : [];
        });
        return ok(request, { epoch, ...computePostDiff(db, target, documents, false, true), baselines, blocked });
      }
      return ok(request, { epoch, ...computePostDiff(db, target, documents, withdraw.data !== '0') });
    });
}
