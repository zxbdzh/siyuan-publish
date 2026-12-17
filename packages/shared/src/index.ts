import { z } from 'zod';
export { renderAvSnapshot } from './av-snapshot.js';

export const managementScope = z.enum(['comments', 'stats', 'topics']);
export type ManagementScope = z.infer<typeof managementScope>;

const topicId = z.string().uuid();
export const topicDraft = z.object({
  title: z.string().trim().min(1).max(100), order: z.number().int().min(0).max(9999),
  members: z.array(topicId).max(10000), start: topicId.nullable(),
}).strict().refine(({ members, start }) => members.length === new Set(members).size && (!start || members.includes(start)));
export type TopicDraft = z.infer<typeof topicDraft>;
export const topicArticle = z.object({ id: topicId, title: z.string(), alias: z.string() });
export const topicTarget = z.object({ kind: z.enum(['topic', 'post']), id: topicId }).strict().nullable();
export type TopicTarget = z.infer<typeof topicTarget>;
export const topicIndex = z.object({
  roots: z.array(z.object({ id: z.string(), title: z.string() })),
  topics: z.array(z.object({ id: topicId, version: z.number().int(), title: z.string(),
    published: z.string().nullable(), changed: z.boolean(), count: z.number().int(), missing: z.number().int() })),
  invalidLinks: z.number().int(),
});
export const topicEditor = z.object({ id: topicId, version: z.number().int(), draft: topicDraft, articles: topicArticle.array() });
export const topicCandidates = z.object({ articles: topicArticle.array(), count: z.number().int() });
export const topicPreview = z.object({ proof: z.string(), home: z.string(), page: z.string() });
export const recommendationList = z.object({
  shares: z.array(z.object({ id: topicId, title: z.string(), remark: z.string(), visibility: z.enum(['public','password','link']),
    target: topicTarget, name: z.string().nullable() })), hasMore: z.boolean(),
});

const visits = z.object({ count: z.number().int().nonnegative() });
export const visitStatistics = z.object({
  days: z.number().int(), total: z.number().int(), hasMore: z.boolean(),
  series: visits.extend({ day: z.string() }).array(),
  referrers: visits.extend({ host: z.string() }).array(),
  devices: visits.extend({ deviceClass: z.enum(['mobile', 'tablet', 'desktop', 'unknown']) }).array(),
  destinations: visits.extend({ publicationId: z.string().uuid().nullable(), kind: z.enum(['share', 'post']).nullable(),
    title: z.string().nullable() }).array(),
});
const statusTime = z.number().int().nonnegative().max(8_640_000_000_000_000);
export const deviceStatusSchema = z.object({
  deviceId: z.string().uuid(), checkedAt: statusTime, shareOrigin: z.string().optional(),
  autoDevice: z.object({ name: z.string().min(1).max(80), current: z.boolean() }).nullable(),
  freeBytes: z.number().int().safe().nonnegative().nullable(), minFreeBytes: z.number().int().safe().nonnegative(),
  readingStyles: z.boolean(),
  backups: z.array(z.object({
    target: z.enum(['local', 's3']), state: z.enum(['none', 'running', 'complete', 'failed']),
    lastSuccessAt: statusTime.nullable(),
  })).max(2),
});
export const managementState = z.object({ permissions: z.array(z.object({
  id: z.string().uuid(), scope: managementScope, approved: z.boolean(), expiresAt: z.number().int(),
})).max(3) });

