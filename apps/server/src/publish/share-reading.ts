import { load } from 'cheerio';
import type { AppDatabase } from '../db.js';
import { snippetOf } from '../search/query.js';
import { shareText } from './share-members.js';

export const pageSize = 20;
type Entry = { documentId: string; position: number; title: string; treePath: string;
  changedAt: number | null; seq: number | null; added: number | null };
export type ReadingItem = Pick<Entry, 'documentId' | 'position' | 'title'> & {
  depth: number; change?: 'added' | 'revised'; snippet?: string; anchor?: string;
};
type Filter = { offset: number; query?: string | undefined; titlesOnly?: boolean | undefined; since?: number | undefined };

// 只从本次命中的可读文档找节标题。找不到可靠锚点时给整篇链接。
function headingFor(html: string, needle: string) {
  const $ = load(html, {}, false);
  let anchor: string | undefined;
  for (const node of $('*').toArray()) {
    const tag = $(node);
    if (tag.is('h1,h2,h3,h4,[data-type="NodeHeading"]')) {
      const block = tag.attr('data-node-id');
      const id = tag.attr('id') || (block && 'article-' + block);
      anchor = id && /^article-[\p{L}\p{N}_-]{1,128}$/u.test(id) ? id : undefined;
    }
    if (tag.contents().toArray().some(child => child.type === 'text' && child.data.toLowerCase().includes(needle))) return anchor;
  }
  return undefined;
}

export function shareReading(db: AppDatabase) {
  const fields = `document_id AS documentId, position, title, tree_path AS treePath,
    changed_at AS changedAt, content_seq AS seq, added_seq AS added`;
  const table = 'FROM share_revision_documents WHERE revision_id = ?';
  const byId = db.prepare(`SELECT ${fields} ${table} AND document_id = ?`);
  const nearby = db.prepare(`SELECT ${fields} ${table} AND position IN (?, ?) ORDER BY position`);
  const count = db.prepare(`SELECT count(*) ${table}`).pluck();
  const body = db.prepare(`SELECT html ${table} AND document_id = ?`).pluck();
  const slice = db.prepare(`SELECT ${fields} ${table} AND position >= ? ORDER BY position LIMIT ?`);
  const changes = db.prepare(`SELECT ${fields} ${table} AND content_seq > ? ORDER BY added_seq > ? DESC, position LIMIT ? OFFSET ?`);
  const titles = db.prepare(`SELECT ${fields} ${table} AND instr(lower(title), ?) > 0 ORDER BY position LIMIT ? OFFSET ?`);
  const matches = db.prepare(`SELECT ${fields}, search_text AS text, CASE WHEN search_text IS NULL THEN html END AS legacy
    ${table} AND (search_text IS NULL OR instr(lower(title), ?) > 0 OR instr(lower(search_text), ?) > 0) ORDER BY position`);
  function get(revision: string, id: string) { return byId.get(revision, id) as Entry | undefined; }
  function ancestors(revision: string, path: string) {
    return path.split('/').slice(1,-1).flatMap(id => {
      const item = get(revision, id);
      return item && path.startsWith(item.treePath + '/') ? [item] : [];
    });
  }
  function list(revision: string, filter: Filter) {
    const { offset, since } = filter;
    const needle = (filter.query ?? '').trim().replace(/[A-Z]/g, c => c.toLowerCase());
    const rows: ReadingItem[] = [];
    function push(row: Entry, text?: string) {
      const { documentId, position, title } = row;
      const item: ReadingItem = { documentId, position, title, depth: Math.min(4, ancestors(revision, row.treePath).length) };
      if (since && row.seq && row.seq > since) item.change = row.added && row.added > since ? 'added' : 'revised';
      if (text) {
        item.snippet = snippetOf(text, needle);
        if (text.toLowerCase().includes(needle)) {
          const anchor = headingFor(body.get(revision, documentId) as string, needle);
          if (anchor) item.anchor = anchor;
        }
      }
      rows.push(item);
    }
    if (needle && !filter.titlesOnly) {
      // 旧库没有派生文本时逐篇解析，不重发、不把整本 HTML 放进结果。
      let skipped = 0;
      for (const row of matches.iterate(revision, needle, needle) as Iterable<Entry & { text: string | null; legacy: string }>) {
        const text = row.text ?? shareText(row.legacy);
        if (!row.title.toLowerCase().includes(needle) && !text.toLowerCase().includes(needle)) continue;
        if (skipped++ < offset) continue;
        push(row, text);
        if (rows.length > pageSize) break;
      }
    } else {
      const items = needle ? titles.all(revision, needle, pageSize + 1, offset)
        : since ? changes.all(revision, since, since, pageSize + 1, offset) : slice.all(revision, offset, pageSize + 1);
      for (const item of items as Entry[]) push(item);
    }
    return { items: rows.slice(0, pageSize), more: rows.length > pageSize };
  }
  function context(revision: string, id: string, page: number) {
    const current = get(revision, id);
    if (!current) return;
    const total = count.get(revision) as number;
    const offset = page > 0 && (page - 1) * pageSize < total ? (page - 1) * pageSize : Math.floor(current.position / pageSize) * pageSize;
    const neighbors = nearby.all(revision, current.position - 1, current.position + 1) as Entry[];
    return { current, total, offset, ancestors: ancestors(revision, current.treePath), neighbors, ...list(revision, { offset }) };
  }
  return { get, list, context };
}
export type ReadingContext = ReturnType<ReturnType<typeof shareReading>['context']>;
