import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppDatabase } from '../db.js';
import { removeSearchIndex } from '../search/index.js';

/**
 * 焚毁后的阅读窗口：读者可在同一个浏览器会话里把多篇目录翻完，
 * 窗口结束后才真正清掉正文与附件，避免正在读的页面变成破图。
 */
export const BURN_SESSION_MS = 12 * 60 * 60 * 1000;

/**
 * 清掉一条已焚毁分享的正文、附件引用与搜索记录。
 * 幂等：重复执行只会再次命中已经清空的版本。
 */
export async function cleanupBurnedShare(db: AppDatabase, dataDir: string, publicationId: string) {
  const ids = (db.prepare('SELECT id FROM revisions WHERE publication_id = ?')
    .all(publicationId) as Array<{ id: string }>).map((row) => row.id);
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(',');
  const hashes = (db.prepare(`SELECT DISTINCT asset_hash AS hash FROM revision_assets WHERE revision_id IN (${marks})`)
    .all(...ids) as Array<{ hash: string }>).map((row) => row.hash);
  db.transaction(() => {
    db.prepare(`DELETE FROM share_revision_documents WHERE revision_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM av_snapshots WHERE revision_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM revision_assets WHERE revision_id IN (${marks})`).run(...ids);
    db.prepare(`UPDATE publish_jobs SET revision_id = NULL WHERE revision_id IN (${marks})`).run(...ids);
    // 版本行保留：publications.current_revision_id 有外键。状态改成 withdrawn 让阅读、更新、
    // 历史预览一并失效，正文和摘要清空后站内不再有可读内容。
    db.prepare("UPDATE revisions SET html = '', summary = NULL, state = 'withdrawn' WHERE publication_id = ?")
      .run(publicationId);
    removeSearchIndex(db, publicationId);
  })();
  // 附件按内容寻址存放，可能被其他版本共用；只有彻底没人引用时才删记录和文件。
  for (const hash of hashes) {
    const asset = db.prepare('SELECT storage_key AS storageKey FROM assets WHERE hash = ?').get(hash) as
      { storageKey: string } | undefined;
    if (!asset) continue;
    const removed = db.prepare(`DELETE FROM assets WHERE hash = ? AND NOT EXISTS
      (SELECT 1 FROM revision_assets WHERE asset_hash = ?)`).run(hash, hash);
    if (removed.changes) await rm(join(dataDir, asset.storageKey), { force: true });
  }
}

/** 启动时补清上次中断遗留的焚毁内容；仍在阅读窗口内的分享不动。 */
export function cleanupExpiredBurns(db: AppDatabase, dataDir: string, now = Date.now()) {
  const rows = db.prepare(`SELECT p.id AS publicationId FROM publications p JOIN shares s ON s.publication_id = p.id
    WHERE s.burned_at IS NOT NULL AND s.burned_at <= ?`).all(now - BURN_SESSION_MS) as Array<{ publicationId: string }>;
  for (const row of rows) void cleanupBurnedShare(db, dataDir, row.publicationId);
}
