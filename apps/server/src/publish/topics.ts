import type { TopicDraft } from '@siyuan-publish/shared';
import type { AppDatabase } from '../db.js';
import { discoverableBlogPost } from './blog-discovery.js';

export type TopicArticle = { id: string; title: string; alias: string };
export type Topic = { id: string; title: string; order: number; articles: TopicArticle[]; start: TopicArticle };
export type TopicRow = { id: string; version: number; draft: string; published: string | null };
export type Recommendation = { kind: 'post' | 'topic'; id: string } | null;
export type Topics = ReturnType<typeof createTopics>;

export function createTopics(db: AppDatabase) {
  const row = db.prepare('SELECT id, version, draft, published FROM blog_topics WHERE id = ?');
  const published = db.prepare('SELECT id, published FROM blog_topics WHERE published IS NOT NULL');
  // 导航只需知道是否有可读专题，命中第一篇就停止，不为每次开文展开全部专题。
  const available = db.prepare(`SELECT 1 FROM blog_topics t, json_each(t.published, '$.members') m
    WHERE EXISTS (SELECT 1 ${discoverableBlogPost} AND r.has_body = 1 AND po.publication_id = m.value) LIMIT 1`);
  const byIds = db.prepare(`SELECT po.publication_id AS id, po.alias, r.title ${discoverableBlogPost}
    AND r.has_body = 1 AND po.publication_id IN (SELECT value FROM json_each(?))`);
  const link = db.prepare('SELECT post_id AS post, topic_id AS topic FROM share_recommendations WHERE publication_id = ?');
  function find(id: string) { return row.get(id) as TopicRow | undefined; }
  function articles(ids: readonly string[]) {
    if (!ids.length) return [];
    // 用当前可发现集合裁剪，既不沿用过期别名，也不从停用的根目录泄漏标题。
    const available = new Map((byIds.all(JSON.stringify(ids)) as TopicArticle[]).map(a => [a.id, a]));
    return ids.flatMap(id => available.get(id) ?? []);
  }
  function resolve(id: string, draft: TopicDraft): Topic | undefined {
    const visible = articles(draft.members);
    if (!visible.length) return;
    const index = draft.start ? draft.members.indexOf(draft.start) : 0;
    const first = index > 0 ? new Set(draft.members.slice(index)) : null;
    const start = first && visible.find(a => first.has(a.id)) || visible[0]!;
    return { id, title: draft.title, order: draft.order, articles: visible, start };
  }
  function live(id: unknown) {
    if (typeof id !== 'string') return;
    const current = find(id)?.published;
    return current ? resolve(id, JSON.parse(current)) : undefined;
  }
  function list(preview?: Topic) {
    const items: Topic[] = [];
    for (const item of published.all() as TopicRow[]) {
      if (item.id === preview?.id) continue;
      const topic = resolve(item.id, JSON.parse(item.published!));
      if (topic) items.push(topic);
    }
    if (preview) items.push(preview);
    return items.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title,'zh-CN') || a.id.localeCompare(b.id));
  }
  function target(id: string): Recommendation {
    const value = link.get(id) as { post: string | null; topic: string | null } | undefined;
    return value?.post ? { kind: 'post', id: value.post } : value?.topic ? { kind: 'topic', id: value.topic } : null;
  }
  function recommended(value: Recommendation) {
    if (!value) return;
    return value.kind === 'topic' ? live(value.id) : articles([value.id])[0];
  }
  return { find, articles, resolve, live, list, hasLive: () => !!available.get(), target, recommended };
}
