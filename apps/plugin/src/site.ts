import { parseUrl, publishOrigin, type PublishTransport } from './publish-transport.js';
import { deviceStatusSchema, managementState, visitStatistics, managedPublication, managedComment, type ManagementScope } from '@siyuan-publish/shared';
import { topicIndex, topicPreview, topicEditor, topicCandidates, recommendationList, type TopicDraft, type TopicTarget } from '@siyuan-publish/shared';
import { postAliasSchema, destinationPageSchema, readerReviewSchema, shareCheckSchema, type PublishManifest } from '@siyuan-publish/shared';
import type { MessageKey } from './i18n.js';
import { PluginMessageError, pluginError } from './message-error.js';
import type { PreparedShare } from './publish.js';
import { REVIEW_IMAGE_CHUNK, reviewImageChunk, type ReaderReview } from '@siyuan-publish/shared';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const documentIdPattern = /^\d{14}-[a-z0-9]{7}$/;
// 与发布清单一致的内部文档树路径：只含思源文档 ID。
const treePathPattern = /^(?:\/\d{14}-[a-z0-9]{7})+$/;
// 站点与分享域名都必须是无路径、无查询的 origin；本机测试允许 HTTP。
const localHosts = ['localhost', '127.0.0.1', '[::1]'];
function isSiteOrigin(value: string): boolean {
  const url = parseUrl(value);
  return !!url && publishOrigin(url) === value && !url.username && !url.password &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && localHosts.includes(url.hostname)));
}
export type Device = { deviceId: string; deviceToken: string };
export type DeviceState = { id: string; name: string; platform: string; autoPublish: boolean; epoch: number; protectionVersion?: number; autoPostDevice?: 'current' | 'other' | null; otherAuthorizedDevices?: boolean };
export type PreviewEntry = { documentId: string; title: string; alias: string };
export type BatchPreview = { epoch: number; firstPublish?: boolean; added: PreviewEntry[];
  modified: (PreviewEntry & { currentTitle: string; change?: 'title' | 'content' | 'address' | 'multiple' })[]; withdrawn: PreviewEntry[] };
export type Pairing = { userCode: string; deviceCode: string; expiresAt: number; verificationUrl: string };
export type PostResult = { documentId: string; alias: string; url: string; hasBody?: boolean; unchanged?: boolean };
export type ShareMember = { documentId: string; title: string; treePath: string | null; position: number };
export type DocumentShare = { revisionId: string; shareUrl: string; hasDirectory: boolean;
  publicationId?: string; automaticShare?: true; burnAfterRead?: boolean; members?: ShareMember[]; membersComplete?: boolean };
/** 单条链接的跟随策略；rootPath 是只含文档 ID 的内部树路径（tree）或 '/'（notebook），不靠推断扩大。 */
export type ShareWorkflow = { enabled: boolean; scope: 'tree' | 'notebook'; rootPath: string | null;
  enabledAt: number | null; version: number; excludedIds: string[]; baselineIds: string[] };
/** 相关链接的严格元数据；备注名只用于作者界面，不进入读者页面。 */
export type WorkflowShare = DocumentShare & { publicationId: string; rootDocumentId: string; notebookId: string;
  rootTitle: string; remark: string; updatedAt: number; visibility: 'link' | 'public' | 'password';
  revisionId: string; shareUrl: string; hasDirectory: boolean; members: ShareMember[]; membersComplete: true;
  workflow: ShareWorkflow;
  /** 失败只回放真实任务记录；能准确关联到单篇时才带 documentId，否则为 null/缺省。 */
  latestFailure: { jobId: string; code: string; message: string; occurredAt: number; documentId?: string } | null };
/** 修改跟随策略的输入；baseRevisionId 与 version 用于并发保护，其余字段只在显式提交时变更。 */
export type ShareWorkflowUpdate = { baseRevisionId: string; version: number; remark?: string; enabled?: boolean;
  scope?: 'tree' | 'notebook'; rootPath?: string | null; excludedIds?: string[]; baselineIds?: string[] };
export type ShareWorkflowState = { publicationId: string; revisionId: string; rootDocumentId: string;
  remark: string; updatedAt: number; workflow: ShareWorkflow };
export type RecordStatus = 'active' | 'expired' | 'revoked' | 'burned' | 'withdrawn';
/** 「已发布」列表的一条记录；状态由站点按期限、撤销、焚毁和下线情况判定。 */
export type PublishRecord = { publicationId: string; kind: 'share' | 'post'; documentId: string;
  notebookId: string; title: string; url: string; status: RecordStatus; updatedAt: number;
  visibility?: 'link' | 'public' | 'password'; hasPassword?: boolean; expiresAt?: number | null;
  burnAfterRead?: boolean; burnedAt?: number | null; alias?: string; remark?: string };
/** 博客文章的自动更新状态；恢复历史版本后插件据此显示暂停。 */
export type PostState = { documentId: string; alias: string; status: string; autoUpdatePaused: boolean; blogPaused?: boolean;
  publicationId?: string; title?: string; readable?: boolean; revisionId?: string; updatedAt?: number };
export type JobStatus = { state: 'queued' | 'running' }
  | { state: 'done'; shareUrl: string; unchanged?: boolean; documentCount?: number | null; burnAfterRead?: boolean }
  | { state: 'done'; posts: PostResult[] }
  | { state: 'failed'; errorCode: string };

const siteMessages: Record<string, { key?: MessageKey; fallback: string }> = {
  SOURCE_CHANGED: { key: 'reviewChanged', fallback: '源稿已变化，请重新核对。' },
  BLOG_DRAFT: { key: 'reviewDraft', fallback: '本篇或上级目录已标为博客草稿。' },
  UPGRADE_REQUIRED: { key: 'reviewUpgrade', fallback: '请先升级站点再核对。' },
  AUTH_REQUIRED: { key: 'errorSiteAuthRequired', fallback: '设备授权无效，请重新绑定。' },
  DEVICE_REVOKED: { key: 'errorSiteDeviceRevoked', fallback: '设备授权已撤销，请重新绑定。' },
  DEVICE_AUTHORIZATION_NOT_FOUND: { key: 'errorSiteDeviceCodeExpired', fallback: '设备短码已失效，请重新获取。' },
  RATE_LIMITED: { key: 'errorSiteRateLimited', fallback: '设备授权请求过多，请稍后重试。' },
  INVALID_RESPONSE: { key: 'errorSiteInvalidResponse', fallback: '发布站返回了无法识别的响应，请检查站点地址。' },
  UNREACHABLE: { key: 'errorSiteUnreachable', fallback: '无法连接发布站，请检查站点地址和网络。' },
  INVALID_MANIFEST: { key: 'errorSiteInvalidManifest', fallback: '文档或附件不符合发布要求。' },
  UPLOAD_TOO_LARGE: { key: 'errorSiteUploadTooLarge', fallback: '文档和附件超过发布限制，请减少附件后重试。' },
  EXPORT_FAILED: { key: 'errorSiteExportFailed', fallback: '发布站未能处理正文或附件，请检查文档后重试。' },
  EPOCH_STALE: { key: 'errorSiteEpochStale', fallback: '自动发布设备已切换，请重新发布。' },
  DYNAMIC_SCOPE_EXPANDED: { key: 'backgroundScopeExpanded', fallback: '动态内容范围扩大，请预览确认后重新发布。网站保留上一版。' },
  BASE_CONFLICT: { key: 'errorSiteBaseConflict', fallback: '内容已被更新，请重新发布。' },
  DOCUMENT_PAUSED: { key: 'errorDocumentPaused', fallback: '本篇或引用的文档已暂停自动更新。' },
  HISTORY_PAUSED: { key: 'errorHistoryPaused', fallback: '恢复历史后已暂停，请在发布历史中核对。' },
  PROTECTION_STALE: { key: 'errorProtectionStale', fallback: '自动更新状态已变化，请刷新并重新导出。' },
  PUBLISH_JOB_CONFLICT: { key: 'errorSitePublishJobConflict', fallback: '原上传内容已不可用，请重新发布。' },
  NOT_FOUND: { key: 'errorSiteNotFound', fallback: '发布站尚未找到这条任务。' },
  POLL_TIMEOUT: { key: 'errorSitePollTimeout', fallback: '发布站仍在处理，可再次查询结果。' },
  SHARE_INACTIVE: { key: 'shareUpdateUnavailable', fallback: '这条分享已不可更新，请重新选择链接。' },
  SHARE_AUTO_UNAVAILABLE: { key: 'shareAutoUnavailable', fallback: '此站点还不支持固定链接自动更新，仍可手动更新这条链接。' },
  SHARE_MEMBERS_CHANGED: { key: 'shareAutoReview', fallback: '分享内容或版本已变化，请手动预览并确认更新。网站保留上一版。' },
  EXCLUDED: { key: 'sharePolicyExcluded', fallback: '文档位于已排除的分支。请核对链接设置。' },
  POLICY_VERSION_MISMATCH: { key: 'sharePolicyChanged', fallback: '跟随设置已变化，请重新核对。' },
  SHARE_METADATA_INCOMPLETE: { key: 'shareMembersIncomplete', fallback: '这条链接的成员信息不完整，请先核对。' },
  SHARE_WORKFLOW_VERSION_CONFLICT: { key: 'sharePolicyChanged', fallback: '链接设置已在其他设备更新，请刷新后重试。' },
  WORKFLOW_SCOPE_REQUIRED: { fallback: '请先选择跟随范围（目录或整个笔记本）。' },
  WORKFLOW_ROOT_REQUIRED: { fallback: '请选择要跟随的目录。' },
  WORKFLOW_ROOT_MISMATCH: { fallback: '所选目录与链接的最新内容不一致，请重新选择。' },
  WORKFLOW_ROOT_INVALID: { fallback: '跟随目录无效，请重新选择。' },
  WORKFLOW_ROOT_EXCLUDED: { fallback: '根文档不能排除。' },
  WORKFLOW_BASELINE_REQUIRED: { fallback: '首次开启或扩大范围时需要确认目录内的全部文档。' },
  WORKFLOW_BASELINE_INCOMPLETE: { key: 'sharePolicyReadTree', fallback: '目录清单不完整，请重新读取目录后再试。' },
};

