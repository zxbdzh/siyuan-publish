import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { SourceDocument } from './siyuan-document.js';

/** 预览只创建受控表格和文本节点，笔记里的脚本、事件与外部资源不会在作者弹窗执行。 */
export function appendDynamicPreview(container: HTMLElement, sources: readonly SourceDocument[], label: string) {
  for (const source of sources) {
    if (!source.dynamicScope?.length) continue;
    const section = document.createElement('section');
    section.className = 'syp-section syp-dynamic-preview';
    const heading = document.createElement('p');
    heading.className = 'syp-document';
    heading.textContent = `${source.title} · ${label}`;
    section.append(heading);
    const queries = new Map(source.dynamicScope.filter((region) => region.kind === 'query').map((region) => [region.blockId, '']));
    if (queries.size) {
      const stack: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(source.html).childNodes];
      while (stack.length) {
        const node = stack.pop()!;
        if (!('tagName' in node)) continue;
        const id = node.attrs.find((attr) => attr.name === 'data-node-id')?.value;
        if (id && queries.has(id)) queries.set(id, visibleText(node));
        else stack.push(...node.childNodes);
      }
    }
    for (const region of source.dynamicScope) {
      const viewport = document.createElement('div');
      viewport.className = 'syp-dynamic-content';
      const snapshot = source.av?.find((item) => item.blockId === region.blockId);
      if (snapshot) {
        const table = document.createElement('table');
        const head = document.createElement('thead');
        const header = document.createElement('tr');
        for (const column of snapshot.columns) {
          const cell = document.createElement('th');
          cell.textContent = column.name;
          header.append(cell);
        }
        head.append(header);
        const body = document.createElement('tbody');
        for (const row of snapshot.rows) {
          const line = document.createElement('tr');
          for (const value of row.cells) {
            const cell = document.createElement('td');
            cell.textContent = value.text + (value.href ? ` (${value.href})` : '');
            line.append(cell);
          }
          body.append(line);
        }
        table.append(head, body);
        viewport.append(table);
      } else {
        viewport.textContent = queries.get(region.blockId) ?? '';
      }
      section.append(viewport);
    }
    container.append(section);
  }
}

function visibleText(node: DefaultTreeAdapterTypes.ChildNode): string {
  if ('value' in node) return node.value;
  if (!('tagName' in node) || /^(?:script|style|template|iframe|object|noscript)$/.test(node.tagName)) return '';
  const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
  if (attrs.class?.split(/\s+/).some((name) => /^(?:protyle-attr|protyle-icons|protyle-action)/.test(name))) return '';
  if (node.tagName === 'img') return `[${attrs.alt ?? ''}] ${attrs.src ?? ''}\n`;
  const text = node.childNodes.map(visibleText).join('');
  return text + (/^(?:p|div|br|li|tr|blockquote|h[1-6])$/.test(node.tagName) ? '\n' : '');
}