/** 发布协议版本；服务端拒绝不认识的版本，避免新旧插件静默不兼容。 */
export const PROTOCOL_VERSION = 1;
// 旧站点必须拒绝新分享格式，不能丢掉未知访问设置后发布为无密码链接。
export const SHARE_PROTOCOL_VERSION = 2;
// 动态范围保护使用独立版本，旧站必须拒绝，不能忽略确认范围后自动公开新来源。
export const AUTO_POST_PROTOCOL_VERSION = 4;
// 固定分享自动更新走独立协议，避免被博客自动任务分支误识别。
export const AUTO_SHARE_PROTOCOL_VERSION = 5;
// 单篇替换/受控追加协议；旧站必须拒绝，不能忽略 shareChange 后按整条链接覆盖。
export const SHARE_CHANGE_PROTOCOL_VERSION = 6;
// 逐处核对的任务单独编号，旧站点不能忽略预览凭据后继续发布。
export const REVIEWED_PROTOCOL_VERSION = 7;
/** 旧插件的普通文章仍按自动任务校验；缺失动态范围时不能覆盖已保护的文章。 */
export const isAutomaticPostProtocol = (protocol: number) => protocol === 3 || protocol === AUTO_POST_PROTOCOL_VERSION;

// 博客保留原有篇数上限；分享每篇正文都占一个上传文件名额。
export const MAX_POST_DOCUMENTS = 1_000;
export const MAX_PUBLISH_FILES = 2_000;
/** 单次分享的正文与附件合计上限；服务端只限制 256 MiB 上传体量，这里留出打包与表单开销。 */
export const SHARE_SOURCE_MIB = 200;
/** 单个上传文件（正文或附件）的上限；服务端接收与插件导出必须一致，否则前端放行、后台上传被拒。 */
export const SHARE_FILE_MIB = 64;
export const MAX_PUBLISH_MANIFEST_BYTES = 1024 * 1024;

/** 服务端和插件共用的稳定错误码。 */
export const API_ERROR_CODES = [
  'AUTH_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'INVALID_MANIFEST',
  'DEVICE_REVOKED',
  'EPOCH_STALE',
  'BASE_CONFLICT',
  'DOCUMENT_PAUSED',
  'PROTECTION_STALE',
  'DYNAMIC_SCOPE_EXPANDED',
  'SPACE_INSUFFICIENT',
  'EXPORT_FAILED',
  'RATE_LIMITED',
  'BACKUP_DISABLED',
  'BACKUP_BUSY',
  'INTERNAL_ERROR',
] as const;

export const apiErrorCodeSchema = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, '必须是 64 位小写十六进制 SHA-256');

export const documentIdSchema = z
  .string()
  .regex(/^\d{14}-[a-z0-9]{7}$/, '思源文档 ID 格式不正确');

export const managedPublication = z.object({
  publicationId: z.string().uuid(), title: z.string(), remark: z.string(), kind: z.enum(['post','share']),
  visibility: z.enum(['public','password','link']), enabled: z.boolean(), readable: z.boolean(),
});
export const managedComment = managedPublication.extend({
  id: z.string().uuid(), parentId: z.string().uuid().nullable(), nickname: z.string(), body: z.string(),
  status: z.enum(['approved','pending','hidden']), isAuthor: z.boolean(), createdAt: z.number().int(),
  documentId: documentIdSchema.nullable(), notebookId: z.string(), seq: z.number().int().nullable(),
  currentSeq: z.number().int().nullable(), needsConfirmation: z.boolean(), canReply: z.boolean(),
  destination: z.string(), parentBody: z.string().nullable(),
});

/**
 * 只允许发布清单里的相对路径。
 * 拒绝绝对路径、反斜杠、空段和 `..`，防止插件或中间人借清单做路径穿越。
 */
export function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const safeRelativePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(isSafeRelativePath, '必须是安全的相对路径');

export const assetRefSchema = z.object({
  path: safeRelativePathSchema,
  hash: sha256HexSchema,
  size: z.number().int().nonnegative(),
  mime: z.string().min(1).max(255),
});
export type AssetRef = z.infer<typeof assetRefSchema>;

export const avSnapshotSchema = z.object({
  blockId: documentIdSchema,
  avId: documentIdSchema,
  viewId: documentIdSchema,
  viewType: z.string().min(1).max(32),
  columns: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().max(512), type: z.string().min(1).max(32) }).strict()).max(100),
  rows: z.array(z.object({ id: z.string().min(1).max(128),
    cells: z.array(z.object({ text: z.string().max(20_000), href: z.string().max(2048).optional() }).strict()).max(100),
  }).strict()).max(10_000),
}).strict().superRefine((snapshot, ctx) => {
  if (new Set(snapshot.columns.map((column) => column.id)).size !== snapshot.columns.length ||
      new Set(snapshot.rows.map((row) => row.id)).size !== snapshot.rows.length ||
      snapshot.rows.some((row) => row.cells.length !== snapshot.columns.length)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '快照的行、字段必须唯一且每行单元格完整' });
  }
});
export type AvSnapshot = z.infer<typeof avSnapshotSchema>;