export class SiteError extends PluginMessageError {
  constructor(readonly code: string, status?: number, detail?: PluginMessageError) {
    const message = siteMessages[code];
    // 转发失败仍沿用原重试码，只保留更具体的安全提示，不改变上传重试策略。
    super(detail?.key ?? message?.key ?? 'errorSiteRequestFailed', detail?.params,
      detail?.message ?? message?.fallback ?? '发布站未能完成请求，请稍后重试。', status);
    this.name = 'SiteError';
  }
}

export class PublishSite {
  readonly origin: string;

  constructor(address: string, private readonly transport: PublishTransport = fetch) {
    const site = parseUrl(address.trim());
    if (!site || site.username || site.password || site.pathname !== '/' || site.search || site.hash ||
      (site.protocol !== 'https:' && !(site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname)))) {
      throw new PluginMessageError('errorSiteAddressInvalid', undefined,
        '请输入发布站的 HTTPS 根地址（本机测试可用 HTTP）。');
    }
    this.origin = publishOrigin(site);
  }

  async testConnection(): Promise<void> {
    let info: Record<string, unknown>;
    try {
      info = await this.request('/api/auth/device/info', { signal: AbortSignal.timeout(8_000) });
    } catch (error) {
      if (error instanceof SiteError && error.code === 'UNREACHABLE' &&
          error.key !== 'errorSiyuanProxyResponseMissing') throw error;
      throw new SiteError('INVALID_RESPONSE', error instanceof SiteError ? error.status : undefined,
        pluginError('errorSiteProbeMismatch', '这个地址没有返回思源发布站的连接信息，请检查站点地址及服务版本。'));
    }
    if (info.service !== 'siyuan-publish' || typeof info.pairingReady !== 'boolean') throw new SiteError('INVALID_RESPONSE');
    if (info.origin !== null && info.origin !== this.origin) {
      throw pluginError('errorSiteOriginMismatch', '该地址与发布站配置的主地址不一致，请使用站点主地址。');
    }
    if (!info.pairingReady || info.origin !== this.origin) {
      throw pluginError('errorSitePairingUnavailable', '已找到思源发布站，请先在网页完成站点初始化和登录配置。');
    }
  }

  async pairingStatus(deviceCode: string): Promise<'awaitingApproval' | 'awaitingClaim' | 'claimed' | 'revoked'> {
    const { state } = await this.json('/api/auth/device/status', { deviceCode });
    if (state !== 'awaitingApproval' && state !== 'awaitingClaim' && state !== 'claimed' && state !== 'revoked') {
      throw new SiteError('INVALID_RESPONSE');
    }
    return state;
  }

  async startPairing(name: string, platform: string): Promise<Pairing> {
    const data = await this.json('/api/auth/device/start', { name, platform });
    const { userCode, deviceCode, expiresAt, verificationUrl } = data;
    if (typeof userCode !== 'string' || !/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(userCode) ||
      typeof deviceCode !== 'string' || !tokenPattern.test(deviceCode) || !Number.isSafeInteger(expiresAt) ||
      verificationUrl !== `${this.origin}/admin/devices`) throw new SiteError('INVALID_RESPONSE');
    return { userCode, deviceCode, expiresAt: expiresAt as number, verificationUrl };
  }

  async claimPairing(deviceCode: string): Promise<Device | null> {
    try {
      const { deviceId, deviceToken } = await this.json('/api/auth/device/token', { deviceCode });
      if (typeof deviceId !== 'string' || !uuidPattern.test(deviceId) ||
        typeof deviceToken !== 'string' || !tokenPattern.test(deviceToken)) throw new SiteError('INVALID_RESPONSE');
      return { deviceId, deviceToken };
    } catch (error) {
      if (error instanceof SiteError && error.code === 'AUTHORIZATION_PENDING') return null;
      throw error;
    }
  }

  async checkDevice(device: Device) {
    const data = await this.request('/api/device/me', { headers: this.authorization(device) });
    if (data.id !== device.deviceId) throw new SiteError('INVALID_RESPONSE');
  }

  async getSiteStatus(device: Device) {
    try {
      const result = deviceStatusSchema.safeParse(await this.request('/api/device/status',
        { headers: this.authorization(device), signal: AbortSignal.timeout(8_000) }));
      if (!result.success || result.data.deviceId !== device.deviceId ||
        (result.data.shareOrigin !== undefined && !isSiteOrigin(result.data.shareOrigin))) throw new SiteError('INVALID_RESPONSE');
      return result.data;
    } catch (error) {
      // 只有旧站缺少接口时才退回原有的授权核对。断网和撤权不能沿用本机绑定结果。
      if (!(error instanceof SiteError) || error.status !== 404) throw error;
      await this.checkDevice(device);
      return null;
    }
  }
  async getDevice(device: Device): Promise<DeviceState> {
    const { id, name, platform, autoPublish, epoch, protectionVersion, autoPostDevice, otherAuthorizedDevices } =
      await this.request('/api/device/me', { headers: this.authorization(device) });
    if (id !== device.deviceId || typeof name !== 'string' || typeof platform !== 'string' ||
        typeof autoPublish !== 'boolean' || !Number.isSafeInteger(epoch) || (epoch as number) < 0 ||
        (autoPostDevice !== undefined && autoPostDevice !== null && autoPostDevice !== 'current' && autoPostDevice !== 'other') ||
        (autoPostDevice !== undefined && autoPublish !== (autoPostDevice === 'current')) ||
        (otherAuthorizedDevices !== undefined && typeof otherAuthorizedDevices !== 'boolean')) {
      throw new SiteError('INVALID_RESPONSE');
    }
    if (protectionVersion !== undefined && (typeof protectionVersion !== 'number' ||
        !Number.isSafeInteger(protectionVersion) || protectionVersion < 0)) throw new SiteError('INVALID_RESPONSE');
    return { id: device.deviceId, name, platform, autoPublish, epoch: epoch as number,
      ...(protectionVersion === undefined ? {} : { protectionVersion }),
      ...(autoPostDevice === undefined ? {} : { autoPostDevice }),
      ...(otherAuthorizedDevices === undefined ? {} : { otherAuthorizedDevices }) };
  }

  async previewBatch(device: Device, { target, documents }: Pick<PublishManifest, 'target' | 'documents'>,
    options: { noWithdraw?: boolean; metadata?: boolean } = {}): Promise<BatchPreview> {
    // 与提交保持同一撤下标记：仅更新/自动更新不恢复已下线文章，预览也不把它算作新增。
    const { epoch, firstPublish, added, modified, withdrawn } = await this.request(
      '/api/publish/preview' + (options.metadata ? (options.noWithdraw ? '?withdraw=0&metadata=1' : '?metadata=1') :
        options.noWithdraw ? '?withdraw=0' : ''), {
        method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' },
        body: JSON.stringify({ target, documents }),
      });
    if (!Number.isSafeInteger(epoch) || (epoch as number) < 0 ||
      (firstPublish !== undefined && typeof firstPublish !== 'boolean') ||
      !Array.isArray(added) || !Array.isArray(modified) || !Array.isArray(withdrawn)) throw new SiteError('INVALID_RESPONSE');
    return { epoch: epoch as number, ...(typeof firstPublish === 'boolean' ? { firstPublish } : {}),
      added: added.map((entry: unknown) => this.parsePreviewEntry(entry)),
      modified: modified.map((entry: unknown) => {
        const parsed = this.parsePreviewEntry(entry);
        const { currentTitle, change } = entry as Record<string, unknown>;
        if (typeof currentTitle !== 'string') throw new SiteError('INVALID_RESPONSE');
        return { ...parsed, currentTitle,
          ...(change === 'title' || change === 'content' || change === 'address' || change === 'multiple' ? { change } : {}) };
      }),
      withdrawn: withdrawn.map((entry: unknown) => this.parsePreviewEntry(entry)) };
  }

  async previewAutomaticPost(device: Device, { target, documents }: Pick<PublishManifest, 'target' | 'documents'>) {
    const { epoch, baselines, added, modified, blocked } = await this.request('/api/publish/preview?automatic=1', {
      method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify({ target, documents }),
    });
    // 旧站会忽略 automatic 并返回手动预览，缺少逐篇基线时绝不能继续提交。
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0 ||
        !Array.isArray(baselines) || !Array.isArray(added) || !Array.isArray(modified)) throw new SiteError('INVALID_RESPONSE');
    if (blocked !== undefined && (!Array.isArray(blocked) || blocked.some((entry: unknown) => {
      const item = entry as Record<string, unknown> | null;
      return !item || !documents.some((doc) => doc.documentId === item.documentId) || item.code !== 'DYNAMIC_SCOPE_EXPANDED';
    }))) throw new SiteError('INVALID_RESPONSE');
    if (Array.isArray(blocked) && blocked.length) throw new SiteError('DYNAMIC_SCOPE_EXPANDED');
    const newPosts = new Set(added.map((entry: unknown) => this.parsePreviewEntry(entry).documentId));
    const changedPosts = new Set(modified.map((entry: unknown) => this.parsePreviewEntry(entry).documentId));
    const allowed = new Set(documents.map(({ documentId }) => documentId));
    const seen = new Set<string>();
    const baselineByDocument = new Map<string, Required<Pick<PublishManifest['documents'][number], 'expectedRevisionId' | 'expectedMetadataDigest'>>>();
    for (const entry of baselines) {
      const { documentId, expectedRevisionId, expectedMetadataDigest } = (entry ?? {}) as Record<string, unknown>;
      if (typeof documentId !== 'string' || !allowed.has(documentId) || seen.has(documentId) ||
          (expectedRevisionId !== null && (typeof expectedRevisionId !== 'string' || !uuidPattern.test(expectedRevisionId))) ||
          (expectedMetadataDigest !== null && (typeof expectedMetadataDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedMetadataDigest))) ||
          (expectedRevisionId === null) !== (expectedMetadataDigest === null)) throw new SiteError('INVALID_RESPONSE');
      seen.add(documentId);
      // 已有文章移动后也可能被预览列为新增，仍须沿用站点给出的基线。
      if (newPosts.has(documentId) || (changedPosts.has(documentId) && expectedRevisionId !== null)) {
        baselineByDocument.set(documentId, { expectedRevisionId, expectedMetadataDigest });
      }
    }
    return { epoch, baselineByDocument };
  }

  private parsePreviewEntry(entry: unknown): PreviewEntry {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SiteError('INVALID_RESPONSE');
    const { documentId, title, alias } = entry as Record<string, unknown>;
    if (typeof documentId !== 'string' || typeof title !== 'string' || typeof alias !== 'string') {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { documentId, title, alias };
  }

  async submitShare(device: Device, { jobId, form }: PreparedShare,
    options: { previewEpoch?: number; noWithdraw?: boolean; protectionVersion?: number | undefined } = {}) {
    if (options.protectionVersion !== undefined) {
      const raw = form.get('manifest');
      if (typeof raw !== 'string') throw new SiteError('INVALID_MANIFEST');
      form.set('manifest', JSON.stringify({ ...JSON.parse(raw), protectionVersion: options.protectionVersion }));
    }
    const query = new URLSearchParams();
    if (options.previewEpoch !== undefined) query.set('previewEpoch', String(options.previewEpoch));
    // 仅更新/自动更新不撤下清单外的旧文章，撤下仍由作者手动预览确认。
    if (options.noWithdraw) query.set('withdraw', '0');
    const search = query.toString();
    const path = search ? `/api/publish/jobs?${search}` : '/api/publish/jobs';
    // 断网重试沿用同一任务和预览轮次，不能用新轮次重放旧清单。
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await this.request(path, { method: 'POST', body: form,
          headers: { ...this.authorization(device), 'idempotency-key': jobId }, signal: AbortSignal.timeout(120_000) });
        if (data.jobId !== jobId) throw new SiteError('INVALID_RESPONSE');
        return;
      } catch (error) {
        if (attempt >= 2 || !(error instanceof SiteError) || error.code !== 'UNREACHABLE') throw error;
        await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
      }
    }
  }

  /** 重试服务端保留的上传内容；任务不存在或上传已被清理时抛出 NOT_FOUND。 */
  async retryJob(device: Device, jobId: string) {
    if (!uuidPattern.test(jobId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.postAction(`/api/publish/jobs/${jobId}/retry`, device);
    if (data.jobId !== jobId || data.state !== 'queued') throw new SiteError('INVALID_RESPONSE');
  }

  /** 读取当前文档的博客自动更新状态；文档还不是博客文章时返回 null。 */
  async getPostState(device: Device, documentId: string): Promise<PostState | null> {
    if (!documentIdPattern.test(documentId)) return null;
    try {
      const state = this.parsePostState(await this.request(`/api/device/posts/${documentId}`,
        { headers: this.authorization(device) }));
      if (state.documentId !== documentId) throw new SiteError('INVALID_RESPONSE');
      return state;
    } catch (error) {
      if (error instanceof SiteError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }

  /** 作者检查完源笔记后手动恢复自动更新。 */
  async resumeAutoUpdate(device: Device, documentId: string, revisionId?: string): Promise<PostState> {
    if (!documentIdPattern.test(documentId)) throw new SiteError('INVALID_RESPONSE');
    const result = this.parsePostState(await this.request(`/api/device/posts/${documentId}/resume`, {
      method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify({ revisionId }),
    }));
    if (result.documentId !== documentId || result.autoUpdatePaused || (revisionId && result.revisionId !== revisionId)) {
      throw new SiteError('PROTECTION_STALE');
    }
    return result;
  }

  async protection(device: Device, documentId: string, change?: { version: number; paused: boolean }) {
    if (!documentIdPattern.test(documentId)) throw new SiteError('INVALID_RESPONSE');
    const { documentId: id, version, paused } = await this.request('/api/device/protection/' + documentId, {
      headers: { ...this.authorization(device), ...(change && { 'content-type': 'application/json' }) },
      ...(change && { method: 'POST', body: JSON.stringify(change) }),
    });
    if (id !== documentId || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 ||
        typeof paused !== 'boolean' || (change && paused !== change.paused)) throw new SiteError('INVALID_RESPONSE');
    return { paused, version };
  }

  async destinations(device: Device, documentId: string, after?: string) {
    if (!documentIdPattern.test(documentId) || (after && !uuidPattern.test(after))) throw new SiteError('INVALID_RESPONSE');
    const result = await this.request('/api/device/destinations/' + documentId + (after ? '?after=' + after : ''),
      { headers: this.authorization(device) });
    const data = destinationPageSchema.safeParse(result);
    if (!data.success) throw new SiteError('INVALID_RESPONSE');
    const origins = this.shareOrigins(result.shareOrigin);
    const { shares, next, verifiedAt } = data.data;
    if (next && (next !== shares.at(-1)?.publicationId || (after && next <= after))) throw new SiteError('INVALID_RESPONSE');
    return { next, verifiedAt, shares: shares.map(share => {
      if (share.position >= share.memberCount || (share.memberCount === 1 && share.rootDocumentId !== documentId)) {
        throw new SiteError('INVALID_RESPONSE');
      }
      return { ...share, shareUrl: this.parseShareUrl(share.shareUrl, origins, origins[1] ?? this.origin),
        latestFailure: this.parseLatestFailure(share.latestFailure) };
    }) };
  }

  async sharePreview(device: Device, manifest: PublishManifest, index: number, html: string, signal: AbortSignal) {
    const doc = manifest.documents[index];
    if (manifest.kind !== 'share' || !doc) throw new SiteError('INVALID_MANIFEST');
    const { html: body, layoutCss } = await this.request('/api/publish/review/share', {
      method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ doc, html, notebookId: manifest.target.notebookId, collection: manifest.documents.length > 1 }),
    });
    if (typeof body !== 'string' || !body || typeof layoutCss !== 'string' || layoutCss.length > 256 * 1024) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { html: body, layoutCss };
  }
  async checkShare(device: Device, manifest: PublishManifest, html: string, mode: 'link' | 'password', signal?: AbortSignal) {
    const data = await this.request('/api/publish/review?check=' + mode, {
      method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' }, signal: signal ?? null,
      body: JSON.stringify({ manifest, html }),
    });
    const check = shareCheckSchema.safeParse(data);
    if (check.success) return check.data;
    // 旧站忽略查询参数、返回完整预览；只能展示并等待确认，不能当成快捷核对成功。
    const preview = readerReviewSchema.safeParse(data);
    if (!preview.success) throw new SiteError('INVALID_RESPONSE');
    return preview.data;
  }
  async review(device: Device, manifest: PublishManifest, html: string) {
    const review = readerReviewSchema.safeParse(await this.request('/api/publish/review', {
      method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify({ manifest, html }),
    }));
    if (!review.success) throw new SiteError('INVALID_RESPONSE');
    return review.data;
  }

  async reviewImage(device: Device, manifest: PublishManifest, proof: Pick<ReaderReview, 'signature' | 'expiresAt'>,
    hash: string, signal: AbortSignal) {
    const { signature, expiresAt } = proof;
    const digest = sha256.create();
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let mime: string | undefined;
    let size: number | undefined;
    for (let offset = 0; ; offset += REVIEW_IMAGE_CHUNK) {
      const chunk = reviewImageChunk.safeParse(await this.request('/api/publish/review/image', {
        method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' },
        body: JSON.stringify({ manifest, signature, expiresAt, hash, offset }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      }));
      if (!chunk.success) throw new SiteError('INVALID_RESPONSE');
      mime ??= chunk.data.mime;
      size ??= chunk.data.size;
      const bytes = Uint8Array.from(atob(chunk.data.bytes), char => char.charCodeAt(0));
      if (mime !== chunk.data.mime || size !== chunk.data.size || bytes.length !== Math.min(REVIEW_IMAGE_CHUNK, size - offset)) {
        throw new SiteError('INVALID_RESPONSE');
      }
      digest.update(bytes);
      parts.push(bytes);
      if (offset + bytes.length === size) break;
    }
    // 同一文件名可能已换图，只有和线上正文引用的摘要一致才能展示。
    if (bytesToHex(digest.digest()) !== hash) throw new SiteError('INVALID_RESPONSE');
    return new Blob(parts, { type: mime });
  }
  private parsePostState(data: Record<string, unknown>): PostState {
    if (data.blogPaused !== undefined && typeof data.blogPaused !== 'boolean') throw new SiteError('INVALID_RESPONSE');
    const { documentId, alias, status, autoUpdatePaused, publicationId, title, readable } = data;
    if (typeof documentId !== 'string' || !documentIdPattern.test(documentId) || typeof alias !== 'string' ||
      typeof status !== 'string' || typeof autoUpdatePaused !== 'boolean') throw new SiteError('INVALID_RESPONSE');
    // 旧站仍可返回自动更新状态，但缺少可读性时不能推断文章是否在线。
    if (readable === undefined) return { documentId, alias, status, autoUpdatePaused };
    if (typeof readable !== 'boolean' || typeof publicationId !== 'string' || !uuidPattern.test(publicationId) ||
        (title !== null && typeof title !== 'string') || (readable && (status !== 'active' || typeof title !== 'string'))) {
      throw new SiteError('INVALID_RESPONSE');
    }
    const { revisionId, updatedAt } = data;
    return { documentId, alias, status, autoUpdatePaused, publicationId, readable, ...(data.blogPaused && { blogPaused: true }), ...(typeof title === 'string' ? { title } : {}),
      ...(typeof revisionId === 'string' && uuidPattern.test(revisionId) && typeof updatedAt === 'number' &&
          Number.isSafeInteger(updatedAt) ? { revisionId, updatedAt } : {}) };
  }

  async listDocumentShares(device: Device, documentId: string): Promise<DocumentShare[]> {
    if (!documentIdPattern.test(documentId)) throw new SiteError('INVALID_RESPONSE');
    const { shares, shareOrigin, automaticShare } = await this.request(`/api/device/shares/${documentId}`,
      { headers: this.authorization(device) });
    if (!Array.isArray(shares)) throw new SiteError('INVALID_RESPONSE');
    const origins = this.shareOrigins(shareOrigin);
    // 服务端返回站内相对路径；分域时按分享域名还原完整地址。
    const base = origins[1] ?? this.origin;
    return shares.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SiteError('INVALID_RESPONSE');
      const { revisionId, shareUrl, hasDirectory, members, membersComplete, publicationId } = entry as Record<string, unknown>;
      if (typeof revisionId !== 'string' || !uuidPattern.test(revisionId) || typeof hasDirectory !== 'boolean' ||
          (publicationId !== undefined && (typeof publicationId !== 'string' || !uuidPattern.test(publicationId)))) {
        throw new SiteError('INVALID_RESPONSE');
      }
      const link: DocumentShare = { revisionId, shareUrl: this.parseShareUrl(shareUrl, origins, base), hasDirectory,
        ...(typeof publicationId === 'string' ? { publicationId } : {}), ...(automaticShare === true ? { automaticShare } : {}) };
      if (members === undefined && membersComplete === undefined) return link;
      if (!Array.isArray(members) || typeof membersComplete !== 'boolean') throw new SiteError('INVALID_RESPONSE');
      const seen = new Set<string>();
      const parsed = members.flatMap((entry: unknown): ShareMember[] => {
        const { documentId: id, title, treePath, position } = (entry ?? {}) as Record<string, unknown>;
        if (typeof id !== 'string' || !documentIdPattern.test(id) || seen.has(id) || typeof title !== 'string' ||
            (treePath !== null && typeof treePath !== 'string') || typeof position !== 'number' ||
            !Number.isSafeInteger(position) || position < 0) return [];
        seen.add(id);
        return [{ documentId: id, title, treePath, position }];
      });
      return { ...link, members: parsed, membersComplete: membersComplete && parsed.length === members.length && seen.has(documentId) };
    });
  }

  /**
   * 读取确实包含选中文档的在线链接（根直接或目录成员），每条链接各带独立跟随策略。
   * 服务端已过滤过期、撤销、焚毁和成员不完整的记录；这里再核对身份与成员完整性。
   */
  async listRelatedShares(device: Device, documentId: string, publicationId?: string): Promise<WorkflowShare[]> {
    if (!documentIdPattern.test(documentId) || (publicationId && !uuidPattern.test(publicationId))) throw new SiteError('INVALID_RESPONSE');
    const query = publicationId ? '?publicationId=' + publicationId : '';
    const { shares, shareOrigin } = await this.request(`/api/device/related-shares/${documentId}${query}`,
      { headers: this.authorization(device) });
    if (!Array.isArray(shares)) throw new SiteError('INVALID_RESPONSE');
    const origins = this.shareOrigins(shareOrigin);
    const parsed = shares.map((entry: unknown) => this.parseWorkflowShare(entry, origins, documentId));
    if (new Set(parsed.map((s) => s.publicationId.toLowerCase())).size !== parsed.length ||
        new Set(parsed.map((s) => s.shareUrl)).size !== parsed.length) throw new SiteError('INVALID_RESPONSE');
    return parsed;
  }

  /** 显式修改备注名或跟随策略；baseRevisionId 与 version 绑定当前线上版本和策略版本。 */
  async updateShareWorkflow(device: Device, publicationId: string,
    input: ShareWorkflowUpdate): Promise<ShareWorkflowState> {
    if (!uuidPattern.test(publicationId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.request(`/api/device/share-workflows/${publicationId}`, {
      method: 'PATCH', headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify(this.workflowInput(input)),
    });
    const { publicationId: returnedId, revisionId, rootDocumentId, remark, updatedAt, workflow } = data;
    if (returnedId !== publicationId || typeof revisionId !== 'string' || !uuidPattern.test(revisionId) ||
      revisionId.toLowerCase() !== input.baseRevisionId.toLowerCase() ||
      typeof rootDocumentId !== 'string' || !documentIdPattern.test(rootDocumentId) ||
      typeof remark !== 'string' || remark.length > 200 ||
      !Number.isSafeInteger(updatedAt) || (updatedAt as number) < 0) throw new SiteError('INVALID_RESPONSE');
    return { publicationId, revisionId, rootDocumentId, remark, updatedAt: updatedAt as number,
      workflow: this.parseWorkflow(workflow, rootDocumentId) };
  }

  private parseWorkflowShare(entry: unknown, origins: string[], documentId: string): WorkflowShare {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SiteError('INVALID_RESPONSE');
    const { publicationId, revisionId, rootDocumentId, notebookId, rootTitle, remark, updatedAt,
      visibility, shareUrl, hasDirectory, members, membersComplete, workflow, latestFailure } = entry as Record<string, unknown>;
    if (typeof publicationId !== 'string' || !uuidPattern.test(publicationId) ||
      typeof revisionId !== 'string' || !uuidPattern.test(revisionId) ||
      typeof rootDocumentId !== 'string' || !documentIdPattern.test(rootDocumentId) ||
      typeof notebookId !== 'string' || !notebookId || notebookId.length > 128 ||
      typeof rootTitle !== 'string' || typeof remark !== 'string' || remark.length > 200 ||
      !Number.isSafeInteger(updatedAt) || (updatedAt as number) < 0 ||
      !['link', 'public', 'password'].includes(visibility as string) ||
      typeof hasDirectory !== 'boolean' || membersComplete !== true || !Array.isArray(members)) {
      throw new SiteError('INVALID_RESPONSE');
    }
    const seen = new Set<string>();
    const parsed = members.map((value: unknown, position: number): ShareMember => {
      const { documentId: id, title, treePath, position: storedPosition } = (value ?? {}) as Record<string, unknown>;
      if (typeof id !== 'string' || !documentIdPattern.test(id) || seen.has(id) || typeof title !== 'string' ||
        (treePath !== null && (typeof treePath !== 'string' || !treePathPattern.test(treePath) || !treePath.endsWith(`/${id}`))) ||
        storedPosition !== position || hasDirectory !== (treePath !== null)) {
        throw new SiteError('INVALID_RESPONSE');
      }
      seen.add(id);
      return { documentId: id, title, treePath, position };
    });
    // 相关链接必须确实包含选中文档和根文档；否则身份对不上，不能拿来展示或修改。
    if (!seen.has(documentId) || !seen.has(rootDocumentId)) throw new SiteError('INVALID_RESPONSE');
    // 只核对成员路径格式与单篇/目录形态；整本分享允许成员分布在多个顶层目录，不要求都在 root 子树下。
    if (!hasDirectory && parsed.length !== 1) throw new SiteError('INVALID_RESPONSE');
    return {
      publicationId, revisionId, rootDocumentId, notebookId, rootTitle, remark, updatedAt: updatedAt as number,
      visibility: visibility as 'link' | 'public' | 'password',
      shareUrl: this.parseShareUrl(shareUrl, origins, origins[1] ?? this.origin),
      hasDirectory: hasDirectory as boolean, members: parsed, membersComplete: true,
      workflow: this.parseWorkflow(workflow, rootDocumentId),
      // 失败文档可能还没上线（例如追加失败），这里只严格校验身份格式，不要求它已在成员清单里。
      latestFailure: this.parseLatestFailure(latestFailure),
    };
  }

  private parseWorkflow(value: unknown, rootDocumentId: string): ShareWorkflow {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SiteError('INVALID_RESPONSE');
    const { enabled, scope, rootPath, enabledAt, version, excludedIds, baselineIds } = value as Record<string, unknown>;
    if (typeof enabled !== 'boolean' || (scope !== 'tree' && scope !== 'notebook') ||
      (rootPath !== null && (typeof rootPath !== 'string' ||
        (rootPath !== '/' && !treePathPattern.test(rootPath)))) ||
      (enabledAt !== null && (!Number.isSafeInteger(enabledAt) || (enabledAt as number) < 0)) ||
      !Number.isSafeInteger(version) || (version as number) < 0) {
      throw new SiteError('INVALID_RESPONSE');
    }
    const excluded = this.workflowIds(excludedIds, 2_000);
    const baseline = this.workflowIds(baselineIds, 10_000);
    if (enabled) {
      // 开启状态必须带时间、可验证的根路径和包含根文档的基线，缺一项都无法安全自动纳入。
      if (enabledAt === null ||
        (scope === 'tree' && (typeof rootPath !== 'string' || !rootPath.endsWith(`/${rootDocumentId}`))) ||
        (scope === 'notebook' && rootPath !== '/') ||
        !baseline.includes(rootDocumentId) || excluded.includes(rootDocumentId)) {
        throw new SiteError('INVALID_RESPONSE');
      }
    } else if (enabledAt !== null) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { enabled, scope: scope as 'tree' | 'notebook', rootPath: rootPath as string | null,
      enabledAt: enabledAt as number | null,
      version: version as number, excludedIds: excluded, baselineIds: baseline };
  }

  private parseLatestFailure(value: unknown): WorkflowShare['latestFailure'] {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SiteError('INVALID_RESPONSE');
    const { jobId, code, message, occurredAt, documentId } = value as Record<string, unknown>;
    if (typeof jobId !== 'string' || !uuidPattern.test(jobId) ||
      typeof code !== 'string' || !code || code.length > 64 ||
      typeof message !== 'string' || message.length > 500 ||
      !Number.isSafeInteger(occurredAt) || (occurredAt as number) < 0 ||
      // 只有能精确定位到单篇时才接受 documentId；格式不对就拒绝整个响应，不降级猜测。
      (documentId !== undefined && (typeof documentId !== 'string' || !documentIdPattern.test(documentId)))) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { jobId, code, message, occurredAt: occurredAt as number,
      ...(typeof documentId === 'string' ? { documentId } : {}) };
  }

  /** 只发送约定的策略字段；未知字段和格式错误在本地拦下，避免把读者设置混进请求。 */
  private workflowInput(input: ShareWorkflowUpdate) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SiteError('INVALID_RESPONSE');
    const allowed = new Set(['baseRevisionId', 'version', 'remark', 'enabled', 'scope', 'rootPath',
      'excludedIds', 'baselineIds']);
    if (Object.keys(input).some((key) => !allowed.has(key))) throw new SiteError('INVALID_RESPONSE');
    if (typeof input.baseRevisionId !== 'string' || !uuidPattern.test(input.baseRevisionId) ||
      !Number.isSafeInteger(input.version) || input.version < 0) {
      throw new SiteError('INVALID_RESPONSE');
    }
    const body: Record<string, unknown> = { baseRevisionId: input.baseRevisionId, version: input.version };
    if (input.remark !== undefined) {
      if (typeof input.remark !== 'string' || input.remark.length > 200) throw new SiteError('INVALID_RESPONSE');
      body.remark = input.remark;
    }
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new SiteError('INVALID_RESPONSE');
      body.enabled = input.enabled;
    }
    if (input.scope !== undefined) {
      if (input.scope !== 'tree' && input.scope !== 'notebook') throw new SiteError('INVALID_RESPONSE');
      body.scope = input.scope;
    }
    if (input.rootPath !== undefined) {
      if (input.rootPath !== null && (typeof input.rootPath !== 'string' ||
        (input.rootPath !== '/' && !treePathPattern.test(input.rootPath)))) throw new SiteError('INVALID_RESPONSE');
      body.rootPath = input.rootPath;
    }
    if (input.excludedIds !== undefined) body.excludedIds = this.workflowIds(input.excludedIds, 2_000);
    if (input.baselineIds !== undefined) body.baselineIds = this.workflowIds(input.baselineIds, 10_000);
    return body;
  }

  private workflowIds(value: unknown, max: number): string[] {
    if (!Array.isArray(value) || value.length > max) throw new SiteError('INVALID_RESPONSE');
    const seen = new Set<string>();
    return value.map((id: unknown) => {
      if (typeof id !== 'string' || !documentIdPattern.test(id) || seen.has(id)) {
        throw new SiteError('INVALID_RESPONSE');
      }
      seen.add(id);
      return id;
    });
  }

  /**
   * 服务端在分享相关响应里告知独立的分享域名；只额外放行这个来源。
   * 未提供时沿用站点来源，兼容单域名部署。
   */
  private shareOrigins(value: unknown): string[] {
    if (value === undefined) return [this.origin];
    if (typeof value !== 'string' || !isSiteOrigin(value)) throw new SiteError('INVALID_RESPONSE');
    return value === this.origin ? [this.origin] : [this.origin, value];
  }

  private parseShareUrl(value: unknown, origins: string[] = [this.origin], base = this.origin): string {
    const link = typeof value === 'string' ? parseUrl(value, base) : undefined;
    if (!link || !origins.includes(publishOrigin(link)) || !/^\/p\/[\w-]{22}$/.test(link.pathname) ||
        link.username || link.password || link.search || link.hash) throw new SiteError('INVALID_RESPONSE');
    return link.href;
  }

  /** 读取「已发布」列表；active 只看仍可访问的记录，history 含过期、撤销和下线。 */
  async taskTargets(device: Device, tasks: { documentId: string; publicationId: string }[]) {
    const { targets } = await this.request('/api/device/task-targets', { method: 'POST',
      headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify(tasks.map(({ documentId, publicationId }) => ({ documentId, publicationId }))) });
    if (!Array.isArray(targets) || targets.length !== tasks.length) throw new SiteError('INVALID_RESPONSE');
    return targets.map((row, i): { title: string; notebookId: string; remark: string } | null => {
      if (row === null) return null;
      if (row.publicationId !== tasks[i]!.publicationId || typeof row.title !== 'string' ||
          typeof row.remark !== 'string' || !documentIdPattern.test(row.notebookId)) throw new SiteError('INVALID_RESPONSE');
      return { notebookId: row.notebookId, title: row.title, remark: row.remark };
    });
  }
  async listRecords(device: Device, filter: 'active' | 'history' = 'active'): Promise<PublishRecord[]> {
    const { records, shareOrigin } = await this.request(`/api/device/records?filter=${filter}`,
      { headers: this.authorization(device) });
    if (!Array.isArray(records)) throw new SiteError('INVALID_RESPONSE');
    const origins = this.shareOrigins(shareOrigin);
    return records.map((entry) => this.parseRecord(entry, origins));
  }

  async searchRecords(device: Device, input: { filter: 'active' | 'history'; category: string; offset: number; query: string }) {
    try {
      const { records, hasMore, shareOrigin } = await this.request('/api/device/records/search', {
        method: 'POST', headers: { ...this.authorization(device), 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      if (!Array.isArray(records) || records.length > 20 || typeof hasMore !== 'boolean') throw new SiteError('INVALID_RESPONSE');
      const origins = this.shareOrigins(shareOrigin);
      return { records: records.map(entry => this.parseRecord(entry, origins)), hasMore, limited: false };
    } catch (reason) {
      // 旧站只能返回最近的记录。查找时不能把这部分结果冒充全量匹配。
      if (!(reason instanceof SiteError && reason.status === 404 && !input.category && !input.query && !input.offset)) throw reason;
      return { records: await this.listRecords(device, input.filter), hasMore: false, limited: true };
    }
  }
  async recordImpact(device: Device, publicationId: string) {
    if (!uuidPattern.test(publicationId)) throw new SiteError('INVALID_RESPONSE');
    const { count, total, others } = await this.request(`/api/device/records/${publicationId}/impact`,
      { headers: this.authorization(device), signal: AbortSignal.timeout(5_000) });
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 ||
        typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
        !Array.isArray(others) || others.length !== Math.min(total, 5)) throw new SiteError('INVALID_RESPONSE');
    return { count, total, others: others.map(row => {
      if (!row || !uuidPattern.test(row.publicationId) || row.publicationId === publicationId ||
          !['share', 'post'].includes(row.kind) || typeof row.title !== 'string' ||
          typeof row.remark !== 'string' || typeof row.reading !== 'boolean') throw new SiteError('INVALID_RESPONSE');
      return { kind: row.kind as 'share' | 'post', title: row.title as string, remark: row.remark as string,
        reading: row.reading as boolean };
    }) };
  }
  private parseRecord(entry: unknown, shareOrigins: string[]): PublishRecord {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SiteError('INVALID_RESPONSE');
    const { publicationId, kind, documentId, notebookId, title, path, status, updatedAt,
      visibility, hasPassword, expiresAt, burnAfterRead, burnedAt, alias } = entry as Record<string, unknown>;
    const link = typeof path === 'string'
      ? parseUrl(path, kind === 'share' ? shareOrigins[1] ?? this.origin : this.origin) : undefined;
    // 记录地址只可能是本站分享或博客文章；分享域名可以不同于博客主域，博客地址仍只认主域。
    const allowedOrigins = kind === 'share' ? shareOrigins : [this.origin];
    if (typeof publicationId !== 'string' || !uuidPattern.test(publicationId) ||
      (kind !== 'share' && kind !== 'post') || typeof documentId !== 'string' || !documentIdPattern.test(documentId) ||
      typeof notebookId !== 'string' || !notebookId || typeof title !== 'string' ||
      !['active', 'expired', 'revoked', 'burned', 'withdrawn'].includes(status as string) ||
      !Number.isSafeInteger(updatedAt) || (updatedAt as number) < 0 ||
      !link || !allowedOrigins.includes(publishOrigin(link)) || !(
        (kind === 'share' && /^\/p\/[\w-]{22}$/.test(link.pathname)) ||
        (kind === 'post' && /^\/blog\/[^/]+$/.test(link.pathname))) ||
      link.username || link.password || link.search || link.hash) throw new SiteError('INVALID_RESPONSE');
    const record: PublishRecord = { publicationId, kind, documentId, notebookId, title,
      url: link.href, status: status as RecordStatus, updatedAt: updatedAt as number };
    if (kind === 'share') {
      if (!['link', 'public', 'password'].includes(visibility as string) || typeof hasPassword !== 'boolean' ||
        !(expiresAt === null || Number.isSafeInteger(expiresAt)) ||
        (burnAfterRead !== undefined && typeof burnAfterRead !== 'boolean') ||
        (burnedAt !== undefined && burnedAt !== null && !Number.isSafeInteger(burnedAt))) {
        throw new SiteError('INVALID_RESPONSE');
      }
      record.visibility = visibility as 'link' | 'public' | 'password';
      record.hasPassword = hasPassword;
      const remark = (entry as Record<string, unknown>).remark;
      if (typeof remark === 'string' && remark) record.remark = remark;
      record.expiresAt = expiresAt as number | null;
      // 旧站点不返回焚毁字段，按「未开启」处理，插件仍可降级使用。
      record.burnAfterRead = burnAfterRead === true;
      record.burnedAt = (burnedAt as number | null | undefined) ?? null;
    } else if (typeof alias !== 'string' || !alias) throw new SiteError('INVALID_RESPONSE');
    else record.alias = alias;
    return record;
  }

  /** 修改分享的可见性、密码或有效期；密码只在切换为密码分享时提交。 */
  async updateShareSettings(device: Device, publicationId: string,
    input: { visibility: 'link' | 'public' | 'password'; password?: string; expiresAt: number | null;
      burnAfterRead?: boolean }) {
    if (!uuidPattern.test(publicationId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.request(`/api/device/shares/${publicationId}`, {
      method: 'PATCH', headers: { ...this.authorization(device), 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (data.publicationId !== publicationId || (data.status !== 'active' && data.status !== 'expired')) {
      throw new SiteError('INVALID_RESPONSE');
    }
  }

  async revokeShare(device: Device, publicationId: string) {
    await this.shareAction(device, publicationId, 'revoke', 'revoked');
  }

  async restoreShare(device: Device, publicationId: string) {
    await this.shareAction(device, publicationId, 'restore', 'active', 'expired');
  }

  private async shareAction(device: Device, publicationId: string, action: 'revoke' | 'restore', ...statuses: string[]) {
    if (!uuidPattern.test(publicationId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.postAction(`/api/device/shares/${publicationId}/${action}`, device);
    if (data.publicationId !== publicationId || !statuses.includes(data.status as string)) {
      throw new SiteError('INVALID_RESPONSE');
    }
  }

  /** 下线博客文章；服务端同时撤下当前版本并清理检索索引。 */
  async withdrawPost(device: Device, publicationId: string) {
    if (!uuidPattern.test(publicationId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.postAction(`/api/device/posts/${publicationId}/withdraw`, device);
    if (data.publicationId !== publicationId || data.status !== 'withdrawn') throw new SiteError('INVALID_RESPONSE');
  }

  private async readJob(device: Device, jobId: string) {
    if (!uuidPattern.test(jobId)) throw new SiteError('INVALID_RESPONSE');
    const data = await this.request(`/api/publish/jobs/${jobId}`, { headers: this.authorization(device) });
    if (data.jobId !== jobId) throw new SiteError('INVALID_RESPONSE');
    return data;
  }

  async getAutomaticPostJob(device: Device, jobId: string, documentId: string) {
    const { state, posts, errorCode } = await this.readJob(device, jobId);
    if (state === 'queued' || state === 'running') return { state } as const;
    if (state === 'failed') return { state, errorCode: typeof errorCode === 'string' ? errorCode : 'EXPORT_FAILED' } as const;
    // 后台不展示或打开结果链接，只核对任务与单篇文档的身份；内核不支持别名的 Unicode 正则。
    if (state !== 'done' || !Array.isArray(posts) || posts.length !== 1 || posts[0]?.documentId !== documentId) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { state } as const;
  }

  async getJob(device: Device, jobId: string): Promise<JobStatus> {
    const { state, shareUrl, shareOrigin, posts, errorCode, documentCount, unchanged, burnAfterRead } = await this.readJob(device, jobId);
    if (state === 'queued' || state === 'running') return { state };
    if (state === 'failed' || state === 'interrupted') return { state: 'failed', errorCode: typeof errorCode === 'string' ? errorCode : 'EXPORT_FAILED' };
    if (state === 'done' && Array.isArray(posts)) {
      // 地址必须是本站 /blog/<alias>，避免把设备凭据之外的数据当成结果。
      const parsed = posts.map((entry: unknown) => {
        const { documentId, alias, url, hasBody, unchanged } = (entry ?? {}) as Record<string, unknown>;
        const link = typeof url === 'string' ? parseUrl(url, this.origin) : undefined;
        if (typeof documentId !== 'string' || typeof alias !== 'string' || !postAliasSchema.safeParse(alias).success ||
            (hasBody !== undefined && typeof hasBody !== 'boolean') ||
            !link || publishOrigin(link) !== this.origin || link.pathname !== `/blog/${encodeURIComponent(alias)}` ||
            link.username || link.password || link.search || link.hash) throw new SiteError('INVALID_RESPONSE');
        return { documentId, alias, url: link.href, ...(typeof unchanged === 'boolean' ? { unchanged } : {}), ...(typeof hasBody === 'boolean' ? { hasBody } : {}) };
      });
      return { state, posts: parsed };
    }
    if (state === 'done') {
      const origins = this.shareOrigins(shareOrigin);
      if (documentCount !== undefined && documentCount !== null &&
          (typeof documentCount !== 'number' || !Number.isSafeInteger(documentCount) || documentCount < 1)) {
        throw new SiteError('INVALID_RESPONSE');
      }
      return { state, shareUrl: this.parseShareUrl(shareUrl, origins, origins[1] ?? this.origin),
        ...(typeof burnAfterRead === 'boolean' ? { burnAfterRead } : {}),
        ...(typeof unchanged === 'boolean' ? { unchanged } : {}),
        ...(documentCount !== undefined ? { documentCount } : {}) };
    }
    throw new SiteError('INVALID_RESPONSE');
  }

  async permissions(device: Device) {
    const parsed = managementState.safeParse(await this.request('/api/device/management', { headers: this.authorization(device) }));
    if (!parsed.success) throw new SiteError('INVALID_RESPONSE');
    return parsed.data.permissions;
  }

  async applyFor(device: Device, scope: ManagementScope) {
    const { id, token } = await this.request('/api/device/management', { method: 'POST',
      headers: { ...this.authorization(device), 'content-type': 'application/json' }, body: JSON.stringify({ scope }) });
    if (typeof id !== 'string' || !uuidPattern.test(id) || typeof token !== 'string' || !tokenPattern.test(token)) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return { id, token };
  }

  // 管理请求不使用发布凭据。失效时不回退为作者 Cookie，也不自动重放审核、回复等写操作。
  private manage(token: string, path: string, method = 'GET', data?: object) {
    if (!tokenPattern.test(token)) throw new SiteError('AUTH_REQUIRED');
    return this.request(path, { method, headers: { authorization: `Bearer ${token}`,
      ...(data && { 'content-type': 'application/json' }) }, ...(data && { body: JSON.stringify(data) }) });
  }

  async comments(token: string, filter: { status: string; focus?: string; publicationId?: string; documentId?: string }, offset: number) {
    const query = new URLSearchParams({ ...filter, offset: String(offset) });
    const { comments, hasMore, offset: start } = await this.manage(token, '/api/management/comments?' + query);
    const parsed = managedComment.array().max(20).safeParse(comments);
    if (!parsed.success || typeof hasMore !== 'boolean') throw new SiteError('INVALID_RESPONSE');
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) throw new SiteError('INVALID_RESPONSE');
    return { comments: parsed.data, hasMore, offset: start };
  }

  async commentPages(token: string, query: string, offset: number) {
    const params = new URLSearchParams({ query, offset: String(offset) });
    const { publications, hasMore } = await this.manage(token, '/api/management/comment-pages?' + params);
    const parsed = managedPublication.array().max(20).safeParse(publications);
    if (!parsed.success || typeof hasMore !== 'boolean') throw new SiteError('INVALID_RESPONSE');
    return { publications: parsed.data, hasMore };
  }

  async setComments(token: string, publicationId: string, enabled: boolean) {
    const result = await this.manage(token, '/api/comments/settings', 'PATCH', { publicationId, enabled });
    if (result.publicationId !== publicationId || result.enabled !== enabled) throw new SiteError('INVALID_RESPONSE');
  }

  async moderate(token: string, id: string, status: 'approved' | 'hidden' | 'deleted') {
    const result = await this.manage(token, '/api/comments/' + id, 'PATCH', { status });
    if (result.id !== id || result.status !== status) throw new SiteError('INVALID_RESPONSE');
  }

  async restoreThread(token: string, id: string, seq: number) {
    const result = await this.manage(token, '/api/comments/' + id + '/restore', 'POST', { seq });
    if (typeof result.id !== 'string' || !uuidPattern.test(result.id)) throw new SiteError('INVALID_RESPONSE');
  }

  async reply(token: string, id: string, body: string) {
    const result = await this.manage(token, '/api/comments/' + id + '/reply', 'POST', { body });
    if (result.status !== 'approved' || typeof result.id !== 'string' || !uuidPattern.test(result.id)) {
      throw new SiteError('INVALID_RESPONSE');
    }
  }

  async topics(token: string) {
    const result = topicIndex.safeParse(await this.manage(token, '/api/topics'));
    if (!result.success) throw new SiteError('INVALID_RESPONSE');
    return result.data;
  }

  async topicArticles(token: string, root: string, query: string, offset: number, all = false) {
    const params = new URLSearchParams({ root, query, offset: String(offset), ...(all && { all: '1' }) });
    const result = topicCandidates.safeParse(await this.manage(token, '/api/topics/articles?' + params));
    if (!result.success || result.data.articles.length > (all ? 10000 : 20) ||
        (all && result.data.articles.length !== result.data.count) ||
        new Set(result.data.articles.map(entry => entry.id)).size !== result.data.articles.length) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return result.data;
  }

  async editTopic(token: string, id: string | null, save?: { version: number; draft: TopicDraft }) {
    if (id !== null && !uuidPattern.test(id)) throw new SiteError('INVALID_RESPONSE');
    const result = topicEditor.safeParse(save
      ? await this.manage(token, '/api/topics/save', 'POST', { id, ...save })
      : await this.manage(token, '/api/topics/' + id));
    if (!result.success || (id && id !== result.data.id) || (save && result.data.version !== save.version + 1)) {
      throw new SiteError('INVALID_RESPONSE');
    }
    return result.data;
  }

  async previewTopic(token: string, id: string) {
    if (!uuidPattern.test(id)) throw new SiteError('INVALID_RESPONSE');
    const result = topicPreview.safeParse(await this.manage(token, '/api/topics/' + id + '/preview'));
    if (!result.success || !result.data.proof) throw new SiteError('INVALID_RESPONSE');
    return result.data;
  }

  async publishTopic(token: string, id: string, version: number, proof: string | null) {
    if (!uuidPattern.test(id)) throw new SiteError('INVALID_RESPONSE');
    const result = await this.manage(token, '/api/topics/' + id + (proof === null ? '/hide' : '/publish'),
      'POST', proof === null ? { version } : { version, proof });
    if (result.id !== id || result.version !== version + 1) throw new SiteError('INVALID_RESPONSE');
  }

  async recommendations(token: string, query: string, offset: number, invalid: boolean) {
    const result = recommendationList.safeParse(await this.manage(token, '/api/topics/links', 'POST', { query, offset, invalid }));
    if (!result.success) throw new SiteError('INVALID_RESPONSE');
    return result.data;
  }

  async recommend(token: string, id: string, previous: TopicTarget, target: TopicTarget) {
    const result = await this.manage(token, '/api/topics/recommend', 'POST', { id, previous, target });
    if (result.id !== id || JSON.stringify(result.target) !== JSON.stringify(target)) throw new SiteError('INVALID_RESPONSE');
  }
  async statistics(token: string, days: number, offset: number, publicationId?: string) {
    const query = new URLSearchParams({ days: String(days), offset: String(offset) });
    if (publicationId) query.set('publicationId', publicationId);
    const result = visitStatistics.safeParse(await this.manage(token, '/api/stats?' + query));
    if (!result.success) throw new SiteError('INVALID_RESPONSE');
    return result.data;
  }
  private authorization(device: Device) { return { authorization: `Bearer ${device.deviceToken}` }; }
  /**
   * 无请求体的动作用空 JSON 占位：思源转发默认声明 application/json，
   * 空体会被站点的 JSON 解析器按 400 拒绝。
   */
  private postAction(path: string, device: Device) {
    return this.request(path, { method: 'POST',
      headers: { ...this.authorization(device), 'content-type': 'application/json' }, body: '{}' });
  }

  private json(path: string, body: object) {
    return this.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  private async request(path: string, options: RequestInit) {
    let response: Awaited<ReturnType<PublishTransport>>;
    try {
      // 设备凭据仅交给绑定站点，不携带思源或作者会话，也不跟随跳转。
      response = await this.transport(this.origin + path, {
        ...options, credentials: 'omit', redirect: 'error', signal: options.signal ?? AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // 内核已给出的安全分类不能被改写成“站点不可达”；未知异常也不回显原文。
      if (error instanceof PluginMessageError) {
        if (error instanceof SiteError) throw error;
        // 本机已知超限和安全拒绝不会因重传变好，不把它们归入断网重试。
        const terminal = ['errorSiyuanProxyUploadTooLarge', 'errorDesktopUploadInvalid', 'errorDesktopUploadRedirect',
          'errorDesktopUploadResponseTooLarge', 'errorDesktopUploadTls'].includes(error.key);
        throw new SiteError(terminal ? 'INVALID_RESPONSE' : 'UNREACHABLE', error.status, error);
      }
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new SiteError('UNREACHABLE', undefined, pluginError('errorSiteTimeout', '等待发布站响应超时。'));
      }
      throw new SiteError('UNREACHABLE');
    }
    const envelope = await response.json().catch(() => null) as { code?: unknown; data?: unknown } | null;
    if (!response.ok && typeof envelope?.code === 'string') {
      throw new SiteError(envelope.code, response.status);
    }
    // 反代返回的 413 也代表上传超限，即使它的响应不含站点 JSON。
    if (response.status === 413) throw new SiteError('UPLOAD_TOO_LARGE', response.status);
    if (!response.ok || envelope?.code !== 0 || !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
      throw new SiteError('INVALID_RESPONSE', response.status);
    }
    return envelope.data as Record<string, unknown>;
  }
}
