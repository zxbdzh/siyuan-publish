import { createHash } from 'node:crypto';
import type { AvSnapshot, DynamicScope, PublishPreview, PublishTarget } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';

type DigestSource = {
  title: string;
  digest: string;
  summary?: string | undefined;
  tags: readonly string[];
  assets: ReadonlyArray<{ path: string; hash: string }>;
  dynamicScope?: DynamicScope | undefined;
  av?: readonly AvSnapshot[] | undefined;
};

/**
 * 与发布提交共用同一摘要算法：预览若自行计算，“修改”清单会与真正提交的结果不一致。
 * tags 需要先 trim、去重、排序，附件只看路径与内容哈希。
 */
export function postRevisionDigest(doc: DigestSource): string {
  const assetDigests = doc.assets.map(({ path, hash }) => JSON.stringify([path, hash])).sort();
  const tags = [...new Set(doc.tags.map((tag) => tag.trim()).filter(Boolean))].sort();
  return createHash('sha256')
    .update(JSON.stringify({ title: doc.title, digest: doc.digest, summary: doc.summary, assetDigests,
      ...(tags.length ? { tags } : {}), ...(doc.av?.length ? { av: doc.av } : {}),
      // 相同展示值也可能来自不同数据源，身份变化不能被正文摘要掩盖。
      ...(doc.dynamicScope?.length ? { dynamicScope: doc.dynamicScope.map((region) => ({ ...region,
        rowIds: [...region.rowIds].sort(), fieldIds: [...region.fieldIds].sort(), sourceIds: [...region.sourceIds].sort(),
      })).sort((a, b) => a.blockId.localeCompare(b.blockId)) } : {}) })).digest('hex');
}

export type PostDiffItem = { documentId: string; title: string; alias: string; currentTitle?: string;
  change?: 'title' | 'content' | 'address' | 'multiple' };
export type PostDiff = { firstPublish: boolean; added: PostDiffItem[]; modified: PostDiffItem[]; withdrawn: PostDiffItem[] };
type CurrentPost = { documentId: string; alias: string; hpath: string; treePath: string | null;
  title: string; revisionDigest: string; siblingOrder: number | null; titleImage: string | null };

/** 批次撤下与接管预览共用同一判定，避免两边对“是否在根范围内”给出不同答案。 */
export function isPostInScope(row: Pick<CurrentPost, 'documentId' | 'hpath' | 'treePath'>,
  target: Pick<PublishTarget, 'treePath' | 'rootPath' | 'documentId' | 'scope'>): boolean {
  // 发布单篇时，路径只用于保留导航位置，不能把后代算作待撤下。
  if (target.scope === 'doc') return row.documentId === target.documentId;
  // 新版按内部路径判断，兼容未补齐内部路径的旧文章。
  const root = target.treePath && row.treePath ? target.treePath : target.rootPath;
  const path = target.treePath && row.treePath ? row.treePath : row.hpath;
  return row.documentId === target.documentId || root === '/' || path === root || path.startsWith(`${root}/`);
}

/**
 * 对比“设备将要发布的清单”和“网站当前文章”（D24）。
 * 范围判定与批次提交的撤下逻辑保持一致，否则预览会承诺撤下实际不会动的文章。
 * restoreWithdrawn 与提交侧的 no-withdraw 相反：两者必须同源，预览才不会多报或少报恢复。
 */
export function computePostDiff(db: AppDatabase, target: PublishTarget,
  documents: PublishPreview['documents'], restoreWithdrawn = true, compareMetadata = false): PostDiff {
  const rows = db.prepare(`SELECT d.id AS documentId, po.alias, COALESCE(po.hpath, d.hpath) AS hpath,
      po.tree_path AS treePath, po.sibling_order AS siblingOrder, r.title, r.digest AS revisionDigest,
      r.title_image AS titleImage
    FROM posts po JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
    JOIN documents d ON d.id = p.document_id
    JOIN revisions r ON r.id = p.current_revision_id
    WHERE po.status = 'active' AND COALESCE(po.notebook_id, d.notebook_id) = ?
    ORDER BY hpath`).all(target.notebookId) as CurrentPost[];

  const current = new Map(rows.filter((row) => isPostInScope(row, target)).map((row) => [row.documentId, row]));
  // 已下线的文章不会被「仅更新」和自动更新静默恢复；完整发布确认后会重新上线。
  const withdrawnRows = db.prepare(`SELECT d.id AS documentId, COALESCE(po.hpath, d.hpath) AS hpath,
      po.tree_path AS treePath
    FROM posts po JOIN publications p ON p.id = po.publication_id AND p.kind = 'post'
    JOIN documents d ON d.id = p.document_id
    WHERE po.status = 'withdrawn' AND COALESCE(po.notebook_id, d.notebook_id) = ?`).all(target.notebookId) as
    Array<Pick<CurrentPost, 'documentId' | 'hpath' | 'treePath'>>;
  const withdrawnIds = new Set(withdrawnRows.filter((row) => isPostInScope(row, target)).map((row) => row.documentId));
  const proposedDocuments = restoreWithdrawn ? documents : documents.filter((doc) => !withdrawnIds.has(doc.documentId));
  const proposed = new Set(proposedDocuments.map((doc) => doc.documentId));
  const added: PostDiffItem[] = [];
  const modified: PostDiffItem[] = [];
  for (const doc of proposedDocuments) {
    const row = current.get(doc.documentId);
    // 未指定地址时提交会沿用原地址；首次发布退回文档 ID。
    const alias = doc.alias ?? row?.alias ?? doc.documentId;
    if (!row) {
      added.push({ documentId: doc.documentId, title: doc.title, alias });
    } else {
      // 后台只提交有变化的文章，也要识别不产生正文新版本的封面和目录变化。
      const metadataChanged = compareMetadata && (row.hpath !== doc.hpath || row.treePath !== doc.treePath ||
        row.siblingOrder !== doc.siblingOrder || row.titleImage !== (doc.titleImage ?? null));
      const titleChanged = row.title !== doc.title;
      const contentChanged = row.revisionDigest !== postRevisionDigest({ ...doc, title: row.title });
      const addressChanged = row.alias !== alias;
      if (!titleChanged && !contentChanged && !addressChanged && !metadataChanged) continue;
      const change = Number(titleChanged) + Number(contentChanged || metadataChanged) + Number(addressChanged) > 1 ? 'multiple'
        : titleChanged ? 'title' : addressChanged ? 'address' : 'content';
      modified.push({ documentId: doc.documentId, title: doc.title, alias, currentTitle: row.title, change });
    }
  }
  const withdrawn = [...current.values()].filter((row) => !proposed.has(row.documentId))
    .map((row) => ({ documentId: row.documentId, title: row.title, alias: row.alias }));
  // 发布历史按批次目标判定；重叠根、后来撤下的文章都不改变该范围的首发状态。
  // 旧任务没有范围记录，升级后对该范围保守地再确认一次。
  const published = target.scope === 'doc' ? rows.some((row) => row.documentId === target.documentId) :
    target.treePath !== undefined && db.prepare(`SELECT 1 FROM publish_jobs
    WHERE state = 'done' AND result_json IS NOT NULL
      AND json_extract(result_json, '$.blogSource.notebookId') = ?
      AND json_extract(result_json, '$.blogSource.path') = ? LIMIT 1`).get(target.notebookId, target.treePath);
  return { firstPublish: !published, added, modified, withdrawn };
}
