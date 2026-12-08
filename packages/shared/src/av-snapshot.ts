import type { AvSnapshot } from './index.js';

const escape = (value: string) => value.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

/** 快照只有文本和经过白名单限制的链接，不把内核返回值当 HTML 执行。 */
export function renderAvSnapshot(snapshot: AvSnapshot, notebookId?: string): string {
  return `<div class="table" data-node-id="${escape(snapshot.blockId)}"><table><thead><tr>` +
    snapshot.columns.map((column) => `<th>${escape(column.name)}</th>`).join('') + '</tr></thead><tbody>' +
    snapshot.rows.map((row) => '<tr>' + row.cells.map((cell) => {
      const text = escape(cell.text);
      let href = cell.href && /^(?:https?:\/\/|mailto:|assets\/)/i.test(cell.href) ? cell.href : undefined;
      if (href?.startsWith('assets/') && notebookId) {
        const boxes = new URL(href, 'https://snapshot.invalid/').searchParams.getAll('box');
        // 重建表格也要保持附件所属笔记本，不能把跨笔记本同名文件改写为本篇附件。
        if (boxes.some((box) => box !== notebookId)) href = undefined;
      }
      return `<td>${href ? `<a href="${escape(href)}">${text}</a>` : text}</td>`;
    }).join('') + '</tr>').join('') + '</tbody></table></div>';
}
