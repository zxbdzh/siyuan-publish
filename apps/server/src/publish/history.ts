import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db.js';
import { historyPause, setHistoryPause } from './document-protection.js';
import { copyShareDynamicScopes, saveDynamicScope } from './dynamic-scope.js';
import { markMemberChanges } from './share-members.js';
import { removeInteractions, saveInteractions } from '../interactions.js';
import { prepareArticleHtml } from '../render/article-body.js';
import { renderArticlePage } from '../render/article-page.js';
import { contentSecurityPolicy } from '../render/page-security.js';
import { removeSearchIndex, saveSearchIndex } from '../search/index.js';
import type { registerAuthorAuthRoutes } from '../http/author-auth.js';
import type { PageContext } from '../http/shares.js';

/** 历史列表默认展示最近 20 次成功发布；可调保留数与物理清理在 M4-7 处理。 */
const HISTORY_LIMIT = 20;

type RevisionRow = {
  id: string; publicationId: string; kind: 'share' | 'post'; seq: number; title: string; html: string;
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
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>, page: PageContext) {
  const getPublication = db.prepare(`SELECT id, kind, current_revision_id AS currentRevisionId
    FROM publications WHERE id = ?`);
  const listRevisions = db.prepare(`SELECT r.id, r.seq, r.title, r.created_at AS createdAt, r.state,
      (p.current_revision_id = r.id) AS isCurrent
    FROM revisions r JOIN publications p ON p.id = r.publication_id
    WHERE r.publication_id = ? ORDER BY r.seq DESC LIMIT ?`);
  const getRevision = db.prepare(`SELECT r.id, r.publication_id AS publicationId, p.kind, r.seq, r.title, r.html,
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
  const pausePost = db.prepare('UPDATE posts SET auto_update_paused = 1, updated_at = ? WHERE publication_id = ?');
  const postStatus = db.prepare('SELECT status FROM posts WHERE publication_id = ?').pluck();
  const tagsOf = db.prepare(`SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = ?`);
  const getJob = db.prepare("SELECT result_json AS resultJson FROM publish_jobs WHERE id = ? AND state = 'done'");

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
  function restoreOne(revisionId: string) {
    const target = getRevision.get(revisionId) as RevisionRow | undefined;
    if (!target) return { status: 'missing' as const };
    // 焚毁是永久停用该分享，检查必须先于“当前版本”短路。
    if (target.kind === 'share' && db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?').pluck().get(target.publicationId) !== null) {
      return { status: 'burned' as const, publicationId: target.publicationId };
    }
    if (target.currentRevisionId === revisionId) return { status: 'current' as const, publicationId: target.publicationId };
    const now = Date.now();
    const newId = randomUUID();
    insertRevision.run(newId, target.publicationId, target.maxSeq + 1, target.title, target.html, target.digest,
      target.summary, target.sourceUpdatedAt, now, target.plainText, target.hasBody, target.autoSummary, target.directoryCount, target.titleImage, target.tagJson);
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
      pausePost.run(now, target.publicationId);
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

  app.get<{ Params: { publicationId: string } }>('/api/history/:publicationId', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const publication = getPublication.get(request.params.publicationId) as
      { id: string; kind: string; currentRevisionId: string | null } | undefined;
    if (!publication) return fail(request, reply, 404, 'NOT_FOUND', '找不到该发布对象。');
    const pause = historyPause(db, publication.id);
    const burned = publication.kind === 'share' && db.prepare('SELECT burned_at FROM shares WHERE publication_id = ?')
      .pluck().get(publication.id) !== null;
    const revisions = (listRevisions.all(publication.id, HISTORY_LIMIT) as Array<{
      id: string; seq: number; title: string; createdAt: number; state: string; isCurrent: number }>)
      .map((row) => ({ ...row, isCurrent: row.isCurrent === 1, restorable: !burned && row.isCurrent !== 1 }));
    return { code: 0, message: '', data: { ...publication, retention: HISTORY_LIMIT, revisions, pause, burned }, requestId: request.id };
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
  app.post<{ Params: { revisionId: string } }>('/api/history/:revisionId/restore', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const result = db.transaction(() => restoreOne(request.params.revisionId))();
    if (result.status === 'missing') return fail(request, reply, 404, 'NOT_FOUND', '找不到该历史版本。');
    if (result.status === 'current') {
      return fail(request, reply, 409, 'ALREADY_CURRENT', '这个版本已经是当前版本。');
    }
    if (result.status === 'burned') return fail(request, reply, 409, 'SHARE_BURNED', '焚毁后的分享不能恢复。');
    return { code: 0, message: '', data: { publicationId: result.publicationId, revisionId: result.revisionId },
      requestId: request.id };
  });

  /** 整篇恢复：按发布任务逐篇复制该批次产生的版本；目录与导航保持当前配置。 */
  app.post<{ Params: { jobId: string } }>('/api/history/batches/:jobId/restore', async (request, reply) => {
    if (requireAuthor(request, reply)) return reply;
    const job = getJob.get(request.params.jobId) as { resultJson: string | null } | undefined;
    const posts = job?.resultJson
      ? (JSON.parse(job.resultJson) as { posts?: Array<{ documentId?: string; revisionId?: string | null }> }).posts ?? []
      : [];
    const targets = posts.flatMap((post) => (typeof post.revisionId === 'string' ? [post.revisionId] : []));
    // 修复前创建的批次没有逐篇版本号，无法确定该批次的具体内容。
    if (!targets.length) return fail(request, reply, 409, 'HISTORY_UNAVAILABLE', '这个发布批次没有可恢复的版本记录。');
    const results = db.transaction(() => targets.map(restoreOne))();
    const restored = results.flatMap((result) => (result.status === 'restored'
      ? [{ publicationId: result.publicationId, revisionId: result.revisionId }] : []));
    return { code: 0, message: '', data: { restored }, requestId: request.id };
  });

  app.get<{ Params: { revisionId: string } }>('/admin/history/:revisionId/preview', async (request, reply) => {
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
    const body = prepareArticleHtml(withPreviewAssets(target.html, target.id));
    return reply.header('content-security-policy', contentSecurityPolicy(nonce)).type('text/html; charset=utf-8')
      .send(renderArticlePage({
        ...page, nonce, title: target.title, html: body.html, headings: body.headings,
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
  return html.replace(/(\/assets\/[0-9a-f]{64}\/[^"'\s<>)]+)/g, (match) => `${match}?preview=${revisionId}`);
}
