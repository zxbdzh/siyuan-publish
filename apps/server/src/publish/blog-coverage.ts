import { documentIdSchema } from '@siyuan-publish/shared';

type NotebookPath = { notebookId: string; path: string };
export type BlogRootScope = NotebookPath & { enabled: boolean };

export function normalizeBlogPath(value: string): string | undefined {
  const input = value.trim();
  if (input === '' || input === '/') return '/';
  if (!input.startsWith('/')) return undefined;
  // 内部路径由文档 ID 组成，去掉末尾文件扩展名后可与子树目录统一比较。
  const path = input.replace(/(?:\.sy|\/)$/, '');
  return path.slice(1).split('/').every((id) => documentIdSchema.safeParse(id).success) ? path : undefined;
}

function contains(parent: string, candidate: string): boolean {
  return parent === '/' || parent === candidate || candidate.startsWith(`${parent}/`);
}

export function blogRootsOverlap(a: NotebookPath, b: NotebookPath): boolean {
  return a.notebookId === b.notebookId && (contains(a.path, b.path) || contains(b.path, a.path));
}

export function isCoveredByBlogRoots(document: NotebookPath, roots: readonly BlogRootScope[]): boolean {
  return roots.some((root) => root.enabled && root.notebookId === document.notebookId && contains(root.path, document.path));
}