// 范围只记录稳定身份，不记录值；值修改不需要重新确认，新增身份才需要。
const scopeIds = z.array(z.string().min(1).max(128)).max(10_000)
  .refine((ids) => new Set(ids).size === ids.length, '范围身份不能重复');
export const dynamicScopeSchema = z.array(z.object({
  blockId: documentIdSchema,
  kind: z.enum(['av', 'query']),
  sourceId: z.string().min(1).max(128),
  viewId: z.string().max(128),
  rowIds: scopeIds,
  fieldIds: scopeIds,
  sourceIds: scopeIds,
}).strict()).max(100).refine((regions) => new Set(regions.map((region) => region.blockId)).size === regions.length,
  '动态区域不能重复');
export type DynamicScope = z.infer<typeof dynamicScopeSchema>;

// 发布树的内部路径只含文档 ID，历史清单仍可不带这组字段。
const treePathSchema = z.string().max(1024).regex(/^(?:\/\d{14}-[a-z0-9]{7})+$/);

/**
 * 单篇部分更新：replace 只替换链接里已在线的一篇，append 由后台按跟随规则追加。
 * creation 是新增证据，replace 不接受；append 也不能借 confirmedScope 扩大动态范围。
 */
export const shareChangeCreationSchema = z.object({
  at: z.number().int().nonnegative(),
  treePath: treePathSchema,
  /** 追加成员在结果中的 0 起算位置；父文档始终位于首位。 */
  order: z.number().int().nonnegative().max(1_000_000).optional(),
}).strict();
export const shareChangeSchema = z.object({
  // 链接 ID 与设备接口一致按小写入库，避免大小写差异导致找不到同一分享。
  publicationId: z.string().uuid().transform((value) => value.toLowerCase()),
  action: z.enum(['replace', 'append']),
  confirmedScope: z.boolean().optional(),
  creation: shareChangeCreationSchema.optional(),
  policyVersion: z.number().int().nonnegative().optional(),
}).strict().superRefine((change, ctx) => {
  if (change.action === 'append') {
    if (!change.creation) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['creation'], message: '追加必须携带创建证据' });
    }
    if (change.confirmedScope !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['confirmedScope'], message: '追加不能人工确认扩大范围' });
    }
    if (change.policyVersion === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['policyVersion'], message: '追加必须绑定已确认的跟随策略版本' });
    }
  } else if (change.creation || change.policyVersion !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['shareChange'], message: '替换不携带跟随证据' });
  }
});
export type ShareChange = z.infer<typeof shareChangeSchema>;

// 博客文章地址可由作者手动指定：允许各语言文字、数字、下划线和连字符，避免引入 URL 保留字符。
export const postAliasSchema = z.string().min(1).max(128).regex(/^[\p{L}\p{N}_-]+$/u,
  '文章地址只能包含文字、数字、下划线和连字符');

