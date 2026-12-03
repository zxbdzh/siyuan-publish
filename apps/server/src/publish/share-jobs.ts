import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { publishManifestSchema } from '@siyuan-publish/shared';
import { createAssetStore } from '../asset-store.js';
import type { AppDatabase } from '../db.js';
import { rewriteDocumentLinks } from './html-link-rewriter.js';

type QueuedJob = { id: string; deviceId: string; digest: string; payloadPath: string };
type CurrentShare = { publicationId: string; revisionId: string; digest: string; seq: number };
type CurrentPost = { publicationId: string; alias: string; status: 'active' | 'withdrawn' | 'draft';
  revisionId: string | null; digest: string | null; seq: number | null };

export function registerShareJobs(app: FastifyInstance, db: AppDatabase, dataDir: string) {
  const store = createAssetStore(db, dataDir);
  const next = db.prepare(`SELECT id, device_id AS deviceId, digest, payload_path AS payloadPath
    FROM publish_jobs WHERE state = 'queued' ORDER BY created_at, rowid LIMIT 1`);
  const claim = db.prepare(`UPDATE publish_jobs SET state = 'running', attempts = attempts + 1, updated_at = ?
    WHERE id = ? AND state = 'queued'`);
  const enabledDevice = db.prepare('SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL');
  const currentShare = db.prepare(`SELECT p.id AS publicationId, r.id AS revisionId, r.digest, r.seq
    FROM revisions base JOIN publications p ON p.id = base.publication_id
    JOIN shares s ON s.publication_id = p.id
    JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id
    WHERE base.id = ? AND p.kind = 'share' AND p.document_id = ? AND s.visibility = 'link'
      AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?) AND r.state = 'active'`);
  const saveDocument = db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, source_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET notebook_id = excluded.notebook_id,
      title = excluded.title, hpath = excluded.hpath, source_updated_at = excluded.source_updated_at, updated_at = excluded.updated_at`);
  const createPublication = db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES (?, 'share', ?, ?, ?)");
  const createShare = db.prepare("INSERT INTO shares (publication_id, short_id, visibility, created_at) VALUES (?, ?, 'link', ?)");
  const createRevision = db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary,
      source_updated_at, created_at, created_by_device_id, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`);
  const supersede = db.prepare("UPDATE revisions SET state = 'superseded' WHERE id = ?");
  const switchRevision = db.prepare('UPDATE publications SET current_revision_id = ?, updated_at = ? WHERE id = ?');
  const done = db.prepare("UPDATE publish_jobs SET state = 'done', publication_id = ?, revision_id = ?, result_json = ?, updated_at = ? WHERE id = ?");
  const failed = db.prepare("UPDATE publish_jobs SET state = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?");
  const clearPayload = db.prepare('UPDATE publish_jobs SET payload_path = NULL WHERE id = ?');

  // 博客文章：同一文档只保留一篇（D23），地址在 M2-2 先用文档 ID 兜底。
  const currentPost = db.prepare(`SELECT p.id AS publicationId, po.alias, po.status,
      r.id AS revisionId, r.digest, r.seq
    FROM publications p JOIN posts po ON po.publication_id = p.id
    LEFT JOIN revisions r ON r.id = p.current_revision_id
    WHERE p.kind = 'post' AND p.document_id = ?`);
  const createPostPublication = db.prepare("INSERT INTO publications (id, kind, document_id, created_at, updated_at) VALUES (?, 'post', ?, ?, ?)");
  const createPost = db.prepare("INSERT INTO posts (publication_id, alias, status, first_published_at, updated_at) VALUES (?, ?, 'active', ?, ?)");
  const activatePost = db.prepare("UPDATE posts SET status = 'active', withdrawn_at = NULL, updated_at = ? WHERE publication_id = ?");
  const withdrawPost = db.prepare("UPDATE posts SET status = 'withdrawn', withdrawn_at = ?, updated_at = ? WHERE publication_id = ?");
  const withdrawRevision = db.prepare("UPDATE revisions SET state = 'withdrawn' WHERE id = ?");
  const restoreRevision = db.prepare("UPDATE revisions SET state = 'active' WHERE id = ?");
  // 按笔记本取当前文章，路径前缀在内存里比较，避免 hpath 中的 % 被 LIKE 当成通配符。
  const activePosts = db.prepare(`SELECT po.publication_id AS publicationId, po.alias, p.current_revision_id AS revisionId,
      d.id AS documentId, d.hpath
    FROM posts po JOIN publications p ON p.id = po.publication_id JOIN documents d ON d.id = p.document_id
    WHERE p.kind = 'post' AND d.notebook_id = ? AND po.status = 'active'`);

  const commit = db.transaction((job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>, html: string) => {
    const now = Date.now();
    // 上传受理与提交之间可能撤销设备；最后一次检查必须和版本切换处于同一事务。
    if (!enabledDevice.get(job.deviceId)) {
      failed.run('DEVICE_REVOKED', '此设备的授权已撤销。', now, job.id);
      return;
    }
    const doc = manifest.documents[0]!;
    const { title, digest, summary, assets } = doc;
    // 固定分享只能通过明确指定的版本来替换；新建不会修改已有分享。M4 再处理基线冲突。
    const base = manifest.baseRevisionId;
    const current = base === null ? undefined : currentShare.get(base, doc.documentId, now) as CurrentShare | undefined;
    if (base !== null && !current) {
      failed.run('NOT_FOUND', '找不到可更新的分享，请重新选择。', now, job.id);
      return;
    }
    const assetDigests = assets.map(({ path, hash }) => JSON.stringify([path, hash])).sort();
    const revisionDigest = createHash('sha256').update(JSON.stringify({ title, digest, summary, assetDigests })).digest('hex');
    if (current?.digest === revisionDigest) {
      done.run(current.publicationId, current.revisionId, null, now, job.id);
      return;
    }

    saveDocument.run(doc.documentId, manifest.target.notebookId, title, doc.hpath, doc.sourceUpdatedAt, now, now);
    const publicationId = current?.publicationId ?? randomUUID();
    if (!current) {
      createPublication.run(publicationId, doc.documentId, now, now);
      createShare.run(publicationId, randomBytes(16).toString('base64url'), now);
    }
    const revisionId = randomUUID();
    createRevision.run(revisionId, publicationId, (current?.seq ?? 0) + 1, title, html, revisionDigest, summary ?? null,
      doc.sourceUpdatedAt, now, job.deviceId);
    store.addReferences(revisionId, assets);
    if (current) supersede.run(current.revisionId);
    switchRevision.run(revisionId, now, publicationId);
    // 轮询看到 done 时，访客已经能读到该事务提交的版本。
    done.run(publicationId, revisionId, null, now, job.id);
  });

  /**
   * 博客批次逐篇提交（D68）：单篇失败只保留该篇旧版，其他篇继续。
   * 事务边界放在单篇文档上，asset 已在此前写入内容库。
   */
  const commitPost = db.transaction((job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>,
    doc: ReturnType<typeof publishManifestSchema.parse>['documents'][number], html: string) => {
    const now = Date.now();
    if (!enabledDevice.get(job.deviceId)) return undefined;
    const current = currentPost.get(doc.documentId) as CurrentPost | undefined;
    const assetDigests = doc.assets.map(({ path, hash }) => JSON.stringify([path, hash])).sort();
    const revisionDigest = createHash('sha256')
      .update(JSON.stringify({ title: doc.title, digest: doc.digest, summary: doc.summary, assetDigests })).digest('hex');
    const publicationId = current?.publicationId ?? randomUUID();
    const alias = current?.alias ?? doc.documentId;

    saveDocument.run(doc.documentId, manifest.target.notebookId, doc.title, doc.hpath, doc.sourceUpdatedAt, now, now);
    if (!current) {
      createPostPublication.run(publicationId, doc.documentId, now, now);
      createPost.run(publicationId, alias, now, now);
    } else if (current.status !== 'active') {
      // 恢复父目录后重新发布：沿用原地址，保留首次发布时间。
      activatePost.run(now, publicationId);
    }
    if (current?.digest !== revisionDigest) {
      const revisionId = randomUUID();
      createRevision.run(revisionId, publicationId, (current?.seq ?? 0) + 1, doc.title, html, revisionDigest,
        doc.summary ?? null, doc.sourceUpdatedAt, now, job.deviceId);
      store.addReferences(revisionId, doc.assets);
      if (current?.revisionId) supersede.run(current.revisionId);
      switchRevision.run(revisionId, now, publicationId);
    } else if (current?.revisionId && current.status !== 'active') {
      // 正文未变但之前被撤下，恢复当前版本即可，不重复建版本。
      restoreRevision.run(current.revisionId);
    }
    return { documentId: doc.documentId, alias };
  });

  /** 批次里没有的、仍在本根覆盖范围内的旧文章按下一次成功发布撤下（D13）。 */
  const withdrawMissing = db.transaction((manifest: ReturnType<typeof publishManifestSchema.parse>, keep: Set<string>) => {
    const now = Date.now();
    // shortcut: 撤下范围按发布时记录的 hpath 前缀判断，根目录改名后会漏撤；M2-4 换稳定地址时校正。
    const rootPath = manifest.target.rootPath;
    const underRoot = (hpath: string) => rootPath === '/' || hpath === rootPath || hpath.startsWith(`${rootPath}/`);
    for (const row of activePosts.all(manifest.target.notebookId) as Array<{ publicationId: string; revisionId: string | null;
      documentId: string; hpath: string }>) {
      if (keep.has(row.documentId) || !underRoot(row.hpath)) continue;
      withdrawPost.run(now, now, row.publicationId);
      if (row.revisionId) withdrawRevision.run(row.revisionId);
    }
  });

  /** 逐篇读取正文与附件；单篇读取失败不影响其他篇。 */
  async function preparePost(job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>,
    folder: string, doc: ReturnType<typeof publishManifestSchema.parse>['documents'][number]) {
    if (!doc.htmlPath) throw new Error('博客批次缺少正文文件。');
    const body = await readFile(join(folder, doc.htmlPath));
    if (createHash('sha256').update(body).digest('hex') !== doc.digest) throw new Error('发布正文摘要不符。');
    for (const asset of doc.assets) await store.put(join(folder, asset.path), asset);
    return rewriteDocumentLinks(body.toString('utf8'), doc.assets);
  }

  async function executePosts(job: QueuedJob, manifest: ReturnType<typeof publishManifestSchema.parse>, folder: string) {
    const posts: Array<{ documentId: string; alias: string }> = [];
    for (const doc of manifest.documents) {
      try {
        const html = await preparePost(job, manifest, folder, doc);
        const result = commitPost.immediate(job, manifest, doc, html);
        // 事务里发现设备已撤销：停止整批，已提交的篇保持生效。
        if (!result) break;
        posts.push(result);
      } catch (error) {
        // 单篇失败只保留该篇旧版；日志仍记录具体原因。
        app.log.error({ err: error, jobId: job.id, documentId: doc.documentId }, '博客单篇发布失败');
      }
    }
    if (!posts.length) {
      const revoked = !enabledDevice.get(job.deviceId);
      if (revoked) failed.run('DEVICE_REVOKED', '此设备的授权已撤销。', Date.now(), job.id);
      else failed.run('EXPORT_FAILED', '这批文档都未能发布，请检查正文和附件后重试。', Date.now(), job.id);
      return;
    }
    // keep 用整批文档：失败的篇仍保有旧版，不能被当作“已移出”撤下。
    withdrawMissing.immediate(manifest, new Set(manifest.documents.map((doc) => doc.documentId)));
    done.run(null, null, JSON.stringify({ posts }), Date.now(), job.id);
  }

  async function execute(job: QueuedJob) {
    const folder = join(dataDir, 'uploads', job.id);
    try {
      if (job.payloadPath !== `uploads/${job.id}`) throw new Error('发布任务缺少已接收的上传。');
      const manifest = publishManifestSchema.parse(JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')));
      const { jobId, ...contents } = manifest;
      // 接收阶段已验证路径及清单格式；摘要把重启后使用的文件绑定到原任务。
      if (jobId !== job.id || createHash('sha256').update(JSON.stringify(contents)).digest('hex') !== job.digest) {
        throw new Error('发布清单与已接收的任务不符。');
      }
      if (manifest.kind === 'post') {
        await executePosts(job, manifest, folder);
      } else {
        const doc = manifest.documents[0]!;
        if (!doc.htmlPath) throw new Error('普通分享缺少正文文件。');
        const body = await readFile(join(folder, doc.htmlPath));
        if (createHash('sha256').update(body).digest('hex') !== doc.digest) throw new Error('发布正文摘要不符。');
        for (const asset of doc.assets) await store.put(join(folder, asset.path), asset);
        commit.immediate(job, manifest, rewriteDocumentLinks(body.toString('utf8'), doc.assets));
      }
    } catch (error) {
      // 文件系统异常可能带绝对路径，客户端只接收稳定错误码和通用说明。
      app.log.error({ err: error, jobId: job.id }, '发布任务失败');
      failed.run('INTERNAL_ERROR', '发布失败，请重新提交。', Date.now(), job.id);
    }
    if (job.payloadPath === `uploads/${job.id}`) {
      try {
        await rm(folder, { force: true, recursive: true, maxRetries: 2 });
        clearPayload.run(job.id);
      } catch (error) {
        app.log.warn({ err: error, jobId: job.id }, '清理发布上传失败');
      }
    }
  }

  let running: Promise<void> | undefined;
  let closing = false;
  function start() {
    if (running || closing) return;
    // 先让出事件循环，受理接口无需等待正文处理或资源入库。
    running = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      while (!closing) {
        const job = next.get() as QueuedJob | undefined;
        if (!job) return;
        if (claim.run(Date.now(), job.id).changes) await execute(job);
      }
    }).catch((error: unknown) => {
      app.log.error({ err: error }, '执行发布队列失败');
    }).finally(() => { running = undefined; });
  }

  app.addHook('onReady', async () => {
    // shortcut: 单实例标记中断任务，失败重试与完整恢复由 M4-6 补齐。
    db.prepare(`UPDATE publish_jobs SET state = 'interrupted', updated_at = ?, error_code = 'INTERNAL_ERROR',
      error_message = '发布被服务重启中断，请重新提交。' WHERE state = 'running'`).run(Date.now());
    start();
  });
  app.addHook('onClose', async () => {
    closing = true;
    await running;
  });
  return start;
}
