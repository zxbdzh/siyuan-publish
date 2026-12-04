import { rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppDatabase } from '../db.js';

/** 每个发布对象保留的版本数；当前版本即使超出也始终保留（D33）。 */
export const DEFAULT_HISTORY_RETENTION = 20;
/** 数据目录预留空间；低于此值先清理历史，仍不足则拒绝发布（D66、D91）。 */
export const DEFAULT_MIN_FREE_SPACE = 256 * 1024 * 1024;
/** 失败任务的上传内容保留期，超过后启动时清理（M4-6 留下的目录）。 */
const FAILED_UPLOAD_TTL = 7 * 24 * 60 * 60 * 1000;

export type RetentionOptions = { historyRetention: number; minFreeSpace: number };

/**
 * 删除超出保留数的旧版本。当前版本永远保留，附件只删引用行，
 * 内容寻址文件可能被其他版本共享，不在这里删除。
 */
export function pruneHistory(db: AppDatabase, historyRetention: number) {
  db.transaction(() => {
    const expired = `SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY publication_id ORDER BY seq DESC) AS rank
        FROM revisions
      ) WHERE rank > ? AND id NOT IN (
        SELECT current_revision_id FROM publications WHERE current_revision_id IS NOT NULL
      )`;
    // 先清附件、表格快照和任务结果引用，再删版本本身；被清理的版本不再支持整篇恢复。
    db.prepare(`DELETE FROM revision_assets WHERE revision_id IN (${expired})`).run(historyRetention);
    db.prepare(`DELETE FROM av_snapshots WHERE revision_id IN (${expired})`).run(historyRetention);
    db.prepare(`UPDATE publish_jobs SET revision_id = NULL WHERE revision_id IN (${expired})`).run(historyRetention);
    db.prepare(`DELETE FROM revisions WHERE id IN (${expired})`).run(historyRetention);
  }).immediate();
}

/** 数据目录所在磁盘的可用字节数。 */
export async function freeSpace(dataDir: string) {
  const stats = await statfs(dataDir);
  return stats.bavail * stats.bsize;
}

/** 删除超过保留期的失败/中断任务上传内容，返回清理的任务数。 */
export async function pruneFailedUploads(db: AppDatabase, dataDir: string, now = Date.now()) {
  const rows = db.prepare(`SELECT id FROM publish_jobs
    WHERE state IN ('failed', 'interrupted') AND payload_path IS NOT NULL AND updated_at < ?`)
    .all(now - FAILED_UPLOAD_TTL) as Array<{ id: string }>;
  for (const row of rows) {
    // 删除失败不阻断启动；目录下次还会被再次尝试清理。
    await rm(join(dataDir, 'uploads', row.id), { recursive: true, force: true, maxRetries: 2 });
    db.prepare('UPDATE publish_jobs SET payload_path = NULL WHERE id = ?').run(row.id);
  }
  return rows.length;
}