const manifestDocumentFields = z.object({
  documentId: documentIdSchema,
  title: z.string().min(1).max(512),
  hpath: z.string().startsWith('/'),
  treePath: treePathSchema.optional(),
  siblingOrder: z.number().int().nonnegative().max(1_000_000).optional(),
  /** 手动指定的文章地址；缺省时用文档 ID 作稳定地址。 */
  alias: postAliasSchema.optional(),
  html: z.string().optional(),
  htmlPath: safeRelativePathSchema.optional(),
  digest: sha256HexSchema,
  // 多篇分享在上传中按文档隔离同名附件，正文仍以本篇的原始路径引用。
  assets: z.array(assetRefSchema.extend({ uploadPath: safeRelativePathSchema.optional() })).max(10_000).default([]),
  av: z.array(avSnapshotSchema).max(100).default([]),
  // 缺省表示旧客户端尚未采集；不能把缺省当成作者确认了空范围。
  dynamicScope: dynamicScopeSchema.optional(),
  tags: z.array(z.string().min(1).max(128)).max(100).default([]),
  summary: z.string().max(2_000).optional(),
  /** 题头图在清单里的相对路径；服务端按资源哈希映射成站内地址，用作分享卡封面。 */
  titleImage: safeRelativePathSchema.optional(),
  sourceUpdatedAt: z.number().int().nonnegative(),
  // 正文版本不会随目录或封面修改而改变，后台需同时绑定两项；均为 null 才表示尚未发布。
  expectedRevisionId: z.string().uuid().nullable().optional(),
  expectedMetadataDigest: sha256HexSchema.nullable().optional(),
});

export const manifestDocumentSchema = manifestDocumentFields
  .refine((doc) => (doc.html === undefined) !== (doc.htmlPath === undefined), {
    message: 'html 和 htmlPath 必须且只能提供一个',
  });
export type ManifestDocument = z.infer<typeof manifestDocumentSchema>;

export const publishTargetSchema = z.object({
  documentId: documentIdSchema,
  notebookId: z.string().min(1),
  scope: z.enum(['doc', 'tree', 'notebook']),
  rootPath: z.string().startsWith('/'),
  treePath: z.union([z.literal('/'), treePathSchema]).optional(),
});
export type PublishTarget = z.infer<typeof publishTargetSchema>;

export const sharePasswordSchema = z.string().min(1).max(128);
const shareAccessFields = {
  visibility: z.enum(['link', 'public', 'password']),
  expiresAt: z.number().int().positive().safe().optional(),
  // 阅后即焚是独立开关，不是第四种可见性，因此与 visibility 并列。
  burnAfterRead: z.boolean().optional(),
};
export const shareAccessInputSchema = z.object({ ...shareAccessFields, password: sharePasswordSchema.optional() }).strict()
  .refine(({ visibility, password }) => (visibility === 'password') === (password !== undefined));
export type ShareAccessInput = z.infer<typeof shareAccessInputSchema>;

// 固定本服务使用的 Argon2id 参数，不接受落盘数据指定任意计算开销；旧 scrypt 仅保留读取兼容。
export const sharePasswordHashSchema = z.string().regex(/^(?:scrypt:[a-f0-9]{32}:[a-f0-9]{64}|\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43})$/);
// 落盘清单只允许密码摘要，明文仅存在于上传请求的内存中。
const storedShareAccessSchema = z.object({ ...shareAccessFields,
  passwordHash: sharePasswordHashSchema.optional(),
}).strict().refine(({ visibility, passwordHash }) => (visibility === 'password') === (passwordHash !== undefined));

