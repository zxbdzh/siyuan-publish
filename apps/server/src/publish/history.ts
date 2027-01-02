import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { validAsset } from '../asset-store.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db.js';
import { historyPause, setHistoryPause } from './document-protection.js';
import { blogBatches, blogRestorePlan, restoreNavigation } from './blog-history.js';
import { revisionPlan } from './revision-plan.js';
import { z } from 'zod';
import { historyPage } from '../http/history-page.js';
import { pruneHistory } from './retention.js';
import { copyShareDynamicScopes, saveDynamicScope } from './dynamic-scope.js';
import { markMemberChanges } from './share-members.js';
import { removeInteractions, saveInteractions } from '../interactions.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { renderArticlePage } from '../render/article-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import { removeSearchIndex, saveSearchIndex } from '../search/index.js';
import type { registerAuthorAuthRoutes } from '../http/author-auth.js';
import type { PageContext } from '../http/shares.js';


type RevisionRow = {
  id: string; publicationId: string; documentId: string; kind: 'share' | 'post'; seq: number; title: string; html: string;
  digest: string; summary: string | null; sourceUpdatedAt: number | null; plainText: string | null;
  hasBody: number; autoSummary: string | null; currentRevisionId: string | null; maxSeq: number;
  directoryCount: number | null; titleImage: string | null; tagJson: string | null;
};

/**
 * 发布历史、预览与恢复。
 * 恢复会复制目标版本生成一条新版本，而不是把旧版本设回当前版本：
 * `(publication_id, seq)` 有唯一约束，直接复用旧 seq 会让后续发布撞键。
 */
