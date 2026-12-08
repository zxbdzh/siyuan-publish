import { load } from 'cheerio';
import { renderAvSnapshot, type AvSnapshot } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';

/** 服务端用清单内校验过的静态值替换表格，不能让正文与作者核对的快照各说各话。 */
export function renderDynamicSnapshots(html: string, snapshots: readonly AvSnapshot[], notebookId: string) {
  if (!snapshots.length) return html;
  const $ = load(html, {}, false);
  for (const snapshot of snapshots) {
    const nodes = $('[data-node-id]').filter((_, node) => $(node).attr('data-node-id') === snapshot.blockId);
    if (nodes.length !== 1) throw new Error('动态快照没有对应的唯一正文块。');
    nodes.replaceWith(renderAvSnapshot(snapshot, notebookId));
  }
  return $.html();
}

export function saveAvSnapshots(db: AppDatabase, revisionId: string, snapshots: readonly AvSnapshot[], documentId: string) {
  const save = db.prepare(`INSERT INTO av_snapshots (revision_id, av_id, view_type, columns_json, rows_json) VALUES (?, ?, ?, ?, ?)`);
  for (const snapshot of snapshots) {
    // 同一数据库可在多篇、多处以不同视图出现，快照身份使用承载文档与块，不能只用 avID。
    save.run(revisionId, `${documentId}/${snapshot.blockId}`, snapshot.viewType,
      JSON.stringify(snapshot.columns), JSON.stringify(snapshot.rows));
  }
}