export const publishManifestSchema = z
  .object({
    protocol: z.union([z.literal(PROTOCOL_VERSION), z.literal(SHARE_PROTOCOL_VERSION), z.literal(3), z.literal(AUTO_POST_PROTOCOL_VERSION), z.literal(AUTO_SHARE_PROTOCOL_VERSION), z.literal(SHARE_CHANGE_PROTOCOL_VERSION), z.literal(REVIEWED_PROTOCOL_VERSION)]),
    jobId: z.string().uuid(),
    deviceId: z.string().min(1),
    deviceEpoch: z.number().int().nonnegative(),
    // 只有导出前读到的检查序号才能随任务重试，恢复自动更新不会让旧稿变新。
    protectionVersion: z.number().int().nonnegative().safe().optional(),
    review: z.object({ signature: sha256HexSchema, expiresAt: z.number().int().positive().safe(),
      confirmedScope: z.boolean() }).strict().optional(),
    kind: z.enum(['share', 'post']),
    target: publishTargetSchema,
    baseRevisionId: z.string().nullable(),
    sourceUpdatedAt: z.number().int().nonnegative(),
    documents: z.array(manifestDocumentSchema).max(MAX_PUBLISH_FILES),
    shareAccess: storedShareAccessSchema.optional(),
    shareChange: shareChangeSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const { target, documents } = manifest;
    if (manifest.kind === 'post' && documents.length > MAX_POST_DOCUMENTS) {
      ctx.addIssue({ code: z.ZodIssueCode.too_big, path: ['documents'], type: 'array', maximum: MAX_POST_DOCUMENTS, inclusive: true });
    }
    // 后台任务必须带逐篇基线，不能使用手动发布的宽松冲突规则。
    if (isAutomaticPostProtocol(manifest.protocol)) {
      if (manifest.kind !== 'post' || manifest.baseRevisionId !== null || !target.treePath ||
          documents.length !== 1 || documents.some((doc) => doc.expectedRevisionId === undefined ||
            doc.expectedMetadataDigest === undefined || (manifest.protocol === AUTO_POST_PROTOCOL_VERSION && doc.dynamicScope === undefined) ||
            (doc.expectedRevisionId === null) !== (doc.expectedMetadataDigest === null) ||
            !doc.treePath || doc.alias !== undefined)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protocol'], message: '自动博客任务必须包含单篇文档、内部路径及当前版本' });
      }
    } else if (documents.some((doc) => doc.expectedRevisionId !== undefined || doc.expectedMetadataDigest !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['documents'], message: '逐篇基线仅用于自动博客任务' });
    }
    if (manifest.protocol === SHARE_PROTOCOL_VERSION && manifest.kind !== 'share') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protocol'], message: '此协议仅用于分享' });
    }
    if (manifest.protocol === AUTO_SHARE_PROTOCOL_VERSION) {
      // 单篇没有内部树路径；目录必须有路径，避免后台按旧版的宽松清单更新。
      if (manifest.kind !== 'share' || !z.string().uuid().safeParse(manifest.baseRevisionId).success ||
          (target.scope !== 'doc' && !target.treePath) ||
          documents.some((doc) => doc.dynamicScope === undefined || doc.alias !== undefined)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protocol'], message: '自动分享任务必须绑定现有版本及动态范围' });
      }
    }
    const reviewed = manifest.protocol === REVIEWED_PROTOCOL_VERSION;
    if (reviewed !== Boolean(manifest.review) || (reviewed && (manifest.protectionVersion === undefined ||
        !z.string().uuid().safeParse(manifest.baseRevisionId).success || target.scope !== 'doc' ||
        documents.length !== 1 || documents[0]?.alias !== undefined || documents[0]?.dynamicScope === undefined ||
        (manifest.kind === 'share' && manifest.shareChange?.action !== 'replace')))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['review'], message: '预览确认仅适用于指定去向的现有单篇' });
    }
    if (manifest.protocol === SHARE_CHANGE_PROTOCOL_VERSION || (reviewed && manifest.kind === 'share')) {
      const change = manifest.shareChange;
      const doc = documents[0];
      // 部分更新只上传目标一篇；目录和顺序全部由服务端从当前版本继承。
      if (manifest.kind !== 'share' || target.scope !== 'doc' || !change ||
          !z.string().uuid().safeParse(manifest.baseRevisionId).success || documents.length !== 1 ||
          !doc || doc.documentId !== target.documentId || doc.treePath !== undefined || doc.siblingOrder !== undefined ||
          (change.action === 'append' && (!change.creation || !change.creation.treePath.endsWith(`/${doc.documentId}`)))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protocol'],
          message: '部分更新必须绑定当前单篇链接、版本和创建证据' });
      }
    } else if (manifest.shareChange !== undefined) {
      // 旧协议不认识 shareChange，静默忽略会退化成整条链接覆盖。
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['shareChange'], message: 'shareChange 仅用于部分更新协议' });
    }
    if (manifest.shareAccess && (manifest.protocol !== SHARE_PROTOCOL_VERSION || manifest.kind !== 'share' || manifest.baseRevisionId !== null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['shareAccess'], message: '访问设置只随新分享提交' });
    }
    // 空批次只用于确认带内部路径的博客树已没有可发布内容。
    if ((!documents.length && (manifest.kind !== 'post' || !target.treePath)) ||
        (target.treePath !== undefined && ((target.scope === 'doc' && manifest.kind === 'share') ||
          (target.scope === 'notebook' ? target.treePath !== '/' : !target.treePath.endsWith(`/${target.documentId}`)))) ||
        (target.scope === 'doc' && documents.some((doc) => doc.documentId !== target.documentId)) ||
        documents.some((doc) => (doc.treePath !== undefined) !== (doc.siblingOrder !== undefined) ||
          (target.treePath === undefined ? doc.treePath !== undefined : !doc.treePath?.endsWith(`/${doc.documentId}`) ||
            !(target.treePath === '/' || target.treePath === doc.treePath || doc.treePath.startsWith(`${target.treePath}/`))))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['documents'], message: '博客文档必须位于清单指定的发布范围内' });
    }
    // 单篇分享只能提交一个文档；树/整本分享才允许多篇。
    if (manifest.kind === 'share' && manifest.target.scope === 'doc' && manifest.documents.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['documents'],
        message: '单篇分享必须且只能包含一个文档',
      });
    }
  });
