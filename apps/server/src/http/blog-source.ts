import { documentIdSchema } from '@siyuan-publish/shared';
import { normalizeBlogPath } from '../publish/blog-coverage.js';

export type BlogRootSource = { notebookId: string; path: string; navName?: string };

/**
 * 解析思源右键入口带来的来源参数。
 * 任一字段不合格就整体忽略，避免登录跳转或确认页只带出半个来源。
 */
export function readBlogRootSource(query: Record<string, unknown>): BlogRootSource | undefined {
  const { notebook, path, name } = query;
  if (typeof notebook !== 'string' || !documentIdSchema.safeParse(notebook).success) return undefined;
  if (typeof path !== 'string') return undefined;
  const normalized = normalizeBlogPath(path);
  if (normalized === undefined) return undefined;
  if (name !== undefined && (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100)) return undefined;
  return { notebookId: notebook, path: normalized, ...(name === undefined ? {} : { navName: name.trim() }) };
}

/** 用规范化后的字段重建查询串，不转发请求里的原始参数。 */
export function blogRootSourceQuery(source: BlogRootSource): string {
  const params = new URLSearchParams({ notebook: source.notebookId, path: source.path });
  if (source.navName) params.set('name', source.navName);
  return params.toString();
}
