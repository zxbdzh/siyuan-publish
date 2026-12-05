// 草稿标记写在文档自定义属性里，随笔记同步；取消时把值置空，思源会删除该属性。
import { pluginError } from './message-error.js';

const siyuanId = /^\d{14}-[a-z0-9]{7}$/;
const sameOrigin = { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' } as const;
const draftKey = 'custom-blog-draft';

async function kernel(transport: typeof fetch, path: string, body: object,
  key: Parameters<typeof pluginError>[0], message: string): Promise<unknown> {
  const response = await transport(path, {
    ...sameOrigin, method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw pluginError(key, message);
  const result = await response.json() as { code?: unknown; data?: unknown } | null;
  if (result?.code !== 0) throw pluginError(key, message);
  return result.data;
}

export async function readDraft(documentId: string, transport: typeof fetch = fetch): Promise<boolean> {
  if (!siyuanId.test(documentId)) throw pluginError('errorSiyuanDocumentIdInvalid', '思源文档 ID 无效。');
  const attrs = await kernel(transport, '/api/attr/getBlockAttrs', { id: documentId },
    'errorSiyuanDraftReadFailed', '思源未能读取草稿状态。') as
    Record<string, unknown> | null;
  return attrs?.[draftKey] === 'true';
}

export async function setDraft(documentId: string, draft: boolean, transport: typeof fetch = fetch): Promise<void> {
  if (!siyuanId.test(documentId)) throw pluginError('errorSiyuanDocumentIdInvalid', '思源文档 ID 无效。');
  await kernel(transport, '/api/attr/setBlockAttrs',
    { id: documentId, attrs: { [draftKey]: draft ? 'true' : '' } },
    'errorSiyuanDraftSaveFailed', '思源未能保存草稿标记。');
}
