import type { Topic, TopicArticle } from '../publish/topics.js';
import { escapeHtml } from './article-page.js';
import { blogUrl } from './blog-page.js';

export const topicUrl = (id: string) => '/topics/' + encodeURIComponent(id);
const articleUrl = (topic: Topic, entry: TopicArticle) => blogUrl(entry.alias) + '?topic=' + encodeURIComponent(topic.id);

export function topicShelf(items: Topic[], home = false) {
  if (!items.length) return '';
  return `<section class="blog-section topic-shelf">${home ? '<h2>从这里读起</h2>' : ''}
    <ul>${(home ? items.slice(0, 3) : items).map(topic => `<li>
      <a href="${topicUrl(topic.id)}"><strong>${escapeHtml(topic.title)}</strong> <small>${topic.articles.length} 篇</small></a>
      <a class="topic-start" href="${articleUrl(topic, topic.start)}">从「${escapeHtml(topic.start.title)}」开始 →</a></li>`).join('')}</ul>
    ${home && items.length > 3 ? '<a class="blog-more" href="/topics">查看全部专题 →</a>' : ''}</section>`;
}

export function topicContents(topic: Topic) {
  return `<nav aria-label="专题目录"><ol class="topic-contents">${topic.articles.map(entry =>
    `<li><a href="${articleUrl(topic, entry)}">${escapeHtml(entry.title)}${entry.id === topic.start.id ? '<small>从这里读起</small>' : ''}</a></li>`).join('')}</ol></nav>`;
}

export function topicNavigation(topic: Topic, index: number) {
  const neighbor = (entry: TopicArticle | undefined, rel: 'prev' | 'next') => entry
    ? `<a rel="${rel}" href="${articleUrl(topic,entry)}"><small>${rel === 'prev' ? '上一篇' : '下一篇'}</small>${escapeHtml(entry.title)}</a>` : '';
  return `<nav class="blog-section blog-reading-nav" aria-label="专题导航">
    <a class="back-to-root" href="${topicUrl(topic.id)}">返回专题「${escapeHtml(topic.title)}」</a>
    <div class="blog-neighbors">${neighbor(topic.articles[index-1],'prev')}${neighbor(topic.articles[index+1],'next')}</div></nav>`;
}

export function recommendedReading(entry: Topic | TopicArticle | undefined, origin?: string) {
  if (!entry) return '';
  // 只允许作者选定的公开目标，不携带分享地址、密码、查询词或来源参数。
  const path = 'alias' in entry ? blogUrl(entry.alias) : topicUrl(entry.id);
  const href = origin ? new URL(path,origin).href : path;
  return `<nav class="share-recommend" aria-label="延伸阅读"><a rel="noreferrer" referrerpolicy="no-referrer" href="${escapeHtml(href)}"><small>前往公开博客 · ${'alias' in entry ? '文章' : '专题'}</small>${escapeHtml(entry.title)} →</a></nav>`;
}
