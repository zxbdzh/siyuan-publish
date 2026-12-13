import { pageSize, type ReadingContext } from '../publish/share-reading.js';
import { escapeHtml } from './article-page.js';

/** 翻目录只变目录页码，当前篇保持不变。无脚本也能按页找到全部文档。 */
export function collectionView(path: string, context: ReadingContext, paging: boolean) {
  if (!context || context.total < 2) return;
  const { current, total, ancestors, neighbors, offset, items, more } = context;
  const link = (id: string) => path + '?doc=' + encodeURIComponent(id);
  const page = offset / pageSize + 1;
  const pageLink = (target: number, label: string) =>
    `<a href="${link(current.documentId)}&amp;part=${target}#documents" data-offset="${(target-1)*pageSize}">${label}</a>`;
  const list = items.map(item => `<li><a class="share-depth-${item.depth}" href="${link(item.documentId)}"
    title="${escapeHtml(item.title)}"${item.documentId === current.documentId ? ' aria-current="page"' : ''}>${escapeHtml(item.title)}</a></li>`).join('');
  const pager = total > pageSize ? `<div class="collection-pager">${page > 1 ? pageLink(page-1, '上一页') : ''}
    <span>${page} / ${Math.ceil(total / pageSize)}</span>${more ? pageLink(page+1, '下一页') : ''}</div>` : '';
  const shareDirectory = `<nav class="share-directory" id="documents" data-current-offset="${Math.floor(current.position / pageSize) * pageSize}" aria-label="分享文档">
    <details${paging ? ' open' : ''}><summary>分享文档 <span>${total}</span></summary>
    <div data-lookup hidden><input type="search" aria-label="本条分享内查找" maxlength="100" placeholder="查找标题和正文">
    <label><input type="checkbox">仅标题</label><button type="button" data-clear>清空</button></div>
    <div data-results><ul>${list}</ul>${pager}</div></details></nav>`;
  const trail = ancestors.map(item => `<a href="${link(item.documentId)}">${escapeHtml(item.title)}</a>`).join(' / ');
  const breadcrumb = `<div class="collection-path">${trail ? trail + ' · ' : ''}第 ${current.position+1} / ${total} 篇</div>`;
  const footer = `<nav class="blog-neighbors" aria-label="相邻文档">${neighbors.map(item => {
    const before = item.position < current.position;
    return `<a rel="${before ? 'prev' : 'next'}" href="${link(item.documentId)}"><small>${before ? '上一篇' : '下一篇'}</small>${escapeHtml(item.title)}</a>`;
  }).join('')}</nav>`;
  return { shareDirectory, breadcrumb, footer };
}
