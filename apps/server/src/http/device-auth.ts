import { randomInt, randomUUID } from 'node:crypto';
import { documentIdSchema, managementScope } from '@siyuan-publish/shared';
import { documentProtection, historyPause, protectionVersion, setDocumentProtection } from '../publish/document-protection.js';
import { readableBlogPost } from '../publish/blog-discovery.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';
import { hashToken, randomToken, TOKEN_PATTERN } from './auth-tokens.js';
import { deviceManagementPage } from './device-page.js';
import { isSetupComplete } from './setup.js';
import { readingStylesReady, type ReadingStyles } from './static.js';
import { shareOriginOf } from '../share-links.js';
import { DEFAULT_MIN_FREE_SPACE, freeSpace } from '../publish/retention.js';

const PAIRING_SECONDS = 600;
const MAX_PENDING = 256;
const MAX_PENDING_PER_IP = 12;
export const mobilePlatform = /mobile|android|iphone|ipad|ios\b/i;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const deviceDetails = z.object({
  name: z.string().trim().min(1).max(80),
  platform: z.string().trim().min(1).max(40),
});

const pendingDeviceCode = z.object({ deviceCode: z.string().regex(TOKEN_PATTERN) });
const userCodeInput = z.object({ userCode: z.string().trim().max(9).toUpperCase()
  .regex(/^[2-9A-HJ-NP-Z]{4}-?[2-9A-HJ-NP-Z]{4}$/).transform((code) => code.replace('-', '')) });
type PendingDevice = { name: string; platform: string; expiresAt: number; approvedAt: number | null; claimedDeviceId: string | null };
type AuthorizedDevice = { id: string; name: string; platform: string; autoPublish: number; revokedAt: number | null };

// 后续插件接口共用此检查，每次请求都读取撤销状态。
export function authenticateDevice(db: AppDatabase, authorization: string | undefined) {
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!token) return { status: 'missing' } as const;
  const device = db.prepare(`SELECT id, name, platform, auto_publish AS autoPublish, revoked_at AS revokedAt
    FROM devices WHERE token_hash = ?`).get(hashToken(token)) as AuthorizedDevice | undefined;
  if (!device) return { status: 'missing' } as const;
  if (device.revokedAt !== null) return { status: 'revoked' } as const;
  return { status: 'authenticated', device: {
    id: device.id, name: device.name, platform: device.platform, autoPublish: Boolean(device.autoPublish),
  } } as const;
}

