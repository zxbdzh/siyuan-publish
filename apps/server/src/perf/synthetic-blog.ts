import { createHash, randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db.js';

// 性能基准的合成数据：一个整本笔记本根目录，文章全部可见、可收录。
// 不读取也不写入任何真实笔记或站点数据。
const NOTEBOOK_ID = '20260101000000-bench01';
const DOCUMENT_STAMP = '20260101000000';
const TOPICS = ['河岸', '年轮', '微光', '旧书', '雨后', '灯塔', '素描', '风铃'];

export type SyntheticBlog = { notebookId: string; rootId: string; count: number };

export function seedSyntheticBlog(options: { db: AppDatabase; count: number; now?: number; bodyBytes?: number }): SyntheticBlog {
  const { db, count } = options;
  const now = options.now ?? Date.now();
  // 默认每篇约 2 KB 正文；需要压 50 KB 量级时用 --body-kb 放大。
  const bodyBytes = options.bodyBytes ?? 2_048;
  const rootId = randomUUID();

  const insertRoot = db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES (?, ?, '/', ?, 0, 1, ?, ?)`);
  const insertDocument = db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, source_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertPublication = db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`);
  const insertPost = db.prepare(`INSERT INTO posts (publication_id, alias, status, discoverable, indexable,
      auto_update_paused, first_published_at, updated_at, notebook_id, hpath, tree_path, sibling_order)
    VALUES (?, ?, 'active', 1, 1, 0, ?, ?, ?, ?, ?, ?)`);
  const insertRevision = db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, summary,
      source_updated_at, created_at, state, plain_text, has_body)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'active', ?, 1)`);
  const insertSearch = db.prepare('INSERT INTO post_fts (publication_id, revision_id, title, body, tags) VALUES (?, ?, ?, ?, ?)');
  const insertTag = db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING');
  const tagId = db.prepare('SELECT id FROM tags WHERE name = ?').pluck();
  const linkTag = db.prepare('INSERT OR IGNORE INTO post_tags (publication_id, tag_id) VALUES (?, ?)');

  // 单事务写入，避免 1 万篇逐条提交把准备时间误当成查询性能。
  db.transaction(() => {
    // 基准站点直接视为已初始化，页面路由才能按公开站点渲染。
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)").run(now);
    insertRoot.run(rootId, NOTEBOOK_ID, '基准全部文章', now, now);
    for (let index = 0; index < count; index += 1) {
      // 文档 ID 必须是 14 位时间戳 + 7 位后缀；后缀用 base36 保证 1 万篇唯一。
      const documentId = `${DOCUMENT_STAMP}-${index.toString(36).padStart(7, '0')}`;
      const alias = `bench-${index}`;
      const topic = TOPICS[index % TOPICS.length]!;
      const title = `基准文章 ${index}：${topic}`;
      const paragraph = `合成正文 ${index}。这是用于容量测试的${topic}段落，不包含真实笔记内容。`
        + `第二段继续描述${topic}与${TOPICS[(index + 3) % TOPICS.length]}，帮助验证搜索和列表渲染。`;
      // 按目标大小重复段落，正文越大越接近真实笔记的体积分布。
      const text = paragraph.repeat(Math.max(1, Math.ceil(bodyBytes / Buffer.byteLength(paragraph))));
      const html = `<p>${text}</p><h2>${topic}</h2><p>${text}</p>`;
      const tags = [`基准/主题${index % 10}`, `基准/标签${index % 3}`];
      const publicationId = randomUUID();
      const revisionId = randomUUID();
      const publishedAt = now - (count - index) * 60_000;

      insertDocument.run(documentId, NOTEBOOK_ID, title, `/基准/${index}`, publishedAt, publishedAt, publishedAt);
      insertPublication.run(publicationId, documentId, revisionId, publishedAt, publishedAt);
      insertPost.run(publicationId, alias, publishedAt, publishedAt, NOTEBOOK_ID, `/基准/${index}`,
        `/${documentId}`, index);
      insertRevision.run(revisionId, publicationId, title, html,
        createHash('sha256').update(html).digest('hex'), text.slice(0, 120), publishedAt, publishedAt, text);
      insertSearch.run(publicationId, revisionId, title, text, tags.join(' '));
      for (const tag of tags) {
        insertTag.run(tag);
        linkTag.run(publicationId, tagId.get(tag));
      }
    }
  })();

  return { notebookId: NOTEBOOK_ID, rootId, count };
}
