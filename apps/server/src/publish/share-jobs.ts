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
  const done = db.prepare("UPDATE publish_jobs SET state = 'done', publication_id = ?, revision_id = ?, updated_at = ? WHERE id = ?");
  const failed = db.prepare("UPDATE publish_jobs SET state = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?");
  const clearPayload = db.prepare('UPDATE publish_jobs SET payload_path = NULL WHERE id = ?');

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
      done.run(current.publicationId, current.revisionId, now, job.id);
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
    done.run(publicationId, revisionId, now, job.id);
  });

  async function execute(job: QueuedJob) {
    const folder = join(dataDir, 'uploads', job.id);
    try {
      if (job.payloadPath !== `uploads/${job.id}`) throw new Error('发布任务缺少已接收的上传。');
      const manifest = publishManifestSchema.parse(JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')));
      const { jobId, ...contents } = manifest;
      const doc = manifest.documents[0]!;
      // 接收阶段已验证路径及清单格式；摘要把重启后使用的文件绑定到原任务。
      if (jobId !== job.id || !doc.htmlPath || createHash('sha256').update(JSON.stringify(contents)).digest('hex') !== job.digest) {
        throw new Error('发布清单与已接收的任务不符。');
      }
      const body = await readFile(join(folder, doc.htmlPath));
      if (createHash('sha256').update(body).digest('hex') !== doc.digest) throw new Error('发布正文摘要不符。');
      for (const asset of doc.assets) await store.put(join(folder, asset.path), asset);
      commit.immediate(job, manifest, rewriteDocumentLinks(body.toString('utf8'), doc.assets));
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