export type PublishManifest = z.infer<typeof publishManifestSchema>;

/**
 * 接管前预览：插件先导出正文并算出摘要，再拿同一份文档清单询问网站将新增、修改或撤下什么。
 * 复用清单字段（允许 html/htmlPath 同时缺省），服务端只读取用于比对的元数据。
 */
export const publishPreviewSchema = z.object({
  target: publishTargetSchema,
  documents: z.array(manifestDocumentFields).max(MAX_POST_DOCUMENTS),
});
export type PublishPreview = z.infer<typeof publishPreviewSchema>;

export const destinationPageSchema = z.object({
  next: z.string().uuid().nullable(), verifiedAt: z.number().int().safe().nonnegative(),
  shares: z.array(z.object({
    publicationId: z.string().uuid(), revisionId: z.string().uuid(), rootDocumentId: documentIdSchema,
    notebookId: z.string().min(1).max(128), rootTitle: z.string(), remark: z.string().max(200),
    shareUrl: z.string(), visibility: z.enum(['link', 'public', 'password']), burnAfterRead: z.boolean(),
    historyPaused: z.boolean().optional(),
    position: z.number().int().nonnegative(), memberCount: z.number().int().positive(),
    updatedAt: z.number().int().nonnegative(), memberUpdatedAt: z.number().int().nonnegative().nullable(),
    latestFailure: z.unknown(),
  })).max(50),
});
export const readerReviewSchema = z.object({
  signature: sha256HexSchema, expiresAt: z.number().int().positive().safe(), expanded: z.boolean(),
  title: z.string(), html: z.string(), tags: z.array(z.string()), summary: z.string(),
  previousTitle: z.string(), previousHtml: z.string(), previousSummary: z.string(), bodyChanged: z.boolean(),
  burnAfterRead: z.boolean().optional(), previousTags: z.array(z.string()).optional(), layoutCss: z.string().max(256 * 1024).optional(),
});
export type ReaderReview = z.infer<typeof readerReviewSchema>;
export const shareCheckSchema = readerReviewSchema.pick({ signature: true, expiresAt: true }).extend({
  expanded: z.literal(false), unchanged: z.boolean(),
}).strict();
export type ShareCheck = z.infer<typeof shareCheckSchema>;

/** 思源转发仅返回文本。分片读取旧图，避免在手机上一次性编码整份附件。 */
export const REVIEW_IMAGE_CHUNK = 768 * 1024;
export const reviewImageChunk = z.object({
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']),
  size: z.number().int().positive().max(SHARE_FILE_MIB * 1024 * 1024),
  bytes: z.string().min(4).max(REVIEW_IMAGE_CHUNK / 3 * 4),
});

export const apiResponseSchema = <T extends z.ZodTypeAny>(data: T) =>
  z.object({
    code: z.number().int(),
    message: z.string(),
    data: data.nullable(),
    requestId: z.string(),
  });
