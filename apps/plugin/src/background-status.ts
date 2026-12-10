/** 失败能定位到哪一篇；链接级失败不带 documentId。 */
export type BackgroundShareFailure = { publicationId: string; documentId?: string; code: string };
/** 在跟随范围内、但后台不自动加入的文档；排除分支不会出现在这里。 */
export type BackgroundSharePending = { publicationId: string; documentId: string; code: string; title?: string };

/** 后台自动更新状态：只能按当前站点和设备解释，避免把同步来的其他设备状态当成自己的。 */
export type BackgroundStatus =
  | { kind: 'ready'; failures: Record<string, string>; documents: BackgroundShareFailure[];
    pending: BackgroundSharePending[] }
  | { kind: 'unconfigured' }
  | { kind: 'other-device' }
  | { kind: 'unknown' };

type Identity = { origin: string; deviceId: string } | undefined;

const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const documentIdPattern = /^\d{14}-[a-z0-9]{7}$/;
const maxEntries = 500;

function readCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : undefined;
}

function readFailures(value: unknown): Record<string, string> {
  const failures: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return failures;
  for (const [publicationId, code] of Object.entries(value)) {
    const parsed = readCode(code);
    if (uuidPattern.test(publicationId) && parsed) failures[publicationId.toLowerCase()] = parsed;
  }
  return failures;
}

function readDocuments(value: unknown): BackgroundShareFailure[] {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, BackgroundShareFailure>();
  for (const item of value.slice(0, maxEntries)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { publicationId, documentId, code } = item as Record<string, unknown>;
    const parsed = readCode(code);
    if (typeof publicationId !== 'string' || !uuidPattern.test(publicationId) || !parsed ||
        (documentId !== undefined && (typeof documentId !== 'string' || !documentIdPattern.test(documentId)))) continue;
    const key = `${publicationId.toLowerCase()}:${documentId ?? ''}`;
    entries.set(key, { publicationId: publicationId.toLowerCase(), code: parsed,
      ...(typeof documentId === 'string' ? { documentId } : {}) });
  }
  return [...entries.values()];
}

function readPending(value: unknown): BackgroundSharePending[] {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, BackgroundSharePending>();
  for (const item of value.slice(0, maxEntries)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { publicationId, documentId, code, title } = item as Record<string, unknown>;
    const parsed = readCode(code);
    if (typeof publicationId !== 'string' || !uuidPattern.test(publicationId) ||
        typeof documentId !== 'string' || !documentIdPattern.test(documentId) || !parsed ||
        (title !== undefined && (typeof title !== 'string' || title.length > 512))) continue;
    const key = `${publicationId.toLowerCase()}:${documentId}`;
    entries.set(key, { publicationId: publicationId.toLowerCase(), documentId, code: parsed,
      ...(typeof title === 'string' ? { title } : {}) });
  }
  return [...entries.values()];
}

/**
 * 解析分享后台状态文件。
 * 只有身份与当前会话完全一致且内核未报告缺密钥时才是 ready；
 * noSecret/broken 无法携带身份，当作“未配置”而不是“就绪”；其余缺失/旧格式一律未知。
 */
export function readShareStatus(raw: unknown, identity: Identity): BackgroundStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unknown' };
  const data = raw as { noSecret?: unknown; broken?: unknown; origin?: unknown; deviceId?: unknown;
    failures?: unknown; documents?: unknown; pending?: unknown };
  if (data.noSecret === true || data.broken === true) return { kind: 'unconfigured' };
  // 旧格式或损坏的状态文件没有完整身份，不能证明属于当前设备。
  if (typeof data.origin !== 'string' || typeof data.deviceId !== 'string' || !identity) {
    return { kind: 'unknown' };
  }
  if (data.origin !== identity.origin || data.deviceId !== identity.deviceId) return { kind: 'other-device' };
  return { kind: 'ready', failures: readFailures(data.failures),
    documents: readDocuments(data.documents), pending: readPending(data.pending) };
}
