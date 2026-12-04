import type { AppDatabase } from '../db.js';

export type SearchIndexInput = { publicationId: string; title: string; text: string; tags: readonly string[] };

/** 发布事务内整体替换索引：正文、标题或标签变化都不会留下旧行。 */
export function saveSearchIndex(db: AppDatabase, { publicationId, title, text, tags }: SearchIndexInput) {
  db.prepare('DELETE FROM post_fts WHERE publication_id = ?').run(publicationId);
  db.prepare('INSERT INTO post_fts (publication_id, title, body, tags) VALUES (?, ?, ?, ?)')
    .run(publicationId, title, text, tags.join(' '));
}

export function removeSearchIndex(db: AppDatabase, publicationId: string) {
  db.prepare('DELETE FROM post_fts WHERE publication_id = ?').run(publicationId);
}