export function registerHistoryRoutes(app: FastifyInstance, db: AppDatabase,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, page: PageContext, retention: number, dataDir: string,
  shareUrl: string | undefined) {
  const getPublication = db.prepare(`SELECT p.id, p.kind, p.current_revision_id AS currentRevisionId, w.remark, po.auto_update_paused AS postPaused
    FROM publications p LEFT JOIN share_workflows w ON w.publication_id = p.id
    LEFT JOIN posts po ON po.publication_id = p.id WHERE p.id = ?`);
  const listRevisions = db.prepare(`SELECT r.id, r.seq, r.title, r.created_at AS createdAt, r.state,
      (p.current_revision_id = r.id) AS isCurrent
    FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE r.publication_id = ? ORDER BY r.seq DESC LIMIT ?`);
  const getRevision = db.prepare(`SELECT r.id, r.publication_id AS publicationId, p.kind, p.document_id AS documentId, r.seq, r.title, r.html,
      r.digest, r.summary, r.source_updated_at AS sourceUpdatedAt, r.plain_text AS plainText,
      r.has_body AS hasBody, r.auto_summary AS autoSummary, r.share_directory_count AS directoryCount,
      r.title_image AS titleImage, r.post_tags_json AS tagJson,
      p.current_revision_id AS currentRevisionId,
      (SELECT MAX(seq) FROM revisions WHERE publication_id = r.publication_id) AS maxSeq
    FROM revisions r JOIN publications p ON p.id = r.publication_id WHERE r.id = ?`);
  const insertRevision = db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary,
      source_updated_at, created_at, created_by_device_id, state, plain_text, has_body, auto_summary, share_directory_count, title_image, post_tags_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?, ?, ?)`);
  const copyAssets = db.prepare(`INSERT INTO revision_assets (revision_id, asset_hash, logical_path)
    SELECT ?, asset_hash, logical_path FROM revision_assets WHERE revision_id = ?`);
  const copySnapshots = db.prepare(`INSERT INTO av_snapshots (revision_id, av_id, view_type, columns_json, rows_json)
    SELECT ?, av_id, view_type, columns_json, rows_json FROM av_snapshots WHERE revision_id = ?`);
  const copyShareDocuments = db.prepare(`INSERT INTO share_revision_documents (revision_id, document_id, position, title, tree_path, html)
    SELECT ?, document_id, position, title, tree_path, html FROM share_revision_documents WHERE revision_id = ?`);
  const supersede = db.prepare("UPDATE revisions SET state = 'superseded' WHERE id = ? AND state = 'active'");
  const switchRevision = db.prepare('UPDATE publications SET current_revision_id = ?, updated_at = ? WHERE id = ?');
  const pausePost = db.prepare('UPDATE posts SET auto_update_paused = CASE WHEN ? THEN 1 ELSE auto_update_paused END, updated_at = ? WHERE publication_id = ?');
  const postStatus = db.prepare('SELECT status FROM posts WHERE publication_id = ?').pluck();
  const tagsOf = db.prepare(`SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = ?`);

  const assetsOf = db.prepare(`SELECT DISTINCT a.storage_key AS storageKey, a.hash, a.size
    FROM revision_assets ra JOIN assets a ON a.hash = ra.asset_hash
    WHERE ra.revision_id IN (SELECT value FROM json_each(?))`);
  async function intact(revisions: string[]) {
    const files = assetsOf.all(JSON.stringify(revisions)) as Array<{ storageKey: string; hash: string; size: number }>;
    for (const file of files) {
      if (!await validAsset(join(dataDir, file.storageKey), file.hash, file.size)) return false;
    }
    return true;
  }

  function fail(request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) {
    reply.header('cache-control', 'no-store');
    return reply.code(status).send({ code, message, data: null, requestId: request.id });
  }

  function requireAuthor(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (request.method !== 'GET' && !authorAuth.isSiteJsonWrite(request)) {
      return fail(request, reply, 403, 'CSRF_CHECK_FAILED', '请从本站管理页提交。');
    }
    return undefined;
  }

  /**
   * 复制目标版本为新版本并切换当前指针。
   * 调用方负责事务边界；这里只保证单次恢复的写操作全部落地或全部回滚。
   */
  function restoreOne(revisionId: string, wholeBlog = false, cover?: string | null) {
    const target = getRevision.get(revisionId) as RevisionRow | undefined;
    if (!target) return { status: 'missing' as const };
    // 焚毁是永久停用该分享，检查必须先于“当前版本”短路。
    if (target.kind === 'share' && db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(target.publicationId) !== null) {
      return { status: 'burned' as const, publicationId: target.publicationId };
    }
    if (target.currentRevisionId === revisionId && (!wholeBlog || target.titleImage === cover)) return { status: 'current' as const, publicationId: target.publicationId };
    const now = Date.now();
    const newId = randomUUID();
    insertRevision.run(newId, target.publicationId, target.maxSeq + 1, target.title, target.html, target.digest,
      target.summary, target.sourceUpdatedAt, now, target.plainText, target.hasBody, target.autoSummary, target.directoryCount, wholeBlog ? cover : target.titleImage, target.tagJson);
    // 附件引用整行复制；文件在内容库中按哈希共享，恢复不需要重新写入。
    copyAssets.run(newId, revisionId);
    copySnapshots.run(newId, revisionId);
    if (target.kind === 'share') {
      copyShareDocuments.run(newId, revisionId);
      markMemberChanges(db, newId, target.currentRevisionId);
      copyShareDynamicScopes(db, revisionId, newId);
      setHistoryPause(db, target.publicationId, true);
    } else {
      saveDynamicScope(db, newId, undefined, revisionId);
    }
    if (target.currentRevisionId) supersede.run(target.currentRevisionId);
    switchRevision.run(newId, now, target.publicationId);
    if (target.kind === 'post') {
      pausePost.run(Number(!wholeBlog), now, target.publicationId);
      // 旧版本未记录标签时保留现有关系，不能因为缺失历史数据清掉作者的标签。
      if (target.tagJson !== null) {
        db.prepare('DELETE FROM post_tags WHERE publication_id = ?').run(target.publicationId);
        db.prepare('INSERT OR IGNORE INTO tags (name) SELECT value FROM json_each(?)').run(target.tagJson);
        db.prepare('INSERT INTO post_tags (publication_id, tag_id) SELECT ?, id FROM tags WHERE name IN (SELECT value FROM json_each(?))')
          .run(target.publicationId, target.tagJson);
      }
      // 文章被撤下时恢复只换内容，不改变公开状态，也不把索引重新加回公开范围。
      if ((postStatus.get(target.publicationId) as string | undefined) === 'active') {
        if (target.hasBody) saveInteractions(db, target.publicationId, target.html);
        else removeInteractions(db, target.publicationId);
        const tags = (tagsOf.all(target.publicationId) as Array<{ name: string }>).map(({ name }) => name);
        saveSearchIndex(db, { publicationId: target.publicationId, title: target.title,
          text: target.plainText ?? '', tags });
      } else {
        removeSearchIndex(db, target.publicationId);
        removeInteractions(db, target.publicationId);
      }
    }
    return { status: 'restored' as const, publicationId: target.publicationId, revisionId: newId };
  }

  app.get<{ Querystring: { publication?: string; batches?: string } }>('/admin/history', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const id = z.string().uuid().safeParse(request.query.publication);
    if (!authorAuth.getAuthor(request)) {
      if (!id.success && request.query.batches !== undefined) return reply.redirect('/auth/github?next=history-batches');
      return reply.redirect('/auth/github?next=history' + (id.success ? '&publication=' + id.data : ''));
    }
    const nonce = randomBytes(16).toString('base64');
    reply.header('content-security-policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    return reply.type('text/html; charset=utf-8').send(historyPage(nonce, id.success ? id.data : ''));
  });

  // 后台首页只给最近的入口和需要处理的暂停项。更久的历史可从插件的「已发布」直接定位。
  app.get<{ Querystring: { offset?: string } }>('/api/history/recent', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const offset = z.coerce.number().int().min(0).max(1_000_000).safeParse(request.query.offset ?? 0);
    if (!offset.success) return fail(request, reply, 400, 'BAD_REQUEST', '页码无效。');
    const items = db.prepare(`SELECT p.id AS publicationId, p.kind, r.title, w.remark, r.created_at AS createdAt,
        COALESCE(h.paused, po.auto_update_paused, 0) AS paused
      FROM publications p JOIN revisions r ON r.id = p.current_revision_id
      LEFT JOIN share_workflows w ON w.publication_id = p.id
      LEFT JOIN history_pauses h ON h.scope = p.id LEFT JOIN posts po ON po.publication_id = p.id
      ORDER BY paused DESC, r.created_at DESC, p.id LIMIT 21 OFFSET ?`).all(offset.data);
    return { code: 0, message: '', data: { items: items.slice(0, 20), hasMore: items.length > 20 }, requestId: request.id };
  });
  app.get<{ Params: { publicationId: string } }>('/api/history/:publicationId', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const publication = getPublication.get(request.params.publicationId) as
      { id: string; kind: string; currentRevisionId: string | null } | undefined;
    if (!publication) return fail(request, reply, 404, 'NOT_FOUND', '找不到该发布对象。');
    const pause = historyPause(db, publication.id);
    const burned = publication.kind === 'share' && db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?')
      .pluck().get(publication.id) !== null;
    const revisions = (listRevisions.all(publication.id, retention) as Array<{
      id: string; seq: number; title: string; createdAt: number; state: string; isCurrent: number }>)
      .map((row) => ({ ...row, isCurrent: row.isCurrent === 1, restorable: !burned && row.isCurrent !== 1 }));
    return { code: 0, message: '', data: { ...publication, retention, revisions, pause, burned }, requestId: request.id };
  });

  app.post<{ Params: { scope: string }; Body: { version?: number } }>('/api/history/:scope/resume',
    { bodyLimit: 1024 }, async (request, reply) => {
      if (requireAuthor(request, reply)) return reply;
      const { scope } = request.params;
      const result = db.transaction(() => {
        const pause = historyPause(db, scope);
        if (!pause.paused || pause.version !== request.body?.version) return;
        return setHistoryPause(db, scope, false);
      }).immediate();
      if (!result) return fail(request, reply, 409, 'PROTECTION_STALE', '暂停状态已变化，请重新核对。');
      return { code: 0, message: '', data: result, requestId: request.id };
    });
  function reviewRevision(request: FastifyRequest<{ Params: { revisionId: string } }>, reply: FastifyReply) {
    const plan = revisionPlan(db, request.params.revisionId, shareUrl);
    if (typeof plan !== 'string') return plan;
    if (plan === 'missing') fail(request, reply, 404, 'NOT_FOUND', '找不到该历史版本。');
    if (plan === 'current') fail(request, reply, 409, 'ALREADY_CURRENT', '这个版本已经是当前版本。');
    if (plan === 'burned') fail(request, reply, 409, 'SHARE_BURNED', '焚毁后的分享不能恢复。');
    if (plan === 'blocked') fail(request, reply, 409, 'HISTORY_UNAVAILABLE', '成员记录不完整或与当前发布范围冲突，无法恢复。');
  }

  app.get<{ Params: { revisionId: string } }>('/api/history/:revisionId/plan', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const data = reviewRevision(request, reply);
    if (!data) return reply;
    return { code: 0, message: '', data, requestId: request.id };
  });

  app.post<{ Params: { revisionId: string }; Body: { confirmation?: string } }>(
    '/api/history/:revisionId/restore', { bodyLimit: 1024 }, async (request, reply) => {
      if (requireAuthor(request, reply)) return reply;
      const ref = reviewRevision(request, reply);
      if (!ref) return reply;
      const id = request.params.revisionId;
      // 旧接口只兼容单篇。资料集即使本次只有一个成员，也需要先展示并确认整套差异。
      if ((ref.collection || request.body?.confirmation !== undefined) && ref.confirmation !== request.body?.confirmation) {
        return fail(request, reply, 409, 'BASE_CONFLICT', '请先核对当前权限、成员和附件变化。');
      }
      if (!await intact([id])) return fail(request, reply, 409, 'ASSET_MISSING', '历史附件缺失或损坏，未切换版本。');
      if (requireAuthor(request, reply)) return reply;
      const result = db.transaction(() => {
        const fresh = revisionPlan(db, id, shareUrl);
        if (typeof fresh === 'string' || fresh.confirmation !== ref.confirmation) return;
        const copy = restoreOne(id);
        if (copy.status !== 'restored') return;
        pruneHistory(db, retention);
        return { publicationId: copy.publicationId, revisionId: copy.revisionId, readable: fresh.readable, url: fresh.url };
      }).immediate();
      if (!result) return fail(request, reply, 409, 'BASE_CONFLICT', '版本或权限已变化，请重新核对。');
      return { code: 0, message: '', data: result, requestId: request.id };
    });

  app.get('/api/history/batches', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    return { code: 0, message: '', data: blogBatches(db, retention), requestId: request.id };
  });

  app.get<{ Params: { jobId: string }; Querystring: { mode?: string } }>('/api/history/batches/:jobId/plan', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const mode = request.query.mode;
    if (mode !== 'batch' && mode !== 'blog') return fail(request, reply, 400, 'BAD_REQUEST', '请选择恢复范围。');
    const plan = blogRestorePlan(db, request.params.jobId, mode);
    if (!plan) return fail(request, reply, 409, 'HISTORY_UNAVAILABLE', '没有完整的历史记录，无法恢复这个范围。');
    return { code: 0, message: '', data: plan, requestId: request.id };
  });

  app.post<{ Params: { jobId: string }; Body: { mode?: string; confirmation?: string } }>(
    '/api/history/batches/:jobId/restore', { bodyLimit: 1024 }, async (request, reply) => {
      if (requireAuthor(request, reply)) return reply;
      // 旧请求不带范围时仍只还原该批文章，不能隐式升级为整个博客。
      const mode = request.body?.mode ?? 'batch';
      if (mode !== 'batch' && mode !== 'blog') return fail(request, reply, 400, 'BAD_REQUEST', '请选择恢复范围。');
      const ref = blogRestorePlan(db, request.params.jobId, mode);
      if (!ref) return fail(request, reply, 409, 'HISTORY_UNAVAILABLE', '没有完整的历史记录，无法恢复这个范围。');
      if ((mode === 'blog' || request.body?.confirmation !== undefined) && ref.confirmation !== request.body?.confirmation) {
        return fail(request, reply, 409, 'BASE_CONFLICT', '文章或目录已变化，请重新核对。');
      }
      const targets = ref.items.filter(item => item.action === 'restore').map(item => item.revisionId);
      if (!await intact(targets)) return fail(request, reply, 409, 'ASSET_MISSING', '历史附件缺失或损坏，未恢复任何文章。');
      // 文件校验在写事务外进行，返回后复核会话、每篇基线和目录，避免长时间占用写锁。
      if (requireAuthor(request, reply)) return reply;
      const result = db.transaction(() => {
        const plan = blogRestorePlan(db, request.params.jobId, mode);
        if (!plan || plan.confirmation !== ref.confirmation) return 'stale';
        const restored = [];
        for (const item of plan.items) {
          if (item.action !== 'restore') continue;
          const copy = restoreOne(item.revisionId, mode === 'blog', item.cover);
          if (copy.status !== 'restored') throw new Error('历史记录已变化，恢复事务已回滚。');
          restored.push({ publicationId: copy.publicationId, revisionId: copy.revisionId });
        }
        const pause = mode === 'blog' ? restoreNavigation(db, plan) : undefined;
        if (restored.length) pruneHistory(db, retention);
        return { restored, items: plan.items, pause };
      }).immediate();
      if (result === 'stale') return fail(request, reply, 409, 'BASE_CONFLICT', '文章或目录已变化，请重新核对。');
      return { code: 0, message: '', data: result, requestId: request.id };
    });

  app.get<{ Params: { revisionId: string }; Querystring: { doc?: string } }>('/admin/history/:revisionId/preview', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
      .header('x-robots-tag', 'noindex').header('x-content-type-options', 'nosniff');
    if (!authorAuth.getAuthor(request)) return fail(request, reply, 401, 'AUTH_REQUIRED', '请使用 GitHub 登录后预览。');
    const target = getRevision.get(request.params.revisionId) as RevisionRow | undefined;
    if (!target) return fail(request, reply, 404, 'NOT_FOUND', '找不到该历史版本。');
    if (target.kind === 'share' && db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(target.publicationId) !== null) {
      const burnedNonce = randomBytes(16).toString('base64');
      return reply.code(410).type('text/html; charset=utf-8')
        .header('content-security-policy', contentSecurityPolicy(burnedNonce)).send(renderArticlePage({
          ...page, nonce: burnedNonce, title: '这份分享已焚毁', html: null, showSiteName: true, trackVisits: false,
          unavailableText: '此分享的历史内容已按阅读后即焚设置清理。整站备份中可能仍保留备份副本。',
        }));
    }
    const nonce = randomBytes(16).toString('base64');
    const doc = request.query.doc;
    if (doc !== undefined && typeof doc !== 'string') return fail(request, reply, 404, 'NOT_FOUND', '篇目无效。');
    const selected = doc === undefined || doc === target.documentId ? target :
      db.prepare('SELECT title, html FROM share_revision_documents WHERE revision_id = ? AND document_id = ?')
        .get(target.id, doc) as { title: string; html: string } | undefined;
    if (!selected) return fail(request, reply, 404, 'NOT_FOUND', '此版本不包含这篇文档。');
    const body = prepareArticleHtml(withPreviewAssets(selected.html, target.id));
    return reply.header('content-security-policy', contentSecurityPolicy(nonce)).type('text/html; charset=utf-8')
      .send(renderArticlePage({
        ...page, nonce, title: selected.title, html: body.html, headings: body.headings,
        features: body.features, showSiteName: true, trackVisits: false,
        blog: { section: 'article', note: `历史版本预览 · 第 ${target.seq} 次发布` },
      }));
  });
}

/**
 * 历史版本的附件不属于当前在线版本，匿名资源路由不会放行。
 * 预览页把附件地址标记上版本号，由作者会话单独授权。
 */
function withPreviewAssets(html: string, revisionId: string): string {
  return html.replace(/\/assets\/[0-9a-f]{64}\/[^"'\s<>)]+/g, (match) =>
    `${match}${match.includes('?') ? '&' : '?'}preview=${revisionId}`);
}