export function registerDeviceAuthRoutes(
  app: FastifyInstance, db: AppDatabase, config: Config, authorAuth: ReturnType<typeof registerAuthorAuthRoutes>,
  page: ReadingStyles, backupTargets: string[],
): void {
  const siteUrl = config.siteUrl ? new URL(config.siteUrl) : undefined;
  const startPairing = db.transaction((device: z.infer<typeof deviceDetails>, requestIp: string) => {
    const now = Date.now();
    db.prepare('DELETE FROM device_authorizations WHERE expires_at <= ?').run(now);
    // 同时限制总量与单来源的未领取请求，避免少量请求占满站点名额。
    const count = db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN request_ip = ? THEN 1 END) AS fromIp
      FROM device_authorizations WHERE claimed_device_id IS NULL`).get(requestIp) as { total: number; fromIp: number };
    if (count.total >= MAX_PENDING || count.fromIp >= MAX_PENDING_PER_IP) return;

    while (true) {
      const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      const deviceCode = randomToken();
      const expiresAt = now + PAIRING_SECONDS * 1000;
      const result = db.prepare(`INSERT INTO device_authorizations
        (device_code_hash, user_code_hash, name, platform, request_ip, expires_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_code_hash) DO NOTHING`)
        .run(hashToken(deviceCode), hashToken(code), device.name, device.platform, requestIp, expiresAt);
      if (result.changes) return { userCode: `${code.slice(0, 4)}-${code.slice(4)}`, deviceCode, expiresAt };
    }
  });

  const findPending = db.prepare(`SELECT name, platform, expires_at AS expiresAt, approved_at AS approvedAt,
    claimed_device_id AS claimedDeviceId FROM device_authorizations WHERE device_code_hash = ? AND expires_at > ?`);
  const findAuthorPairing = db.prepare(`SELECT approved_at AS approvedAt, claimed_device_id AS claimedDeviceId
    FROM device_authorizations WHERE user_code_hash = ? AND expires_at > ?`);
  const claimPairing = db.transaction((digest: string) => {
    const now = Date.now();
    const pending = findPending.get(digest, now) as PendingDevice | undefined;
    if (!pending || pending.claimedDeviceId) return { status: 'missing' } as const;
    if (pending.approvedAt === null) return { status: 'pending' } as const;

    // 创建设备与记下领取结果必须一起提交，令牌仍只在首次领取时发出。
    const deviceId = randomUUID();
    const deviceToken = randomToken();
    db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
      .run(deviceId, pending.name, pending.platform, hashToken(deviceToken), now);
    db.prepare('UPDATE device_authorizations SET claimed_device_id = ? WHERE device_code_hash = ?').run(deviceId, digest);
    return { status: 'issued', deviceId, deviceToken } as const;
  });

  function noStore(reply: FastifyReply) {
    return reply.header('cache-control', 'no-store');
  }

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function ok(request: FastifyRequest, data: unknown) {
    return { code: 0, message: '', data, requestId: request.id };
  }

  function missingPairing(request: FastifyRequest, reply: FastifyReply) {
    return fail(request, reply, 404, 'DEVICE_AUTHORIZATION_NOT_FOUND', '设备授权无效、已过期或已领取。');
  }

  function requireAuthorWrite(request: FastifyRequest, reply: FastifyReply) {
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (!authorAuth.isSiteJsonWrite(request)) return fail(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站设备管理页提交。');
    return undefined;
  }

  app.get('/api/auth/device/info', async (request, reply) => {
    noStore(reply);
    // 探测只读，未初始化时也能识别发布站并给出下一步。
    return ok(request, { service: 'siyuan-publish', origin: siteUrl?.origin ?? null,
      pairingReady: Boolean(siteUrl && config.githubClientId && config.githubClientSecret && isSetupComplete(db)) });
  });

  app.post('/api/auth/device/status', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    const plugin = pendingDeviceCode.safeParse(request.body);
    let pairing: Pick<PendingDevice, 'approvedAt' | 'claimedDeviceId'> | undefined;
    if (plugin.success) {
      pairing = findPending.get(hashToken(plugin.data.deviceCode), Date.now()) as PendingDevice | undefined;
    } else {
      if (requireAuthorWrite(request, reply)) return reply;
      const author = userCodeInput.safeParse(request.body);
      if (!author.success) return fail(request, reply, 400, 'BAD_REQUEST', '请输入八位设备短码。');
      pairing = findAuthorPairing.get(hashToken(author.data.userCode), Date.now()) as typeof pairing;
    }
    if (!pairing) return missingPairing(request, reply);
    if (pairing.claimedDeviceId) {
      const revoked = db.prepare('SELECT revoked_at FROM devices WHERE id = ?').pluck().get(pairing.claimedDeviceId);
      if (revoked !== null) return ok(request, { state: 'revoked' });
      return ok(request, { state: 'claimed', ...(!plugin.success ? { deviceId: pairing.claimedDeviceId } : {}) });
    }
    return ok(request, { state: pairing.approvedAt === null ? 'awaitingApproval' : 'awaitingClaim' });
  });

  app.post('/api/auth/device/start', { bodyLimit: 4096 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const device = deviceDetails.safeParse(request.body);
    if (!device.success) return reply.code(400).send({ code: 'BAD_REQUEST', message: '请提供有效的设备名称和平台。', data: null, requestId: request.id });
    if (!siteUrl) return reply.code(503).send({ code: 'SITE_URL_REQUIRED', message: '请先配置站点地址。', data: null, requestId: request.id });
    const pairing = startPairing.immediate(device.data, request.ip);
    if (!pairing) return reply.header('retry-after', PAIRING_SECONDS).code(429).send({ code: 'RATE_LIMITED', message: '待处理的设备授权过多，请稍后再试。', data: null, requestId: request.id });
    return reply.code(201).send({ code: 0, message: '', data: {
      ...pairing, verificationUrl: new URL('/admin/devices', siteUrl).href, expiresIn: PAIRING_SECONDS,
    }, requestId: request.id });
  });

  app.post('/api/auth/device/preview', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    if (requireAuthorWrite(request, reply)) return reply;
    const input = userCodeInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请输入八位设备短码。');
    const pending = db.prepare(`SELECT name, platform, expires_at AS expiresAt FROM device_authorizations
      WHERE user_code_hash = ? AND expires_at > ? AND approved_at IS NULL`)
      .get(hashToken(input.data.userCode), Date.now());
    if (!pending) return missingPairing(request, reply);
    return ok(request, pending);
  });

  app.post('/api/auth/device/approve', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    if (requireAuthorWrite(request, reply)) return reply;
    const input = userCodeInput.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请输入八位设备短码。');
    const now = Date.now();
    const changed = db.prepare(`UPDATE device_authorizations SET approved_at = ?
      WHERE user_code_hash = ? AND expires_at > ? AND approved_at IS NULL`)
      .run(now, hashToken(input.data.userCode), now);
    if (!changed.changes) return missingPairing(request, reply);
    return ok(request, null);
  });

  app.post('/api/auth/device/token', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    const input = pendingDeviceCode.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '设备领取凭据格式无效。');
    const result = claimPairing.immediate(hashToken(input.data.deviceCode));
    if (result.status === 'missing') return missingPairing(request, reply);
    if (result.status === 'pending') return fail(request, reply, 409, 'AUTHORIZATION_PENDING', '等待作者确认设备。');
    return ok(request, { deviceId: result.deviceId, deviceToken: result.deviceToken });
  });

  const protectionInput = z.object({ paused: z.boolean(), version: z.number().int().nonnegative().safe() }).strict();
  app.route<{ Params: { documentId: string } }>({
    method: ['GET', 'POST'], url: '/api/device/protection/:documentId', bodyLimit: 4096,
    handler: async (request, reply) => {
      noStore(reply);
      const auth = authenticateDevice(db, request.headers.authorization);
      if (auth.status !== 'authenticated') return fail(request, reply, 401,
        auth.status === 'revoked' ? 'DEVICE_REVOKED' : 'AUTH_REQUIRED', '请重新核对设备授权。');
      const id = documentIdSchema.safeParse(request.params.documentId);
      if (!id.success) return fail(request, reply, 400, 'BAD_REQUEST', '文档 ID 无效。');
      if (request.method !== 'POST') return ok(request, documentProtection(db, id.data));
      const input = protectionInput.safeParse(request.body);
      if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请先核对本篇自动更新状态。');
      const result = setDocumentProtection(db, id.data, input.data.version, input.data.paused);
      return result ? ok(request, result) : fail(request, reply, 409, 'PROTECTION_STALE', '其他设备已修改状态，请刷新。');
    },
  });

  app.get('/api/device/me', async (request, reply) => {
    noStore(reply);
    const result = authenticateDevice(db, request.headers.authorization);
    if (result.status === 'revoked') return fail(request, reply, 401, 'DEVICE_REVOKED', '设备授权已撤销。');
    if (result.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请提供有效的设备令牌。');
    db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(Date.now(), result.device.id);
    // epoch 跟随设备接管递增，插件据此判断是否需要先展示差异并确认（D24）。
    const epoch = db.prepare('SELECT epoch FROM publish_state WHERE id = 1').pluck().get() as number | undefined;
    const automatic = db.prepare('SELECT id FROM devices WHERE auto_publish = 1 AND revoked_at IS NULL').get() as { id: string } | undefined;
    const otherAuthorizedDevices = !!db.prepare('SELECT 1 FROM devices WHERE id <> ? AND revoked_at IS NULL LIMIT 1').get(result.device.id);
    return ok(request, { ...result.device, epoch: epoch ?? 0, protectionVersion: protectionVersion(db),
      autoPostDevice: automatic ? automatic.id === result.device.id ? 'current' : 'other' : null, otherAuthorizedDevices });
  });

  // 只返回状态摘要。快照名、存储位置、错误详情和设备令牌都不属于发布设备可读信息。
  const backupStatus = db.prepare(`SELECT
    COALESCE((SELECT state FROM backup_snapshots WHERE target = @target ORDER BY created_at DESC, rowid DESC LIMIT 1), 'none') AS state,
    max(created_at) AS lastSuccessAt FROM backup_snapshots WHERE target = @target AND state = 'complete'`);
  app.get('/api/device/status', async (request, reply) => {
    noStore(reply);
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status !== 'authenticated') return fail(request, reply, 401,
      auth.status === 'revoked' ? 'DEVICE_REVOKED' : 'AUTH_REQUIRED', '请重新核对设备授权。');
    const [freeBytes, readingStyles] = await Promise.all([
      freeSpace(config.dataDir).catch(() => null), readingStylesReady(config.dataDir, page),
    ]);
    if (authenticateDevice(db, request.headers.authorization).status !== 'authenticated') {
      return fail(request, reply, 401, 'DEVICE_REVOKED', '设备授权已撤销。');
    }
    const automatic = db.prepare(`SELECT d.id, d.name FROM publish_state s JOIN devices d ON d.id = s.auto_device_id
      WHERE s.id = 1 AND d.auto_publish = 1 AND d.revoked_at IS NULL`).get() as { id: string; name: string } | undefined;
    return ok(request, {
      deviceId: auth.device.id, checkedAt: Date.now(), shareOrigin: shareOriginOf(config.shareUrl ?? config.siteUrl),
      autoDevice: automatic ? { name: automatic.name, current: automatic.id === auth.device.id } : null,
      freeBytes, minFreeBytes: config.minFreeSpace ?? DEFAULT_MIN_FREE_SPACE, readingStyles,
      backups: backupTargets.map(target => ({ target, ...backupStatus.get({ target }) as object })),
    });
  });
  // 与读者打开文章的条件对齐：在线目录没有正文，也不能提示为可读文章。
  const postState = db.prepare(`SELECT po.alias, po.status, po.auto_update_paused AS autoUpdatePaused,
      p.id AS publicationId, r.title, r.id AS revisionId, r.created_at AS updatedAt, COALESCE(po.status = 'active' AND r.state = 'active' AND r.has_body = 1 AND ${readableBlogPost}, 0) AS readable
    FROM posts po JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
    JOIN documents d ON d.id = p.document_id
    LEFT JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE p.document_id = ? ORDER BY p.updated_at DESC LIMIT 1`);
  const resumePost = db.prepare(`UPDATE posts SET auto_update_paused = 0
    WHERE publication_id = (SELECT p.id FROM publications p WHERE p.kind = 'post' AND p.document_id = ?
      ORDER BY p.updated_at DESC LIMIT 1)`);

  type PostStateRow = { alias: string; status: string; autoUpdatePaused: number; revisionId: string | null;
    publicationId: string; title: string | null; readable: number };
  type PostStateResult = { ok: true; state: PostStateRow } | { ok: false; reply: FastifyReply };

  function devicePostState(request: FastifyRequest, reply: FastifyReply, documentId: string): PostStateResult {
    noStore(reply);
    const auth = authenticateDevice(db, request.headers.authorization);
    if (auth.status === 'revoked') {
      return { ok: false, reply: fail(request, reply, 401, 'DEVICE_REVOKED', '设备授权已撤销。') };
    }
    if (auth.status !== 'authenticated') {
      return { ok: false, reply: fail(request, reply, 401, 'AUTH_REQUIRED', '请提供有效的设备令牌。') };
    }
    if (!/^\d{14}-[a-z0-9]{7}$/.test(documentId)) {
      return { ok: false, reply: fail(request, reply, 404, 'NOT_FOUND', '找不到这篇文章。') };
    }
    const state = postState.get(documentId) as PostStateRow | undefined;
    if (!state) return { ok: false, reply: fail(request, reply, 404, 'NOT_FOUND', '这个文档还不是博客文章。') };
    return { ok: true, state };
  }

  /** 插件读取文章是否因历史恢复而暂停自动更新（D34）。 */
  app.get<{ Params: { documentId: string } }>('/api/device/posts/:documentId', async (request, reply) => {
    const result = devicePostState(request, reply, request.params.documentId);
    if (!result.ok) return result.reply;
    return ok(request, { documentId: request.params.documentId, ...result.state,
      ...(historyPause(db, 'blog').paused && { blogPaused: true }),
      autoUpdatePaused: result.state.autoUpdatePaused === 1, readable: result.state.readable === 1 });
  });

  /** 作者检查完源笔记后手动恢复自动更新；只清暂停标记，不触发发布。 */
  app.post<{ Params: { documentId: string }; Body: { revisionId?: string } }>('/api/device/posts/:documentId/resume', async (request, reply) => {
    const result = devicePostState(request, reply, request.params.documentId);
    if (!result.ok) return result.reply;
    // 另一端可能已经再次恢复；新插件只能解除自己刚核对过的版本，旧插件仍支持空请求。
    if (request.body?.revisionId !== undefined && request.body.revisionId !== result.state.revisionId) {
      return fail(request, reply, 409, 'PROTECTION_STALE', '线上版本已变化，请重新核对后再恢复自动更新。');
    }
    resumePost.run(request.params.documentId);
    return ok(request, { documentId: request.params.documentId, ...result.state, autoUpdatePaused: false,
      ...(historyPause(db, 'blog').paused && { blogPaused: true }),
      readable: result.state.readable === 1 });
  });

  const listPermissions = db.prepare(`SELECT id, scope, expires_at AS expiresAt, approved_at IS NOT NULL AS approved
    FROM device_permissions WHERE device_id = ? AND (approved_at IS NOT NULL OR expires_at > ?) ORDER BY scope`);
  function permissions(deviceId: string) {
    const rows = listPermissions.all(deviceId, Date.now()) as Array<{ id: string; scope: string; expiresAt: number; approved: number }>;
    return rows.map(row => ({ ...row, approved: !!row.approved }));
  }
  const application = z.object({ scope: managementScope }).strict();
  const decision = z.object({ id: z.string().uuid(), decision: z.enum(['approve', 'revoke']) }).strict();
  app.route({
    method: ['GET', 'POST'], url: '/api/device/management', bodyLimit: 4096,
    handler: async (request, reply) => {
      noStore(reply);
      const auth = authenticateDevice(db, request.headers.authorization);
      if (auth.status !== 'authenticated') return fail(request, reply, 401, 'AUTH_REQUIRED', '请重新核对设备授权。');
      const deviceId = auth.device.id;
      if (request.method === 'GET') return ok(request, { permissions: permissions(deviceId) });
      const input = application.safeParse(request.body);
      if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请选择一项管理权限。');
      // 申请时只返回一次秘密，网页只显示申请编号。过期后重新请求不会复活旧凭据。
      const id = randomUUID(), token = randomToken(), now = Date.now();
      const expiresAt = now + PAIRING_SECONDS * 1000;
      const result = db.prepare(`INSERT INTO device_permissions (id, device_id, scope, token_hash, expires_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(device_id, scope) DO UPDATE SET
        id = excluded.id, token_hash = excluded.token_hash, expires_at = excluded.expires_at
        WHERE approved_at IS NULL AND expires_at <= ?`).run(id, deviceId, input.data.scope, hashToken(token), expiresAt, now);
      if (!result.changes) return fail(request, reply, 409, 'PERMISSION_EXISTS', '已有申请或授权，请刷新后核对。');
      return reply.code(201).send(ok(request, { id, token, expiresAt }));
    },
  });
  app.post<{ Params: { id: string } }>('/api/devices/:id/management', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    if (requireAuthorWrite(request, reply)) return reply;
    const input = decision.safeParse(request.body);
    if (!input.success) return fail(request, reply, 400, 'BAD_REQUEST', '请核对申请编号和操作。');
    const now = Date.now();
    const changed = input.data.decision === 'approve'
      ? db.prepare(`UPDATE device_permissions SET approved_at = ? WHERE id = ? AND device_id = ?
          AND approved_at IS NULL AND expires_at > ? AND EXISTS
          (SELECT 1 FROM devices WHERE id = device_id AND revoked_at IS NULL)`).run(now, input.data.id, request.params.id, now)
      : db.prepare('DELETE FROM device_permissions WHERE id = ? AND device_id = ?').run(input.data.id, request.params.id);
    if (!changed.changes) return fail(request, reply, 409, 'PERMISSION_STALE', '申请已过期或已处理，请刷新列表。');
    return ok(request, { permissions: permissions(request.params.id) });
  });
  app.get('/admin/devices', async (request, reply) => {
    noStore(reply).header('referrer-policy', 'no-referrer');
    if (!authorAuth.getAuthor(request)) return reply.redirect('/auth/github?next=devices');
    const nonce = randomToken();
    return reply.header('content-security-policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
      .type('text/html; charset=utf-8').send(deviceManagementPage(nonce));
  });

  app.get('/api/devices', async (request, reply) => {
    noStore(reply);
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    const devices = db.prepare(`SELECT id, name, platform, auto_publish AS autoPublish,
        authorized_at AS authorizedAt, revoked_at AS revokedAt
      FROM devices ORDER BY authorized_at DESC, id`).all() as Array<{ id: string; platform: string; autoPublish: number }>;
    return ok(request, devices.map((device) => ({ ...device, permissions: permissions(device.id), mobile: mobilePlatform.test(device.platform), autoPublish: device.autoPublish === 1 })));
  });

  /**
   * 指定自动发布设备（D48）：新授权不会自动成为自动发布设备，必须由作者单独指定。
   * 真正换设备才递增 epoch，重复指定同一台设备不应让在途任务失效。
   */
  const designateAutoDevice = db.transaction((id: string) => {
    const device = db.prepare('SELECT platform, revoked_at AS revokedAt FROM devices WHERE id = ?')
      .get(id) as { platform: string; revokedAt: number | null } | undefined;
    if (!device || device.revokedAt !== null) return { status: 'missing' } as const;
    if (mobilePlatform.test(device.platform)) return { status: 'mobile' } as const;
    const state = db.prepare('SELECT auto_device_id AS autoDeviceId, epoch FROM publish_state WHERE id = 1')
      .get() as { autoDeviceId: string | null; epoch: number } | undefined;
    if (state?.autoDeviceId === id) return { status: 'ok', epoch: state.epoch } as const;
    // 唯一索引保证同时只有一台；先清旧设备再写新设备，两步在同一事务内。
    db.prepare('UPDATE devices SET auto_publish = 0 WHERE auto_publish = 1').run();
    db.prepare('UPDATE devices SET auto_publish = 1 WHERE id = ?').run(id);
    if (!state) {
      db.prepare('INSERT INTO publish_state (id, epoch, auto_device_id) VALUES (1, 1, ?)').run(id);
      return { status: 'ok', epoch: 1 } as const;
    }
    db.prepare('UPDATE publish_state SET epoch = epoch + 1, auto_device_id = ? WHERE id = 1').run(id);
    return { status: 'ok', epoch: state.epoch + 1 } as const;
  });

  app.post<{ Params: { id: string } }>('/api/devices/:id/auto-publish', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    if (requireAuthorWrite(request, reply)) return reply;
    const result = designateAutoDevice.immediate(request.params.id);
    if (result.status === 'mobile') return fail(request, reply, 403, 'FORBIDDEN', '自动发布只能指定桌面设备。');
    if (result.status === 'missing') return fail(request, reply, 404, 'NOT_FOUND', '找不到该设备或授权已撤销。');
    return ok(request, { deviceId: request.params.id, epoch: result.epoch });
  });

  app.post<{ Params: { id: string } }>('/api/devices/:id/revoke', { bodyLimit: 4096 }, async (request, reply) => {
    noStore(reply);
    if (requireAuthorWrite(request, reply)) return reply;
    const result = db.prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), auto_publish = 0 WHERE id = ?')
      .run(Date.now(), request.params.id);
    if (!result.changes) return fail(request, reply, 404, 'NOT_FOUND', '找不到该设备。');
    // 撤销自动发布设备后清除站点指向，避免把已撤销设备继续当作接管方。
    db.prepare('UPDATE publish_state SET auto_device_id = NULL WHERE auto_device_id = ?').run(request.params.id);
    return ok(request, null);
  });
}
