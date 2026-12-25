import { Dialog, getActiveEditor, getFrontend, Plugin, showMessage, type IMenu } from 'siyuan';
import { MAX_PUBLISH_FILES, SHARE_SOURCE_MIB, postAliasSchema, shareAccessInputSchema, type ShareAccessInput, type PublishManifest } from '@siyuan-publish/shared';
import { blogRootConfirmUrl, docTreeTarget, resolveBlogRootSource, resolvePublishRoot, type DocTreeTarget } from './blog-root.js';
import { autoShareFlags, autoSharesFile, autoShareStatusFile, readAutoShares, setAutoShareFlags, type AutoShareEntry } from './auto-share.js';
import { reviewBlogTree } from './blog-scan.js';
import { readDraft, setDraft } from './blog-draft.js';
import { fetchBlogSiblingOrder, fetchBlogTree, fetchDrafts, scanBlogTree } from './blog-tree.js';
import { hasBlogBody, preparePostBatch, prepareShareBatch, selectChangedSources, type PreparedShare } from './publish.js';
import { DeviceSession } from './session.js';
import { readShareStatus } from './background-status.js';
import { changelog, changelogReadKey, newEntries, type ChangelogEntry } from './changelog.js';
import { documentHomeMarkup, loadDocumentHome, type AutomaticState, type DocumentInspection, type IndicatorState } from './document-home.js';
import { renderTasks, showSharePreview } from './review-panel.js';
import { manage, pager, showInbox, showSiteSummary, showStatistics, type Inbox } from './management.js';
import { showTopics } from './topics.js';
import { updateHomeShare } from './home-share-update.js';
import { createWorkflowSettings } from './share-workflow-settings.js';
import { verifyLocalBackground } from './background-verify.js';
import { PublishSite, SiteError, type Device, type DocumentShare, type Pairing, type PublishRecord,
  type WorkflowShare } from './site.js';
import { exportSelectedShareDocuments, exportShareDocuments, previewShareDocuments } from './siyuan-document.js';
import { appendDynamicPreview } from './dynamic-preview.js';
import type { SourceDocument } from './siyuan-document.js';
import { buildSharePickerRows, filterSharePickerRows, reconcileSharePicker, setSharePickerBranch,
  setSharePickerDocument, sharePickerCounts, sharePickerExcludedIds, sharePickerRowState,
  type SharePickerConflict, type SharePickerMember, type SharePickerRow } from './share-picker.js';
import { createSiyuanTransport } from './siyuan-transport.js';
import './index.css';
import { formatMessage, type MessageKey } from './i18n.js';
import { PluginMessageError, errorText as localizedErrorText } from './message-error.js';

const labelKey = 'publish-current-document';
// esbuild 构建时注入默认站点；测试环境没有该常量时回退为空字符串。
declare const __DEFAULT_SITE__: string;
const defaultSite = typeof __DEFAULT_SITE__ === 'string' ? __DEFAULT_SITE__ : '';
// 版本号由构建注入，保证更新提示比对的是包里的真实版本；测试环境没有该常量时回退为空。
declare const __PLUGIN_VERSION__: string;
const pluginVersion = typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : '';
// 思源桌面端每次启动可能换本地端口，localStorage 按地址隔离会让设备绑定每次丢失；
// Cookie 只按主机区分，作为跨端口的兜底存储（不随工作区同步到其他设备）。
const deviceCookieName = 'siyuan-publish-device-v1';
// 思源升级插件后可能仍缓存旧样式表；勾选框用内联尺寸保证一定可见。
const checkboxStyle = 'inline-size:14px;block-size:14px;min-inline-size:14px;min-block-size:14px;margin:0;flex:none;appearance:auto;-webkit-appearance:auto';
const deviceCookie: Pick<Storage, 'getItem' | 'setItem'> | undefined = typeof document === 'undefined' ? undefined : {
  getItem: () => {
    for (const part of document.cookie.split(';')) {
      const [name, ...value] = part.trim().split('=');
      if (name === deviceCookieName) return decodeURIComponent(value.join('='));
    }
    return null;
  },
  setItem: (_key, value) => {
    // 不设 Secure：浏览器端可能仍以 http 访问本地内核；SameSite=Strict 限制跨站携带。
    document.cookie = `${deviceCookieName}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Strict`;
  },
};
// 文章地址按文档存在本机：它是作者的发布意图，不随思源工作区同步到其他设备。
const aliasStorageKey = (documentId: string) => `siyuan-publish:alias:v1:${documentId}`;
const takeoverEpochKey = (deviceId: string) => `siyuan-publish:takeover-epoch:${deviceId}`;
type ReviewedShare = PreparedShare & { manifest: PublishManifest; previewEpoch: number };
// 自动更新的目录清单由内核读取；只记录站点、设备和目录，不保存设备令牌。
// 旧版本把开关存在浏览器本机，升级时按同一前缀迁移一次。
const autoRootsFile = 'background-roots.json';
const legacyAutoUpdatePrefix = 'siyuan-publish:auto-update:v1:';
// 面板按钮共用同一套内置图标；只引用图标集里现存的 symbol，缺名会渲染成空白。
const buttonIcon = (name: string) => `<svg class="syp-button-icon" aria-hidden="true"><use xlink:href="#${name}"></use></svg>`;
// 改按钮文字时先取出图标，写完再放回最前，避免 textContent 把图标一起清掉。
const setButtonLabel = (button: HTMLElement, text: string) => {
  const icon = button.querySelector('.syp-button-icon');
  button.textContent = text;
  if (icon) button.prepend(icon);
};
const markup = (t: (key: MessageKey, params?: Record<string, string | number>) => string) => `<div class="syp-dialog" style="grid-template-columns:minmax(0,1fr);max-height:calc(85vh - 48px);overflow:auto;overflow-wrap:anywhere;box-sizing:border-box">
  <section class="syp-connection" data-connection aria-label="${t('publishSettings')}">
    <form class="syp-row" data-field="settings">
      <label for="syp-site">${t('siteAddress')}</label>
      <input id="syp-site" class="b3-text-field" type="text" inputmode="url" placeholder="https://share.example.com" autocomplete="off" required>
      <div class="syp-actions">
        <button class="b3-button b3-button--text" type="submit">${buttonIcon('iconSave')}${t('saveAddress')}</button>
        <button class="b3-button b3-button--outline" data-test-connection type="button">${buttonIcon('iconCloud')}${t('testConnection')}</button>
      </div>
    </form>
    <p class="syp-status" data-connection-status role="status"></p>
    <button type="button" class="b3-button b3-button--outline" data-setup hidden>${t('statusFinishSetup')}</button>
    <button class="b3-button b3-button--text" data-blog-navigation type="button">${buttonIcon('iconRoute')}${t('manageBlogNavigation')}</button>
    <p>${t('blogNavigationHint')}</p>
    <div class="syp-row"><span>${t('thisDevice')}</span><span data-device role="status"></span>
      <button class="b3-button b3-button--outline" data-bind type="button">${buttonIcon('iconKey')}${t('getPairingCode')}</button></div>
    <div class="syp-section" data-pairing hidden>
      <div>${t('pairingCode')} <code data-code></code></div>
      <div>${t('pairingInstructions')}</div>
      <a data-verify target="_blank" rel="noopener noreferrer">${t('openConfirmation')}</a>
    </div>
  </section>
  <section class="syp-picker" data-picker hidden aria-label="${t('shareAddMembers')}">
    <div class="syp-picker-head">
      <div class="syp-picker-heading">
        <p class="syp-document" data-picker-title>${t('sharePickerTitle')}</p>
        <p class="syp-share-hint" data-picker-link></p>
      </div>
      <button class="b3-button b3-button--text" data-picker-back type="button">${buttonIcon('iconBack')}${t('sharePickerExit')}</button>
    </div>
    <div class="syp-picker-tools" data-picker-tools>
      <label class="syp-picker-search" for="syp-picker-search">${t('sharePickerSearch')}
        <input id="syp-picker-search" class="b3-text-field" type="search" data-picker-search
          placeholder="${t('sharePickerSearchPlaceholder')}" autocomplete="off" spellcheck="false">
      </label>
      <label class="syp-check-row" for="syp-picker-changes">
        <input id="syp-picker-changes" type="checkbox" data-picker-changes style="${checkboxStyle}">
        ${t('sharePickerChangesOnly')}
      </label>
      <button class="b3-button b3-button--outline" data-picker-reload type="button" hidden>${buttonIcon('iconRefresh')}${t('sharePickerRetry')}</button>
    </div>
    <p class="syp-share-hint" data-picker-status role="status" aria-live="polite"></p>
    <p class="syp-share-hint syp-picker-policy" data-picker-policy hidden></p>
    <ul class="syp-share-tree syp-picker-tree" data-picker-list aria-label="${t('sharePickerTitle')}"
      tabindex="0" aria-multiselectable="true"></ul>
    <div class="syp-preview" data-picker-dynamic></div>
    <button class="b3-button b3-button--outline" data-picker-reader type="button" hidden>${t('reviewAfter')}</button>
    <div class="syp-picker-footer">
      <p class="syp-share-hint" data-picker-summary></p>
      <p class="syp-picker-count" data-picker-count role="status" aria-live="polite"></p>
      <div class="syp-actions">
        <button class="b3-button b3-button--outline" data-picker-cancel type="button">${buttonIcon('iconClose')}${t('cancel')}</button>
        <button class="b3-button" data-picker-action type="button">${buttonIcon('iconPreview')}${t('sharePickerReviewChanges')}</button>
      </div>
    </div>
  </section>
  <div class="syp-section" data-publish-form>
    <p class="syp-document" data-title hidden></p>
    <p data-document></p>
    <div class="syp-share-grid" data-share-fields hidden>
      <div class="syp-share-settings">
        <label for="syp-share-target" data-share-target-label hidden>${t('shareTarget')}</label>
        <select id="syp-share-target" class="b3-select" hidden></select>
        <p class="syp-share-hint" data-share-lookup role="status" hidden></p>
        <button class="b3-button b3-button--outline" data-share-reload type="button" hidden>${buttonIcon('iconRefresh')}${t('retryShareLookup')}</button>
        <fieldset class="syp-share-scope" data-share-new-scope>
          <legend>${t('shareScope')}</legend>
          <label><input type="radio" name="syp-scope" value="doc" checked>${t('shareScopeDoc')}</label>
          <label><input type="radio" name="syp-scope" value="tree">${t('shareScopeTree')}</label>
          <label><input type="radio" name="syp-scope" value="notebook">${t('shareScopeNotebook')}</label>
          <p class="syp-share-hint">${t('shareBatchLimit', { files: MAX_PUBLISH_FILES, size: SHARE_SOURCE_MIB })}</p>
        </fieldset>
        <p class="syp-share-hint" data-share-access-kept hidden>${t('shareAccessKept')}</p>
        <fieldset class="syp-share-group" data-share-auto-group hidden>
          <legend>${t('shareAutoGroupTitle')}</legend>
          <label data-share-auto-row hidden><input type="checkbox" data-share-auto style="${checkboxStyle}">${t('shareAutoUpdate')}</label>
          <p class="syp-share-hint" data-share-auto-status role="status" hidden></p>
          <details class="syp-config-help" data-config-help hidden>
            <summary data-config-summary>${t('configHelpTitle')}</summary>
            <p>${t('configHelpSteps')}</p>
            <button class="b3-button b3-button--outline" data-copy-background type="button" hidden>${buttonIcon('iconCopy')}${t('copyBackgroundConfig')}</button>
            <button class="b3-button b3-button--outline" data-verify-background type="button">${buttonIcon('iconShieldCheck')}${t('homeVerify')}</button>
            <p data-verify-result role="status"></p>
          </details>
        </fieldset>
        <fieldset class="syp-share-group" data-share-access-group>
          <legend>${t('shareAccessGroupTitle')}</legend>
          <p class="syp-share-hint" data-share-members-incomplete hidden>${t('shareMembersIncomplete')}</p>
          <button class="b3-button b3-button--outline" data-share-add type="button" hidden>${buttonIcon('iconUsers')}${t('shareAddMembers')}</button>
          <label for="syp-visibility" data-share-access>${t('shareVisibility')}</label>
          <select id="syp-visibility" class="b3-select" data-share-access>
            <option value="link">${t('shareVisibilityLinkOption')}</option>
            <option value="public">${t('shareVisibilityPublicOption')}</option>
            <option value="password">${t('shareVisibilityPasswordOption')}</option>
          </select>
          <label data-password-row hidden>${t('sharePassword')}
            <input id="syp-password" class="b3-text-field" type="password" maxlength="128" autocomplete="new-password">
          </label>
          <label for="syp-expiry" data-share-access>${t('shareExpiry')}</label>
          <select id="syp-expiry" class="b3-select" data-share-access>
            <option value="never">${t('shareExpiryNever')}</option>
            <option value="1"></option><option value="7"></option><option value="30"></option>
            <option value="custom">${t('shareExpiryCustom')}</option>
          </select>
          <label data-expiry-row hidden>${t('shareExpiryLocalTime')}
            <input id="syp-expiry-date" class="b3-text-field" type="datetime-local">
          </label>
          <label class="syp-check-row" for="syp-burn" data-share-access>
            <input id="syp-burn" type="checkbox" data-share-access style="${checkboxStyle}">
            ${t('shareBurnAfterRead')}
          </label>
          <p class="syp-share-hint syp-burn-hint" data-share-access>${t('shareBurnWarn')}</p>
        </fieldset>
      </div>
      <section class="syp-share-directory" aria-label="${t('shareDirectory')}">
        <h3 data-share-preview-title>${t('shareDirectory')}</h3>
        <p data-share-count role="status"></p>
        <ul class="syp-share-tree" data-share-list aria-label="${t('shareDirectory')}" tabindex="0"></ul>
        <button class="b3-button b3-button--outline" data-share-reader type="button" hidden>${buttonIcon('iconPreview')}${t('reviewAfter')}</button>
        <p class="syp-share-hint" data-reader-hint hidden>${t('sharePreviewHint')}</p>
        <p class="syp-share-hint">${t('shareReviewDescription')}</p>
      </section>
    </div>
    <details data-blog-settings hidden>
      <summary>${t('blogDocumentSettings')}</summary>
      <form class="syp-row" data-alias-row hidden>
        <label for="syp-alias">${t('articleAddress')}</label>
        <input id="syp-alias" class="b3-text-field" type="text" placeholder="${t('articleAddressPlaceholder')}" autocomplete="off" spellcheck="false">
      </form>
      <p class="syp-status" data-alias-hint hidden>${t('articleAddressHint')}</p>
      <div class="syp-row" data-autoupdate hidden>
        <span>${t('autoUpdate')}</span><span data-autoupdate-text></span>
        <button class="b3-button b3-button--outline" data-resume type="button">${buttonIcon('iconRefresh')}${t('resumeAutoUpdate')}</button>
      </div>
    </details>
    <div class="syp-actions">
      <button class="b3-button b3-button--text" data-close type="button">${buttonIcon('iconClose')}${t('cancel')}</button>
      <button class="b3-button b3-button--text" data-share-back type="button" hidden>${buttonIcon('iconBack')}${t('shareBackToMembers')}</button>
      <button class="b3-button b3-button--text" data-reset type="button" hidden>${buttonIcon('iconTrashcan')}${t('clearTask')}</button>
      <button class="b3-button b3-button--outline" data-resend type="button" hidden>${buttonIcon('iconUpload')}${t('retryUpload')}</button>
      <button class="b3-button" data-action type="button">${buttonIcon('iconPublish')}${t('publishAndCreateLink')}</button>
    </div>
    <p class="syp-share-hint" data-action-hint role="status" hidden></p>
  </div>
  <p class="syp-status" data-status role="status" aria-live="polite"></p>
  <section class="syp-result" data-result hidden>
    <p class="syp-document" data-result-title></p>
    <p data-result-count></p>
    <p data-result-auto role="status" hidden></p>
    <label for="syp-link">${t('shareLink')}</label>
    <input id="syp-link" class="b3-text-field" readonly>
    <div class="syp-actions">
      <button class="b3-button b3-button--outline" data-copy type="button">${buttonIcon('iconCopy')}${t('copyLink')}</button>
      <button class="b3-button b3-button--outline" data-copy-password type="button" hidden>${buttonIcon('iconCopy')}${t('shareCopyPassword')}</button>
      <button class="b3-button b3-button--outline" data-result-open type="button">${buttonIcon('iconOpenWindow')}${t('shareOpenLink')}</button>
      <button class="b3-button" data-result-done type="button">${buttonIcon('iconCheck')}${t('completeAction')}</button>
    </div>
  </section>
</div>`;

type DocumentTarget = { id: string; notebookId: string; title: string };
type PublishHomeAction = 'share' | 'blog' | 'published' | 'status';
function documentTarget(editor: NonNullable<ReturnType<typeof getActiveEditor>>['protyle'] | undefined, untitledTitle: string): DocumentTarget | undefined {
  if (!editor) return;
  const { block, notebookId, title } = editor;
  if (!block.rootID || !notebookId) return;
  // 移动端不在编辑器内渲染标题输入节点，统一通过标题对象读取摘要。
  return { id: block.rootID, notebookId, title: title?.getText().trim() || untitledTitle };
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default class SiyuanPublish extends Plugin {
  private topBar: HTMLElement | undefined;
  private indicatorRequest = 0;
  private readonly automaticInspections = new WeakMap<Device, Map<string, DocumentInspection>>();

  private indicate(documentId: string, message: string, state: IndicatorState) {
    if (!this.topBar || getActiveEditor()?.protyle.block.rootID !== documentId) return false;
    this.topBar.setAttribute('aria-label', this.t(labelKey) + ' · ' + message);
    this.topBar.title = message;
    this.topBar.dataset.protection = state;
    return true;
  }

  private clearIndicator() {
    if (!this.topBar) return;
    this.topBar.setAttribute('aria-label', this.t(labelKey));
    this.topBar.title = this.t(labelKey);
    this.topBar.dataset.protection = 'fixed';
  }

  private automaticFor(target: DocumentTarget, site: PublishSite, device: Device, refresh = false): DocumentInspection {
    const key = `${site.origin}\0${target.notebookId}\0${target.id}`;
    const cache = this.automaticInspections.get(device) ?? new Map<string, DocumentInspection>();
    this.automaticInspections.set(device, cache);
    const pending = refresh ? undefined : cache.get(key);
    if (pending) return pending;
    let blogState: ReturnType<PublishSite['getPostState']> | undefined;
    const reads = {
      protection: site.protection(device, target.id),
      destinations: site.destinations(device, target.id),
      blogState: () => blogState ??= site.getPostState(device, target.id),
    };
    const inspection = { ...reads, automatic: this.readAutomaticFor(target, site, device, reads) };
    cache.set(key, inspection);
    const forget = () => { if (cache.get(key) === inspection) cache.delete(key); };
    // 首页可能仍在等待博客详情，已开始的查询全部结束后再清除缓存。
    void inspection.automatic.then(() => blogState, () => blogState).then(forget, forget);
    return inspection;
  }

  private async readAutomaticFor(target: DocumentTarget, site: PublishSite, device: Device,
    reads: Omit<DocumentInspection, 'automatic'>): Promise<AutomaticState> {
    const unknown = new Set<MessageKey>();
    const [deviceResult, storedResult, protection, destinations] = await Promise.allSettled([
      site.getDevice(device), this.loadData(autoSharesFile), reads.protection, reads.destinations,
    ]);
    const shares = new Set<string>();
    if (storedResult.status === 'fulfilled' && Array.isArray(storedResult.value)) {
      readAutoShares(storedResult.value, site.origin, device.deviceId).filter(entry => autoShareFlags(entry).body)
        .forEach(entry => shares.add(entry.publicationId));
    } else unknown.add('reviewUnknownShareSettings');
    if (protection.status === 'rejected') unknown.add('reviewUnknownProtection');
    if (destinations.status === 'rejected') unknown.add('reviewUnknownDestinations');

    let blog = false;
    let blogState: AutomaticState['blogState'];
    if (deviceResult.status === 'rejected') {
      unknown.add('reviewUnknownSite');
      unknown.add('reviewUnknownBlogDevice');
    } else {
      const info = deviceResult.value;
      if (info.otherAuthorizedDevices !== false) unknown.add('reviewUnknownOtherDevices');
      // 分享配置按设备独立；博客则必须是站点指定设备，不能拿当前设备资格代替全站状态。
      const postDevice = info.autoPublish ? 'current' : info.autoPostDevice;
      if (postDevice === 'current') {
        try {
          const [roots, source] = await Promise.all([this.loadData(autoRootsFile),
            resolvePublishRoot({ kind: 'doc', id: target.id, notebookId: target.notebookId }, this.transport)]);
          if (!Array.isArray(roots)) throw new SiteError('INVALID_RESPONSE');
          blog = roots.some(entry => entry?.origin === site.origin && entry.deviceId === device.deviceId &&
            entry.notebookId === target.notebookId && (entry.path === '/' || source.path === entry.path ||
              source.path.startsWith(entry.path + '/')));
        } catch { unknown.add('reviewUnknownBlogDevice'); }
      } else if (postDevice !== null) unknown.add('reviewUnknownBlogDevice');
    }
    if (blog) {
      [blogState] = await Promise.allSettled([reads.blogState()]);
      if (blogState.status === 'rejected') unknown.add('reviewUnknownBlogState');
    }
    return { shares, blog, unknown: [...unknown], protection, destinations, ...(blogState && { blogState }) };
  }

  private readonly refreshIndicator = async () => {
    const request = ++this.indicatorRequest;
    const target = documentTarget(getActiveEditor()?.protyle, this.t('currentDocument'));
    const { device, origin } = this.session.current;
    this.clearIndicator();
    if (!target || !device || !origin || !this.topBar) return;
    const site = new PublishSite(origin, this.transport);
    this.indicate(target.id, this.t('reviewAutoChecking'), 'checking');
    let automatic: AutomaticState | undefined;
    const uncertainty = new Set<MessageKey>();
    try { automatic = await this.automaticFor(target, site, device).automatic; }
    catch { uncertainty.add('reviewUnknownSite'); }
    if (request !== this.indicatorRequest) return;
    automatic?.unknown.forEach(reason => uncertainty.add(reason));
    if (automatic?.protection.status === 'fulfilled' && automatic.protection.value.paused) {
      this.indicate(target.id, this.t('reviewPaused'), 'paused');
      return;
    }

    const names: string[] = [];
    if (automatic?.destinations.status === 'fulfilled') {
      const page = automatic.destinations.value;
      names.push(...page.shares.filter(item => !item.historyPaused && automatic.shares.has(item.publicationId))
        .map(item => item.remark || item.rootTitle));
      const visible = new Set(page.shares.map(item => item.publicationId));
      if (page.next && [...automatic.shares].some(id => !visible.has(id))) {
        names.push(this.t('reviewConfiguredShare'));
        uncertainty.add('reviewUnknownDestinations');
      }
    } else {
      uncertainty.add('reviewUnknownDestinations');
      if (automatic?.shares.size) names.push(this.t('reviewConfiguredShare'));
    }
    if (automatic?.blog) {
      if (automatic.blogState?.status === 'fulfilled') {
        const post = automatic.blogState.value;
        if (!post?.blogPaused && !post?.autoUpdatePaused) names.push(this.t('reviewPublic'));
      } else {
        names.push(this.t('reviewPublic'));
        uncertainty.add('reviewUnknownBlogState');
      }
    }
    if (request !== this.indicatorRequest) return;
    if (!automatic || automatic.protection.status === 'rejected') uncertainty.add('reviewUnknownProtection');
    const uniqueNames = [...new Set(names)];
    const reason = [...uncertainty].map(key => this.t(key)).join('、');
    const state: IndicatorState = uniqueNames.length ? 'automatic' : uncertainty.size ? 'unknown' : 'fixed';
    const message = uniqueNames.length && uncertainty.size
      ? this.t('reviewAutomaticPartial', { names: uniqueNames.join('、'), reason })
      : uniqueNames.length ? this.t('reviewAutomatic', { names: uniqueNames.join('、') })
        : uncertainty.size ? this.t('reviewUnknownWithReason', { reason }) : this.t('reviewFixed');
    this.indicate(target.id, message, state);
  };
  private dialog: Dialog | undefined;
  private takeoverDialog: Dialog | undefined;
  private draftDialog: Dialog | undefined;
  private workflowDialog: Dialog | undefined;
  private backgroundCheck: { origin: string; deviceId: string; result: Awaited<ReturnType<typeof verifyLocalBackground>> } | undefined;
  // 浏览器本机存储不走思源工作区同步，每台设备仍需独立授权；Cookie 兜底应对桌面端端口变化。
  private readonly session = new DeviceSession({
    getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value),
  }, 'siyuan-publish:device:v1', defaultSite, deviceCookie);
  private readonly transport = createSiyuanTransport(fetch, undefined, getFrontend());
  private pending: ReviewedShare | undefined;
  // 发布完成前还没有 publicationId；意愿随任务保留，关闭再打开面板也不能串到别的链接。
  private pendingShareAuto: (Omit<AutoShareEntry, 'publicationId'> & { jobId: string }) | undefined;
  private checkedOrigin: string | undefined;
  private pairing: (Pairing & { origin: string; state: Awaited<ReturnType<PublishSite['pairingStatus']>>; received?: Device }) | undefined;
  private busy = false;
  private blogBusy = false;

  private t(key: MessageKey, params?: Record<string, string | number>): string {
    return formatMessage(this.i18n, key, params);
  }

  private errorText(error: unknown): string {
    return localizedErrorText(error, this.i18n);
  }

  onload() {
    this.topBar = this.addTopBar({ id: 'siyuan-publish', title: this.t(labelKey), icon: 'iconPublish',
      callback: () => this.openForCurrentDocument(), position: 'right' });
    this.topBar?.classList.add('syp-top-publish');
    const stateIcon = document.createElement('span');
    stateIcon.className = 'syp-top-publish-state';
    stateIcon.setAttribute('aria-hidden', 'true');
    stateIcon.innerHTML = `<svg data-state="automatic" viewBox="0 0 24 24"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 7.6A7 7 0 0 1 18.4 7L20 12M4 12l1.6 4.4A7 7 0 0 0 18.4 16"/></svg><svg data-state="unknown" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.6 9a2.5 2.5 0 1 1 4.2 1.8c-1.1.9-1.8 1.2-1.8 2.7M12 17.5h.01"/></svg>`;
    this.topBar?.append(stateIcon);
    this.clearIndicator();
    this.eventBus.on('switch-protyle', this.refreshIndicator);
    this.eventBus.on('loaded-protyle-static', this.refreshIndicator);
    void this.refreshIndicator();
    // 顶栏和命令面板都带入当前文档，设置面板从首页另行进入。
    // 显式使用当前语言的命令名称，让宿主菜单与命令面板共用同一份文案。
    this.addCommand({ langKey: labelKey, langText: this.t(labelKey), callback: (context) => {
      this.openHome(documentTarget(context?.protyle ?? getActiveEditor()?.protyle, this.t('currentDocument')));
    } });
    this.addCommand({ langKey: 'reviewCenter', langText: this.t('reviewCenter'), callback: () => void this.openStatus() });
    // 旧版本的自动更新开关存在浏览器本机，升级后搬到内核读取的目录清单。
    void this.migrateAutoUpdate();
    // 文档树右键是博客日常入口；事件可能由思源多次触发，回调必须可重入。
    this.eventBus.on('open-menu-doctree', (event) => {
      const target = docTreeTarget(event.detail);
      if (!target) return;
      const menu = event.detail.menu;
      const closeAndRun = (action: () => void) => () => {
        window.siyuan.menus?.menu.remove();
        action();
        // 已收起菜单，返回 true 跳过宿主回调后的自动关闭。
        return true;
      };
      if (target.kind === 'doc') {
        menu.addItem({ label: this.t('shareAndPublish'), icon: 'iconForward',
          click: closeAndRun(() => this.shareFromTree(target)) });
      }
      const blogItems: IMenu[] = [
        { label: this.t('publishBlogTree'), icon: 'iconUpload', click: closeAndRun(() => this.openBlogFromTree(target)) },
        { label: this.t('updateBlog'), icon: 'iconRefresh', click: closeAndRun(() => void this.publishTree(target, 'update')) },
        { type: 'separator' },
        { label: this.t('setBlogRoot'), icon: 'iconFile', click: closeAndRun(() => void this.addBlogRoot(target)) },
      ];
      if (!getFrontend().includes('mobile')) {
        let autoItem: HTMLElement | undefined;
        blogItems.push({ label: this.t('enableAutoUpdate'), icon: 'iconClock',
          bind: (element: HTMLElement) => { autoItem = element; },
          click: closeAndRun(() => void this.toggleAutoUpdate(target)) });
        void this.readAutoUpdate(target).then((enabled) => {
          const label = autoItem?.querySelector('.b3-menu__label');
          if (label) label.textContent = this.t(enabled ? 'disableAutoUpdate' : 'enableAutoUpdate');
        }).catch(() => {});
      }
      if (target.kind === 'doc') {
        // 同步建项，异步回填草稿状态，重试期间保持菜单可用。
        let draft: boolean | undefined;
        let item: HTMLElement | undefined;
        const updateItem = (labelKey: MessageKey, disabled: boolean) => {
          if (!item) return;
          const label = item.querySelector('.b3-menu__label');
          if (label) label.textContent = this.t(labelKey);
          if (disabled) item.setAttribute('disabled', '');
          else item.removeAttribute('disabled');
        };
        const read = () => void readDraft(target.id, this.transport).then((value) => {
          draft = value;
          updateItem(draft ? 'unmarkBlogDraft' : 'markBlogDraft', false);
        }).catch((error) => {
          updateItem('retryBlogDraftRead', false);
          showMessage(this.errorText(error), 4_000, 'error');
        });
        blogItems.push({ label: this.t('readingBlogDraft'), icon: 'iconEdit', disabled: true,
          bind: (element: HTMLElement) => { item = element; },
          click: () => {
            if (draft !== undefined) return closeAndRun(() => void this.toggleDraft(target.id, !draft))();
            read();
            return true;
          } });
        read();
      }
      menu.addItem({ label: this.t('blogActions'), icon: 'iconPublish', submenu: blogItems });
    });
    this.announceChangelog();
  }

  onunload() {
    this.indicatorRequest++;
    this.eventBus.off('switch-protyle', this.refreshIndicator);
    this.eventBus.off('loaded-protyle-static', this.refreshIndicator);
    this.dialog?.destroy();
    this.takeoverDialog?.destroy();
    this.draftDialog?.destroy();
    this.workflowDialog?.destroy();
  }

  openSetting() { this.open(); }

  /**
   * 右键入口只负责把来源带到站点，写权限仍由作者在网页确认。
   * 站点地址来自本机已保存设置，未配置时先提示，不静默失败。
   */
  private async addBlogRoot(target: DocTreeTarget) {
    const { origin } = this.session.current;
    if (!origin) {
      showMessage(this.t('saveSiteAddressFirst'), 4_000, 'error');
      return;
    }
    try {
      const source = await resolveBlogRootSource(target, this.transport, this.t('unnamedDocument'));
      // 与设备确认页一致，用带 target 的链接交给宿主打开，桌面端会转到系统浏览器。
      const link = document.createElement('a');
      link.href = blogRootConfirmUrl(origin, source);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.click();
      showMessage(this.t('confirmationPageOpened'));
    } catch (error) {
      showMessage(this.errorText(error), 4_000, 'error');
    }
  }

  /**
   * 后台目录清单落在插件私有存储，内核与前端读同一份文件。
   * 条目绑定站点与设备：换绑或同步到其他设备时内核会忽略，避免扩大发布范围。
   */
  private async autoRoots(): Promise<Array<Record<string, unknown>>> {
    const data = await this.loadData(autoRootsFile).catch(() => undefined);
    return Array.isArray(data) ? data.filter((item) => item && typeof item === 'object') : [];
  }

  // 空清单也要落盘，否则内核会继续读到上一次的目录。
  private async writeAutoRoots(roots: readonly Record<string, unknown>[]) {
    await this.saveData(autoRootsFile, [...roots]);
  }

  /** 目录自动更新的条目；路径以内核为准，避免把标题当成目录。 */
  private async autoRootEntry(target: DocTreeTarget): Promise<{ origin: string; deviceId: string; notebookId: string; path: string; hpath: string } | undefined> {
    const { origin, device } = this.session.current;
    if (!origin || !device) return undefined;
    const { path, hpath } = await resolveBlogRootSource(target, this.transport, this.t('unnamedDocument'));
    return { origin, deviceId: device.deviceId, notebookId: target.notebookId, path, hpath };
  }

  private isSameAutoRoot(item: Record<string, unknown>, entry: { origin: string; deviceId: string; notebookId: string; path: string }) {
    return item.origin === entry.origin && item.deviceId === entry.deviceId &&
      item.notebookId === entry.notebookId && item.path === entry.path;
  }

  private async readAutoUpdate(target: DocTreeTarget): Promise<boolean> {
    const entry = await this.autoRootEntry(target).catch(() => undefined);
    return entry !== undefined && (await this.autoRoots()).some((item) => this.isSameAutoRoot(item, entry));
  }

  private async toggleAutoUpdate(target: DocTreeTarget) {
    try {
      const entry = await this.autoRootEntry(target);
      if (!entry) { showMessage(this.t('bindDeviceFirst'), 4_000, 'error'); return; }
      const roots = await this.autoRoots();
      const enabled = roots.some((item) => this.isSameAutoRoot(item, entry));
      await this.writeAutoRoots(enabled ? roots.filter((item) => !this.isSameAutoRoot(item, entry)) : [...roots, entry]);
      // 关闭只从清单移除，已上线的文章保持原样，由作者决定是否下线。
      showMessage(this.t(enabled ? 'autoUpdateDisabled' : 'autoUpdateEnabled'), 4_000);
    } catch (error) {
      showMessage(this.errorText(error), 4_000, 'error');
    }
  }

  /**
   * 内核把最近一轮后台更新的结论写在同一个插件目录里。
   * 只有当前目录已开启自动更新时才展示，避免把别的目录的失败算到这篇文档上。
   */
  private async backgroundStatusText(target: DocTreeTarget): Promise<string | undefined> {
    if (!await this.readAutoUpdate(target).catch(() => false)) return undefined;
    const data = await this.loadData('background-status.json').catch(() => undefined) as
      { origin?: unknown; deviceId?: unknown; state?: unknown; code?: unknown;
        documents?: { id: string; notebookId: string; path: string; title: string; code: string }[] } | undefined;
    if (!data || typeof data !== 'object') return undefined;
    if (data.state === 'no-secret') return this.t('backgroundNoSecret');
    const { origin, device } = this.session.current;
    // 只有完整匹配当前站点与设备的状态才可信；旧格式缺身份不能当成本机结论。
    if (!origin || !device || data.origin !== origin || data.deviceId !== device.deviceId) return undefined;
    if (Array.isArray(data.documents)) {
      const root = await resolvePublishRoot(target, this.transport);
      const pending = data.documents.filter((entry) => entry.notebookId === target.notebookId &&
        (entry.id === target.id || root.path === '/' || entry.path.startsWith(`${root.path}/`)));
      if (pending.length) return pending.map((entry) => `${entry.title}：${this.t(entry.code === 'DYNAMIC_UNSUPPORTED'
        ? 'dynamicSnapshotUnsupported' : 'backgroundScopeExpanded')}`).join('\n');
    }
    if (data.state !== 'error') return undefined;
    // 服务端只回固定分类码，这里逐类翻译成作者可读的原因。
    switch (data.code) {
      case 'FORBIDDEN': case 'EPOCH_STALE': return this.t('backgroundNotAutoDevice');
      case 'AUTH_REQUIRED': case 'DEVICE_REVOKED': return this.t('backgroundAuthFailed');
      case 'UNREACHABLE': return this.t('backgroundUnreachable');
      case 'BASE_CONFLICT': return this.t('backgroundConflict');
      case 'DYNAMIC_SCOPE_EXPANDED': case 'DYNAMIC_UNSUPPORTED': return undefined;
      default: return this.t('backgroundFailed');
    }
  }

  /**
   * 旧版本用浏览器本机键记录开关，升级后这些目录会悄悄停更。
   * 迁移只搬目录标记，不带令牌；解析不出内部路径的条目直接丢弃，交给用户重新开启。
   */
  private async migrateAutoUpdate() {
    const legacy: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(legacyAutoUpdatePrefix) && localStorage.getItem(key) === '1') legacy.push(key);
    }
    if (!legacy.length) return;
    const roots = await this.autoRoots();
    for (const key of legacy) {
      const [scope, path] = key.slice(legacyAutoUpdatePrefix.length).split('|');
      // 前缀后面依次是 origin、设备 ID、笔记本 ID；origin 自带冒号，只能从右往左拆。
      const match = /^(.*):([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}):(\d{14}-[a-z0-9]{7})$/.exec(scope ?? '');
      if (!match || !path) { localStorage.removeItem(key); continue; }
      const origin = match[1]!;
      const deviceId = match[2]!;
      const notebookId = match[3]!;
      const id = path === '/' ? '' : path.split('/').at(-1) ?? '';
      const target: DocTreeTarget = path === '/' ? { kind: 'notebook', id: '', notebookId } : { kind: 'doc', id, notebookId };
      try {
        const entry = await this.autoRootEntry(target);
        // 目录已移动或设备已换绑时不再沿用旧开关，交给用户重新开启。
        if (entry && entry.path === path && entry.origin === origin && entry.deviceId === deviceId &&
            !roots.some((item) => this.isSameAutoRoot(item, entry))) roots.push(entry);
      } catch {
        // 目录暂时不可读时保留原键，下次启动再试。
        continue;
      }
      localStorage.removeItem(key);
    }
    await this.writeAutoRoots(roots);
  }

  private openForCurrentDocument() {
    this.openHome(documentTarget(getActiveEditor()?.protyle, this.t('currentDocument')));
  }

  private openHome(target?: DocumentTarget, retry: string[] = [], back?: Inbox) {
    if (!target) { void this.openStatus(); return; }
    const lifecycle = new AbortController();
    if (this.dialog) return;
    const returnLink = back ? `<button type="button" class="b3-button b3-button--text syp-comment-back" data-return-comment>← ${this.t('centerBack')}</button>` : '';
    const dialog = new Dialog({ title: this.t('publishHome'), content: returnLink + documentHomeMarkup((key, params) => this.t(key, params)), width: 'min(740px, 94vw)',
      // 思源可能延后回调；旧首页关闭不能清除刚打开的分享面板。
      destroyCallback: () => { lifecycle.abort(); if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    if (back) root.querySelector<HTMLButtonElement>('[data-return-comment]')!.onclick =
      () => this.switchDialog(() => void this.openStatus(back));
    root.querySelector<HTMLElement>('[data-home-document]')!.textContent = target
      ? this.t('currentDocumentWithTitle', { title: target.title })
      : this.t('noCurrentDocument');
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-home-action]')) {
      button.onclick = () => this.onHomeAction(button.dataset.homeAction as PublishHomeAction, target);
    }
    root.querySelector<HTMLButtonElement>('[data-home-action="share"]')?.focus();
    root.querySelector<HTMLButtonElement>('[data-home-settings]')!.onclick = () => this.switchDialog(() =>
      this.open(this.session.current.device ? undefined : { title: target.title, afterBinding: () => this.openHome(target) }));
    root.querySelector<HTMLButtonElement>('[data-home-changelog]')!.onclick =
      () => this.switchDialog(() => this.openChangelog(changelog));
    const { origin, device } = this.session.current;
    if (!target || !device || !origin) {
      if (target) root.querySelector<HTMLElement>('[data-home-status]')!.textContent = this.t('bindDeviceFirst');
      return;
    }
    const site = new PublishSite(origin, this.transport);
    const alive = () => this.dialog === dialog && this.session.current.origin === origin && this.session.current.device === device;
    const background = this.loadData(autoShareStatusFile).catch(() => undefined);
    loadDocumentHome(root, target, site, device, (key, params) => this.t(key, params), {
      transport: this.transport, retry, signal: lifecycle.signal, copy: url => void this.copyRecordLink(url),
      indicator: (message, state) => { if (this.indicate(target.id, message, state)) this.indicatorRequest++; },
      inspect: (refresh) => this.automaticFor(target, site, device, refresh),
      alive, manage: (share) => this.switchDialog(() => this.open({ id: share.rootDocumentId,
        notebookId: share.notebookId, title: share.rootTitle }, share.shareUrl, 'manage', share)),
      settings: (share) => this.openWorkflowSettings(target, share, site, device),
      issue: async (share) => {
        const state = readShareStatus(await background, { origin, deviceId: device.deviceId });
        if (state.kind !== 'ready') return '';
        const notices = state.documents.filter((d) => d.publicationId === share.publicationId).map((d) => {
          const title = share.members.find((m) => m.documentId === d.documentId)?.title || d.documentId;
          return this.t(title ? 'homeDocumentFailure' : 'homeLinkFailure', { title: title ?? '', reason: this.errorText(new SiteError(d.code)) });
        });
        const code = state.failures[share.publicationId];
        if (!notices.length && code) notices.push(this.t('homeLinkFailure', { reason: this.errorText(new SiteError(code)) }));
        const pending = state.pending.filter((d) => d.publicationId === share.publicationId && !share.members.some((m) => m.documentId === d.documentId));
        if (pending.length) notices.push(this.t('homePendingDocuments', { titles: pending.map((d) => d.title || d.documentId).join('、') }));
        return notices.join('\n');
      },
      error: (error) => this.errorText(error),
      update: async (share, whole, tell) => {
        if (this.busy || this.session.current.jobId) { tell(this.t('homeJobPending')); return false; }
        this.busy = true;
        tell(this.t('checkingPublishResult'));
        try {
          return await updateHomeShare({ site, device, share, target, whole, active: alive, transport: this.transport,
            untitled: this.t('untitledDocument'), track: (id) => { if (this.session.current.device === device) this.session.track(id); },
            documentError: (title, error) => this.t('shareMemberUnreadable', { title, error: this.errorText(error) }),
            confirmScope: (sources) => this.confirmBlogPublish(this.t('dynamicSnapshotReview'), [], 0, sources) });
        } finally { this.busy = false; }
      }, blogSettings: () => this.openDocumentBlogSettings(target, site, device),
      updateBlog: () => this.switchDialog(() => void this.publishTree({ kind: 'doc', id: target.id, notebookId: target.notebookId }, 'update', true)),
    });
  }

  private openWorkflowSettings(target: DocumentTarget, share: WorkflowShare, site: PublishSite, device: Device) {
    const identity = { origin: site.origin, deviceId: device.deviceId };
    const entry: AutoShareEntry = { ...identity, publicationId: share.publicationId, documentId: share.rootDocumentId, notebookId: share.notebookId };
    const home = this.dialog;
    const alive = () => this.dialog === home && this.session.current.device === device && this.session.current.origin === site.origin;
    const settings = createWorkflowSettings(share, { site, device, transport: this.transport, active: alive,
      t: (key, params) => this.t(key, params), error: (error) => this.errorText(error),
      readFlags: async () => {
        const flags = readAutoShares(await this.loadData(autoSharesFile), identity.origin, identity.deviceId)
          .find((item) => item.publicationId === entry.publicationId);
        return flags ? autoShareFlags(flags) : { body: false, follow: false };
      }, writeFlags: async (body, follow) => {
        const stored = await this.loadData(autoSharesFile);
        if (!alive()) throw new SiteError('AUTH_REQUIRED');
        await this.saveData(autoSharesFile, setAutoShareFlags(stored, entry, { body, follow }));
      }, mobile: getFrontend().includes('mobile'), setup: (root) => this.bindBackgroundVerification(root, device, site.origin),
      close: () => { if (this.workflowDialog === settings) this.workflowDialog = undefined; },
      done: (updated, additions) => {
        settings.destroy();
        this.switchDialog(() => additions.length ? this.open({ id: updated.rootDocumentId, notebookId: updated.notebookId,
          title: updated.rootTitle }, updated.shareUrl, 'manage', updated, additions) : this.openHome(target));
      } });
    this.workflowDialog = settings;
  }

  private bindBackgroundVerification(root: HTMLElement, device: Device, origin: string, refresh?: () => void) {
    const verify = root.querySelector<HTMLButtonElement>('[data-verify-background]')!;
    const output = root.querySelector<HTMLElement>('[data-verify-result]')!;
    const copy = root.querySelector<HTMLButtonElement>('[data-copy-background]')!;
    copy.onclick = () => void this.copyBackgroundConfig();
    verify.onclick = async () => {
      if (verify.disabled) return;
      verify.disabled = true; output.textContent = this.t('homeVerifyWaiting');
      try {
        const result = await verifyLocalBackground({ origin, deviceId: device.deviceId, deviceToken: device.deviceToken });
        if (this.session.current.origin !== origin || this.session.current.device !== device) return;
        this.backgroundCheck = { origin, deviceId: device.deviceId, result };
        output.textContent = this.t(result === 'ready' ? 'homeVerifyReady' : result === 'unconfigured' ? 'statusAutoUnconfigured' :
          result === 'other-device' ? 'statusAutoOtherDevice' : result === 'invalid' ? 'homeVerifyInvalid' :
          result === 'unreachable' ? 'backgroundUnreachable' : 'homeVerifyTimeout');
        refresh?.();
      } catch { output.textContent = this.t('homeVerifyTimeout'); }
      finally { verify.disabled = false; }
    };
  }

  private openDocumentBlogSettings(target: DocumentTarget, site: PublishSite, device: Device) {
    const dialog = new Dialog({ title: this.t('blogDocumentSettings'), width: 'min(480px, 94vw)', content: `<div class="syp-dialog">
      <p class="syp-document" data-blog-options-title></p><label>${this.t('articleAddress')}
      <input class="b3-text-field" data-blog-options-alias maxlength="128" spellcheck="false"></label>
      <p class="syp-record-meta">${this.t('articleAddressHint')}</p><p data-blog-options-feedback role="status"></p>
      <div class="syp-actions"><button class="b3-button b3-button--outline" data-blog-navigation>${buttonIcon('iconRoute')}${this.t('manageBlogNavigation')}</button>
      <button class="b3-button" data-blog-options-save>${buttonIcon('iconSave')}${this.t('homeSaveSettings')}</button></div></div>`,
      destroyCallback: () => { if (this.workflowDialog === dialog) this.workflowDialog = undefined; } });
    this.workflowDialog = dialog;
    dialog.element.querySelector<HTMLElement>('[data-blog-options-title]')!.textContent = target.title;
    const alias = dialog.element.querySelector<HTMLInputElement>('[data-blog-options-alias]')!;
    alias.value = localStorage.getItem(aliasStorageKey(target.id)) ?? '';
    dialog.element.querySelector<HTMLButtonElement>('[data-blog-navigation]')!.onclick = () => this.openBlogNavigation();
    dialog.element.querySelector<HTMLButtonElement>('[data-blog-options-save]')!.onclick = () => {
      if (this.session.current.origin !== site.origin || this.session.current.device !== device) return;
      const value = alias.value.trim();
      if (value && !postAliasSchema.safeParse(value).success) {
        dialog.element.querySelector<HTMLElement>('[data-blog-options-feedback]')!.textContent = this.t('articleAddressHint'); return;
      }
      if (value) localStorage.setItem(aliasStorageKey(target.id), value); else localStorage.removeItem(aliasStorageKey(target.id));
      dialog.destroy();
    };
  }

  /** 升级后第一次打开时提示本次更新；首次安装只记下版本，不打扰。 */
  private announceChangelog() {
    const lastSeen = localStorage.getItem(changelogReadKey);
    const entries = newEntries(changelog, pluginVersion, lastSeen ?? undefined);
    localStorage.setItem(changelogReadKey, pluginVersion);
    if (entries.length) this.openChangelog(entries);
  }

  /** 升级提示和首页入口共用一份列表；条目是插件自带文案，不拼接站点返回的内容。 */
  private openChangelog(entries: ChangelogEntry[]) {
    const locale = this.t('changelogLocale') === 'zh_CN' ? 'zh_CN' : 'en_US';
    const body = entries.map((entry) => `<section class="syp-section syp-changelog-version">
      <h3>${entry.version}</h3>
      <ul>${entry[locale].map((line) => `<li>${line}</li>`).join('')}</ul>
    </section>`).join('');
    const dialog = new Dialog({ title: this.t('whatsNew'), width: 'min(560px, 92vw)',
      content: `<div class="syp-dialog syp-changelog">${body}
        <div class="syp-actions"><button class="b3-button" data-whats-new-close type="button">${buttonIcon('iconCheck')}${this.t('whatsNewClose')}</button></div>
      </div>` });
    dialog.element.querySelector<HTMLButtonElement>('[data-whats-new-close]')!.onclick = () => dialog.destroy();
  }

  private documentShares(documentId: string) {
    const { origin, device } = this.session.current;
    if (origin && device) return new PublishSite(origin, this.transport).listDocumentShares(device, documentId);
  }

  /**
   * 发布状态中心：只展示当前站点和设备能核实的信息。
   * 不把站点内容记录当任务历史，也不为无法确认的状态编造最近成功时间。
   */
  private async openStatus(back?: Inbox) {
    if (this.dialog) return;
    const { origin, device, jobId } = this.session.current;
    const inbox: Inbox = back ?? { status: 'pending', offset: 0 };
    const tabs = { tasks: 'centerTasks', comments: 'centerFeedback', stats: 'centerStats', topics: 'centerTopics', site: 'centerDevice' } as const;
    const dialog = new Dialog({ title: this.t('reviewCenter'), width: 'min(1000px, 94vw)', content: `<div class="syp-dialog syp-status-center">
      <nav class="syp-center-nav" aria-label="${this.t('reviewCenter')}">
        ${Object.entries(tabs).map(([key, label]) => `<button type="button" class="b3-button b3-button--text" data-center-tab="${key}">${this.t(label)}</button>`).join('')}
        <button class="b3-button b3-button--text" data-status-published type="button">${this.t('published')}</button>
        <button class="b3-button b3-button--text" data-center-blog>${this.t('manageBlogNavigation')}</button>
      </nav>
      <div class="syp-center-section" data-center-tasks>
      <div class="syp-home-heading"><strong>${this.t('reviewRecent')}</strong>
        <button type="button" class="b3-button b3-button--outline" data-reload-tasks>${this.t('refreshRecords')}</button></div>
      <div class="syp-task-list" data-recent-tasks></div>
      <div class="syp-record-actions"><button class="b3-button b3-button--outline" data-center-current>${this.t('reviewClosed')}</button></div>
      </div>
      <div class="syp-center-section" data-center-device hidden>
      <div class="syp-home-heading"><strong>${this.t('centerDevice')}</strong>
        <button class="b3-button b3-button--outline" type="button" data-status-refresh>${this.t('refreshRecords')}</button></div>
      <section class="syp-section">
        <div class="syp-status-line"><span>${this.t('statusSite')}</span><span data-status-site></span></div>
        <div class="syp-status-line"><span>${this.t('statusHealth')}</span><span data-status-health role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusDevice')}</span><span data-status-device></span></div>
        <button class="b3-button b3-button--outline" type="button" data-status-rebind hidden>${this.t('statusRebind')}</button>
        <div data-status-summary></div>
      </section>
      <section class="syp-section">
        <strong>${this.t('statusLocal')}</strong>
        <div class="syp-status-line"><span>${this.t('statusJob')}</span><span data-status-job role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusBlogAuto')}</span><span data-status-blog role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusShareAuto')}</span><span data-status-share role="status"></span></div>
      </section>
        <div class="syp-record-actions">
          <button class="b3-button b3-button--outline" data-center-devices>${this.t('centerGo')}</button>
          <button class="b3-button b3-button--outline" data-center-settings>${this.t('publishSettings')}</button>
        </div>
      </div>
      <div class="syp-center-section" data-center-managed hidden></div>
      <div class="syp-actions">
        <button class="b3-button b3-button--outline" data-status-close type="button">${buttonIcon('iconClose')}${this.t('close')}</button>
      </div>
    </div>`, destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const alive = () => this.dialog === dialog;
    const set = (selector: string, text: string) => { if (alive()) root.querySelector(selector)!.textContent = text; };
    set('[data-status-site]', origin || this.t('statusNoSite'));
    root.querySelector<HTMLButtonElement>('[data-status-close]')!.onclick = () => dialog.destroy();
    root.querySelector<HTMLButtonElement>('[data-status-published]')!.onclick =
      () => this.switchDialog(() => this.openPublished());

    const here = documentTarget(getActiveEditor()?.protyle, this.t('currentDocument'));
    const current = root.querySelector<HTMLButtonElement>('[data-center-current]')!;
    current.hidden = !here;
    current.onclick = () => this.switchDialog(() => this.openHome(here));
    root.querySelector<HTMLButtonElement>('[data-center-settings]')!.onclick = () => this.switchDialog(() => this.open());
    root.querySelector<HTMLButtonElement>('[data-center-blog]')!.onclick = () => this.openBlogNavigation();
    const devices = () => origin ? this.openSitePage(origin, '/admin/devices') : showMessage(this.t('saveSiteAddressFirst'));
    const admin = root.querySelector<HTMLButtonElement>('[data-center-devices]')!;
    admin.onclick = devices;
    admin.hidden = !origin;
    const refreshStatus = root.querySelector<HTMLButtonElement>('[data-status-refresh]')!;
    refreshStatus.hidden = !origin;
    const summary = root.querySelector<HTMLElement>('[data-status-summary]')!;
    const rebind = root.querySelector<HTMLButtonElement>('[data-status-rebind]')!;
    const managed = root.querySelector<HTMLElement>('[data-center-managed]')!;
    const buttons = root.querySelectorAll<HTMLButtonElement>('[data-center-tab]');
    let generation = 0;
    const checkStatus = async (current: number) => {
      const active = () => alive() && generation === current &&
        this.session.current.origin === origin && this.session.current.device === device;
      summary.textContent = '';
      rebind.hidden = true;
      set('[data-status-device]', this.t(device ? 'statusDeviceChecking' : 'statusDeviceUnbound'));
      if (!origin) { set('[data-status-health]', this.t('statusHealthNoSite')); return; }
      refreshStatus.disabled = true;
      set('[data-status-health]', this.t('testingConnection'));
      // 健康检查是公开接口，版本可读不能证明设备仍有授权。
      const health = async () => {
        let value = this.t('statusHealthFail');
        try {
          const response = await this.transport(`${origin}/healthz`, { method: 'GET', credentials: 'omit',
            redirect: 'error', signal: AbortSignal.timeout(8_000) });
          const info = response.ok ? await response.json() as { status?: unknown; version?: unknown } : undefined;
          if (info?.status === 'ok' && typeof info.version === 'string') value = this.t('statusHealthOk', { version: info.version });
        } catch { /* 单独显示健康检查失败，保留其他可核实结果。 */ }
        if (active()) set('[data-status-health]', value);
      };
      const authorization = async () => {
        if (!device) return;
        try {
          const status = await new PublishSite(origin, this.transport).getSiteStatus(device);
          if (!active()) return;
          set('[data-status-device]', this.t('statusDeviceBound'));
          showSiteSummary(summary, status, (key, args) => this.t(key, args));
        } catch (error) {
          if (!active()) return;
          const invalid = error instanceof SiteError && ['DEVICE_REVOKED', 'AUTH_REQUIRED'].includes(error.code);
          set('[data-status-device]', this.t(invalid ? error.key : 'statusDeviceUnknown'));
          if (!invalid) summary.textContent = this.errorText(error);
          rebind.hidden = !invalid;
          rebind.onclick = () => {
            if (!active() || !invalid || this.busy || this.blogBusy) return;
            try { this.session.forgetDevice(); } catch (e) { summary.textContent = this.errorText(e); return; }
            this.pending = undefined;
            this.pendingShareAuto = undefined;
            this.pairing = undefined;
            this.checkedOrigin = undefined;
            this.switchDialog(() => this.open());
          };
        }
      };
      await Promise.all([health(), authorization()]);
      if (active()) refreshStatus.disabled = false;
    };
    const select = (tab: keyof typeof tabs) => {
      const current = ++generation;
      for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.centerTab === tab));
      root.querySelector<HTMLElement>('[data-center-tasks]')!.hidden = tab !== 'tasks';
      root.querySelector<HTMLElement>('[data-center-device]')!.hidden = tab !== 'site';
      managed.hidden = tab === 'tasks' || tab === 'site';
      managed.textContent = '';
      if (tab === 'site') { void checkStatus(current); return; }
      if (tab === 'tasks') return;
      if (!origin || !device) { managed.textContent = this.t('bindDeviceFirst'); return; }
      // 只在进入对应分区时核对单项授权，切走后不让迟到的响应重新显示管理数据。
      manage(managed, tab, {
        site: new PublishSite(origin, this.transport), device, session: this.session, devices,
        active: () => alive() && current === generation && this.session.current.device === device,
        t: (key, args) => this.t(key, args), error: err => this.errorText(err), confirm: msg => this.confirmAction(msg),
        open: id => this.openExternal(`siyuan://blocks/${id}`),
        review: (target, id, from) => this.switchDialog(() => this.openHome(target, [id], from)),
      }, panel => {
        if (tab === 'comments') showInbox(panel, inbox);
        else if (tab === 'topics') showTopics(panel, getFrontend().includes('mobile'));
        else showStatistics(panel);
      });
    };
    for (const button of buttons) button.onclick = () => select(button.dataset.centerTab as keyof typeof tabs);
    refreshStatus.onclick = () => select('site');
    select(back ? 'comments' : 'tasks');
    const tasks = root.querySelector<HTMLElement>('[data-recent-tasks]')!;
    const reload = root.querySelector<HTMLButtonElement>('[data-reload-tasks]')!;
    if (device && origin) {
      const site = new PublishSite(origin, this.transport);
      const refresh = async () => {
        reload.disabled = true;
        try {
          await renderTasks(tasks, site, device, (key, args) => this.t(key, args), reason => this.errorText(reason), (task, target) => {
            if (alive()) this.switchDialog(() => this.openHome({ id: task.documentId, ...target }, [task.publicationId]));
          });
        } catch (reason) { tasks.textContent = this.errorText(reason); }
        finally { reload.disabled = false; }
      };
      reload.onclick = refresh;
      void refresh();
    } else { tasks.textContent = this.t('bindDeviceFirst'); reload.hidden = true; }

    // 原有首发任务保留独立查询，不把多处更新覆盖为最后一个任务。
    if (jobId && origin && device) {
      try {
        const job = await new PublishSite(origin, this.transport).getJob(device, jobId);
        set('[data-status-job]', job.state === 'done' ? this.t('statusJobDone') :
          job.state === 'failed' ? this.t('statusJobFailed', { code: job.errorCode }) : this.t('statusJobRunning'));
        if (alive() && job.state === 'done' && !this.pending && !this.pendingShareAuto &&
          this.session.current.device === device && this.session.current.jobId === jobId) this.session.track(null);
      } catch { set('[data-status-job]', this.t('statusJobUnknown')); }
    } else set('[data-status-job]', this.t('statusNoJob'));


    // 后台自动更新只认当前站点与设备的记录；其余情况显示无法确认。
    const identity = origin && device ? { origin, deviceId: device.deviceId } : undefined;
    const [shareStored, shareStatusRaw, blogRaw] = await Promise.all([
      this.loadData(autoSharesFile).catch(() => undefined),
      this.loadData(autoShareStatusFile).catch(() => undefined),
      this.loadData('background-status.json').catch(() => undefined),
    ]);
    if (!alive()) return;
    const shareStatus = readShareStatus(shareStatusRaw, identity);
    const shareCount = identity && Array.isArray(shareStored)
      ? readAutoShares(shareStored, identity.origin, identity.deviceId).length : 0;
    set('[data-status-share]', shareStatus.kind === 'unconfigured' ? this.t('statusAutoUnconfigured') :
      shareStatus.kind === 'other-device' ? this.t('statusAutoOtherDevice') :
      shareStatus.kind === 'unknown' ? this.t('statusAutoUnknown') :
      this.t('statusShareAutoCount', { count: shareCount, failed: Object.keys(shareStatus.failures).length }));

    const blog = blogRaw as { state?: unknown; origin?: unknown; deviceId?: unknown; documents?: unknown } | undefined;
    if (!blog || typeof blog !== 'object') set('[data-status-blog]', this.t('statusAutoUnknown'));
    else if (blog.state === 'no-secret') set('[data-status-blog]', this.t('statusAutoUnconfigured'));
    else if (!identity || blog.origin !== identity.origin || blog.deviceId !== identity.deviceId) {
      set('[data-status-blog]', this.t('statusAutoUnknown'));
    } else if (blog.state === 'error') set('[data-status-blog]', this.t('statusAutoFailed'));
    else {
      const pending = Array.isArray(blog.documents) ? blog.documents.length : 0;
      set('[data-status-blog]', pending ? this.t('statusAutoPending', { count: pending }) : this.t('statusAutoReady'));
    }
  }

  /** 切换面板前先销毁当前 Dialog，否则 open() 的重复打开保护会吞掉导航。 */
  private switchDialog(open: () => void) {
    this.dialog?.destroy();
    // 不依赖宿主 destroyCallback 的调用时序，显式清空后再打开下一个面板。
    this.dialog = undefined;
    open();
  }

  private onHomeAction(action: PublishHomeAction, target?: DocumentTarget) {
    if (action === 'status') { this.switchDialog(() => void this.openStatus()); return; }
    if (action === 'published') { this.switchDialog(() => this.openPublished()); return; }
    if (!target) {
      const status = this.dialog?.element.querySelector('[data-home-status]');
      if (status) status.textContent = this.t('openDocumentToPublish');
      return;
    }
    if (action === 'share') {
      const share = () => this.open(target, undefined, 'new');
      this.switchDialog(() => this.session.current.device ? share() : this.open({ title: target.title, afterBinding: share }));
    } else this.switchDialog(() => this.openBlogFromTree({ kind: 'doc', id: target.id, notebookId: target.notebookId }, target.title));
  }

  private openBlogNavigation() {
    const { origin } = this.session.current;
    if (origin) this.openSitePage(origin, '/admin/blog-roots');
    else showMessage(this.t('saveSiteAddressFirst'), 4_000, 'error');
  }

  /** 先显示所选文档的面板，标题回填只更新仍在打开的这一篇。 */
  private shareFromTree(target: DocTreeTarget) {
    if (target.kind !== 'doc') return;
    const selected = { id: target.id, notebookId: target.notebookId, title: target.id };
    this.switchDialog(() => this.openHome(selected));
    const dialog = this.dialog;
    if (!dialog) return;
    void resolveBlogRootSource(target, this.transport, this.t('unnamedDocument')).then(({ navName }) => {
      if (this.dialog !== dialog) return;
      selected.title = navName;
      const label = dialog.element.querySelector<HTMLElement>('[data-home-document]');
      if (label) label.textContent = this.t('currentDocumentWithTitle', { title: navName });
    }).catch(() => {});
  }

  /**
   * 右键发布先确认范围。首发和接管仍由批次流程展示实际清单后确认。
   */
  private openBlogFromTree(target: DocTreeTarget, currentTitle?: string) {
    if (this.dialog || this.blogBusy) return;
    const isNotebook = target.kind === 'notebook';
    if (!this.session.current.device) {
      this.open({ title: currentTitle ?? (isNotebook ? target.notebookId : target.id),
        afterBinding: () => this.openBlogFromTree(target, currentTitle) });
      return;
    }
    const titleKey = isNotebook ? 'blogPublishNotebookTitle' : 'currentDocumentWithTitle';
    const descriptionKey = isNotebook ? 'blogPublishNotebookDescription' : 'blogPublishDescription';
    const dialog = new Dialog({ title: this.t('publishBlogTree'), width: 'min(540px, 94vw)',
      content: `<div class="syp-dialog">
        <p class="syp-document" data-blog-document></p>
        ${isNotebook ? '' : `<label>${this.t('shareScope')} <select class="b3-select" data-blog-scope>
          <option value="doc" ${currentTitle === undefined ? '' : 'selected'}>${this.t('shareScopeDoc')}</option>
          <option value="tree" ${currentTitle === undefined ? 'selected' : ''}>${this.t('shareScopeTree')}</option>
        </select></label>`}
        <p data-blog-description>${this.t(descriptionKey)}</p>
        <div class="syp-actions">
          <button class="b3-button b3-button--outline" data-blog-cancel type="button">${buttonIcon('iconClose')}${this.t('cancel')}</button>
          <button class="b3-button" data-blog-confirm type="button">${buttonIcon('iconPreview')}${this.t('reviewBlogBatch')}</button>
        </div>
      </div>`,
      destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const documentLine = root.querySelector<HTMLElement>('[data-blog-document]')!;
    // 标题读取失败时仍显示所选范围的 ID，避免在确认框里留下空白。
    documentLine.textContent = this.t(titleKey, { title: currentTitle ?? (isNotebook ? target.notebookId : target.id) });
    if (currentTitle === undefined) void resolveBlogRootSource(target, this.transport, this.t('unnamedDocument')).then(({ navName }) => {
      if (this.dialog !== dialog) return;
      documentLine.textContent = this.t(titleKey, { title: navName });
    }).catch(() => undefined);
    root.querySelector<HTMLButtonElement>('[data-blog-cancel]')!.onclick = () => dialog.destroy();
    const scope = root.querySelector<HTMLSelectElement>('[data-blog-scope]');
    const description = root.querySelector<HTMLElement>('[data-blog-description]')!;
    const showScope = () => { description.textContent = this.t(scope?.value === 'doc' ? 'blogPublishSingleDescription' : descriptionKey); };
    if (scope) scope.onchange = showScope;
    showScope();
    root.querySelector<HTMLButtonElement>('[data-blog-confirm]')!.onclick = () => {
      dialog.destroy();
      void this.publishTree(target, 'publish', scope?.value === 'doc');
    };
  }

  private openSitePage(origin: string, path: string) {
    this.openExternal(new URL(path, origin).href);
  }

  /** 交给宿主用系统浏览器打开；插件窗口本身不导航。 */
  private openExternal(url: string) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.click();
  }

  /**
   * W6：「已发布」是日常单条管理入口。默认只列仍可访问的记录，
   * 历史筛选查看过期、撤销和下线项；状态全部以站点判定为准。
   */
  private openPublished() {
    if (this.dialog) return;
    const { origin, device } = this.session.current;
    const dialog = new Dialog({ title: this.t('published'), content: `<div class="syp-dialog">
      <div class="syp-center-tools">
        <label for="syp-records-filter">${this.t('publishedFilter')}</label>
        <select id="syp-records-filter" class="b3-select" data-records-filter>
          <option value="active">${this.t('publishedFilterActive')}</option>
          <option value="history">${this.t('publishedFilterHistory')}</option>
        </select>
        <select aria-label="${this.t('publishedVisibility')}" class="b3-select" data-records-category>
          <option value="">${this.t('publishedAll')}</option>
          <option value="share">${this.t('recordKindShare')}</option>
          <option value="post">${this.t('recordKindPost')}</option>
          <option value="public">${this.t('recordKindShare')} · ${this.t('centerPublic')}</option>
          <option value="link">${this.t('centerLink')}</option>
          <option value="password">${this.t('centerProtected')}</option>
          <option value="burn">${this.t('shareBurnAfterRead')}</option>
        </select>
        <button class="b3-button b3-button--outline" data-records-refresh type="button">${buttonIcon('iconRefresh')}${this.t('refreshRecords')}</button>
      </div>
      <form class="syp-center-search" data-records-search>
        <input class="b3-text-field" type="search" maxlength="1024" data-records-query autocomplete="off"
          aria-label="${this.t('publishedFind')}" placeholder="${this.t('publishedFind')}">
        <button type="submit" class="b3-button b3-button--outline">${this.t('centerSearch')}</button>
      </form>
      <p class="syp-status" data-records-status role="status" aria-live="polite"></p>
      <ul class="syp-records" data-records></ul>
      <div class="syp-record-actions"><button type="button" class="b3-button b3-button--text" data-records-back>← ${this.t('publishedBack')}</button>
        <div data-records-pager></div></div>
    </div>`, width: 'min(760px, 94vw)',
      destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const status = root.querySelector<HTMLElement>('[data-records-status]')!;
    const list = root.querySelector<HTMLElement>('[data-records]')!;
    const filter = root.querySelector<HTMLSelectElement>('[data-records-filter]')!;
    const category = root.querySelector<HTMLSelectElement>('[data-records-category]')!;
    const search = root.querySelector<HTMLFormElement>('[data-records-search]')!;
    const query = root.querySelector<HTMLInputElement>('[data-records-query]')!;
    const pages = root.querySelector<HTMLElement>('[data-records-pager]')!;
    root.querySelector<HTMLButtonElement>('[data-records-back]')!.onclick = () => this.switchDialog(() => void this.openStatus());
    if (!origin || !device) { status.textContent = this.t('bindDeviceFirst'); return; }
    const site = new PublishSite(origin, this.transport);
    const alive = () => this.dialog === dialog;
    // 快速切换筛选时，较早发出的请求可能后返回；只认最后一次请求的结果。
    let loadRequest = 0;
    let offset = 0;
    let term = '';
    const load = async (start = 0, keepScroll = false) => {
      const request = ++loadRequest;
      const scroll = keepScroll ? list.scrollTop : 0;
      status.textContent = this.t('recordsLoading');
      pages.replaceChildren();
      try {
        const { records, hasMore, limited } = await site.searchRecords(device, {
          filter: filter.value === 'history' ? 'history' : 'active', category: category.value, query: term, offset: start,
        });
        if (!alive() || request !== loadRequest) return;
        offset = start;
        list.textContent = '';
        category.hidden = search.hidden = limited;
        for (const record of records) list.append(this.recordRow(record, { site, device, history: !limited, reload: () => void load(start, true) }));
        list.scrollTop = scroll;
        pages.append(pager((key, args) => this.t(key, args), start, 20, hasMore, next => void load(next)));
        status.textContent = limited ? this.t('publishedOld') : !records.length
          ? this.t(term || category.value || start ? 'centerNoResults' : 'noPublishedRecords')
          : hasMore || start ? this.t('publishedPage', { page: start / 20 + 1, count: records.length }) : this.t('recordsCount', { count: records.length });
      } catch (error) {
        if (alive() && request === loadRequest) { list.textContent = ''; status.textContent = this.errorText(error); }
      }
    };
    search.onsubmit = event => { event.preventDefault(); term = query.value.trim(); void load(); };
    filter.onchange = category.onchange = () => void load();
    root.querySelector<HTMLButtonElement>('[data-records-refresh]')!.onclick = () => void load(offset, true);
    void load();
  }

  /** 单条记录只暴露当前状态允许的动作，避免对已撤销项再次执行撤下。 */
  private recordRow(record: PublishRecord, action: { site: PublishSite; device: Device; history: boolean; reload: () => void }): HTMLElement {
    const { site, device, reload } = action;
    const statusKeys: Record<PublishRecord['status'], MessageKey> = {
      active: 'recordStatusActive', expired: 'recordStatusExpired',
      revoked: 'recordStatusRevoked', burned: 'recordStatusBurned', withdrawn: 'recordStatusWithdrawn',
    };
    const row = document.createElement('li');
    row.className = 'syp-record';
    const head = document.createElement('div');
    head.className = 'syp-record-head';
    const title = document.createElement('a');
    title.className = 'syp-record-title';
    title.textContent = [record.remark, record.title || this.t('untitledDocument')].filter(Boolean).join(' · ');
    // 标题即链接：剪贴板不可用时仍能在浏览器打开后手动复制。
    title.href = record.url;
    title.target = '_blank';
    title.rel = 'noopener noreferrer';
    title.onclick = async (event?: Event) => {
      event?.preventDefault();
      if (!record.burnAfterRead || await this.confirmAction(this.t('reviewBurnNotice'))) this.openExternal(record.url);
    };
    const meta = document.createElement('span');
    meta.className = 'syp-record-meta';
    let metaText = `${this.t(record.kind === 'share' ? 'recordKindShare' : 'recordKindPost')} · ${this.t(statusKeys[record.status])}`;
    if (record.visibility) metaText += ' · ' + this.t(({ link: 'centerLink', password: 'centerProtected', public: 'centerPublic' } as const)[record.visibility]);
    if (record.burnAfterRead) metaText += ' · ' + this.t('shareBurnAfterRead');
    if (record.kind === 'share' && record.expiresAt) {
      metaText += ` · ${this.t('recordExpires', { time: new Date(record.expiresAt).toLocaleString() })}`;
    }
    // 焚毁时间单独标出：作者要能看出这条链接是被读掉的，不是自己撤的。
    if (record.kind === 'share' && record.burnedAt) {
      metaText += ` · ${this.t('recordBurnedAt', { time: new Date(record.burnedAt).toLocaleString() })}`;
    }
    meta.textContent = metaText;
    head.append(title, meta);
    const buttons = document.createElement('div');
    buttons.className = 'syp-record-actions';
    const add = (label: MessageKey, run: () => void) => {
      const button = document.createElement('button');
      button.className = 'b3-button b3-button--outline';
      button.textContent = this.t(label);
      button.onclick = run;
      buttons.append(button);
    };
    add('copyLink', () => void this.copyRecordLink(record.url));
    if (record.kind === 'share') {
      if (record.status === 'active') {
        add('updateContent', () => this.switchDialog(() => this.open({
          id: record.documentId, notebookId: record.notebookId, title: record.title,
        }, record.url)));
        add('editShareSettings', () => this.openShareSettings(record, site, device, reload));
        add('revokeShare', () => void this.revokeShare(record, site, device, reload));
      } else if (record.status === 'expired') {
        add('editShareSettings', () => this.openShareSettings(record, site, device, reload));
      } else if (record.status === 'revoked') {
        add('restoreShare', () => void this.restoreShare(record, site, device, reload));
      }
      // 已焚毁：正文已经清掉，除了复制链接没有可执行的操作。
    } else if (record.status === 'active') {
      add('updateContent', () => this.switchDialog(() => void this.publishTree(
        { kind: 'doc', id: record.documentId, notebookId: record.notebookId }, 'update', true)));
      add('withdrawPost', () => void this.withdrawPublishedPost(record, site, device, reload));
    }
    if (action.history && record.status !== 'burned') {
      add('historyVersions', () => this.openSitePage(site.origin, '/admin/history?publication=' + record.publicationId));
    }
    row.append(head, buttons);
    return row;
  }

  private async copyRecordLink(url: string) {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(url);
      else if (!document.execCommand('copy')) throw new Error();
      showMessage(this.t('linkCopied'));
    } catch { showMessage(this.t('copyLinkFailed')); }
  }

  /** 后台更新由内核执行，内核读不到页面里的设备凭据；复制一份供用户粘贴到密钥变量。 */
  private async copyBackgroundConfig() {
    const { origin, device } = this.session.current;
    if (!origin || !device) return;
    const value = JSON.stringify({ origin, deviceId: device.deviceId, deviceToken: device.deviceToken });
    try {
      // 系统剪贴板不可用时直接提示失败，不能把当前偶然选中的文字当作已复制的配置。
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(value);
      showMessage(this.t('copyBackgroundDone'), 8_000);
    } catch { showMessage(this.t('copyBackgroundFailed'), 4_000, 'error'); }
  }

  private async describeImpact(site: PublishSite, device: Device, publicationId: string) {
    const { count, total, others } = await site.recordImpact(device, publicationId);
    const lines = count > 1 ? [this.t('impactScope', { count })] : [];
    lines.push(total ? this.t('impactOther', { count: total }) : this.t('impactNone'));
    for (const row of others) {
      lines.push('• ' + [this.t(row.kind === 'post' ? 'recordKindPost' : 'recordKindShare'), row.remark,
        row.title || this.t('untitledDocument'), row.reading && this.t('impactReading')].filter(Boolean).join(' · '));
    }
    if (total > others.length) lines.push(this.t('impactMore', { count: total - others.length }));
    return lines.join('\n');
  }

  private confirmAction(message: string, impact?: Promise<string>): Promise<boolean> {
    return new Promise((resolve) => {
      let confirmed = false;
      const dialog = new Dialog({ title: this.t('confirmActionTitle'), content: `<div class="syp-dialog">
        <p data-confirm-message></p>
        <p data-confirm-impact role="status" hidden></p>
        <div class="syp-actions">
          <button class="b3-button b3-button--outline" data-confirm-cancel type="button">${buttonIcon('iconClose')}${this.t('cancel')}</button>
          <button class="b3-button" data-confirm-ok type="button">${buttonIcon('iconCheck')}${this.t('confirmAction')}</button>
        </div>
      </div>`, destroyCallback: () => resolve(confirmed) });
      const root = dialog.element;
      root.querySelector<HTMLElement>('[data-confirm-message]')!.textContent = message;
      root.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.onclick = () => dialog.destroy();
      const ok = root.querySelector<HTMLButtonElement>('[data-confirm-ok]')!;
      ok.onclick = () => { if (!ok.disabled) { confirmed = true; dialog.destroy(); } };
      if (impact) {
        const note = root.querySelector<HTMLElement>('[data-confirm-impact]')!;
        note.hidden = false;
        note.textContent = this.t('impactChecking');
        ok.disabled = true;
        // 旧站查不到范围也要保留紧急撤销能力，不能把查询失败当成没有其他去向。
        void impact.catch(() => this.t('impactUnknown')).then(text => {
          note.textContent = text;
          ok.disabled = false;
        });
      }
    });
  }

  private async revokeShare(record: PublishRecord, site: PublishSite, device: Device, reload: () => void) {
    const title = [record.remark, record.title || this.t('untitledDocument')].filter(Boolean).join(' · ');
    if (!await this.confirmAction(this.t('revokeShareConfirm', { title }), this.describeImpact(site, device, record.publicationId))) return;
    if (this.session.current.origin !== site.origin || this.session.current.device !== device) return showMessage(this.t('takeoverDeviceChanged'));
    try {
      await site.revokeShare(device, record.publicationId);
      showMessage(this.t('revokeShareDone'));
      reload();
    } catch (error) { showMessage(this.errorText(error), 4_000, 'error'); }
  }

  private async restoreShare(record: PublishRecord, site: PublishSite, device: Device, reload: () => void) {
    try {
      await site.restoreShare(device, record.publicationId);
      showMessage(this.t('restoreShareDone'));
      reload();
    } catch (error) { showMessage(this.errorText(error), 4_000, 'error'); }
  }

  private async withdrawPublishedPost(record: PublishRecord, site: PublishSite, device: Device, reload: () => void) {
    if (!await this.confirmAction(this.t('withdrawPostConfirm', { title: record.title || this.t('untitledDocument') }),
      this.describeImpact(site, device, record.publicationId))) return;
    if (this.session.current.origin !== site.origin || this.session.current.device !== device) return showMessage(this.t('takeoverDeviceChanged'));
    try {
      await site.withdrawPost(device, record.publicationId);
      showMessage(this.t('withdrawPostDone'));
      reload();
    } catch (error) { showMessage(this.errorText(error), 4_000, 'error'); }
  }

  /** 分享设置独立成层叠面板，保存后刷新列表但保留当前筛选。 */
  private openShareSettings(record: PublishRecord, site: PublishSite, device: Device, reload: () => void) {
    const visibility = record.visibility ?? 'link';
    const localDateTime = (value: number) => {
      const date = new Date(value);
      const pad = (part: number) => String(part).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    };
    const expiry = record.expiresAt ? localDateTime(record.expiresAt) : '';
    const passwordHint = record.hasPassword ? this.t('sharePasswordKeep') : '';
    const dialog = new Dialog({ title: this.t('shareSettingsTitle'), content: `<div class="syp-dialog syp-record-settings">
      <label for="syp-record-visibility">${this.t('shareVisibility')}</label>
      <select id="syp-record-visibility" class="b3-select" data-record-visibility>
        <option value="link">${this.t('shareVisibilityLinkOption')}</option>
        <option value="public">${this.t('shareVisibilityPublicOption')}</option>
        <option value="password">${this.t('shareVisibilityPasswordOption')}</option>
      </select>
      <label data-record-password-row>${this.t('sharePassword')}
        <input class="b3-text-field" type="password" maxlength="128" autocomplete="new-password"
          data-record-password placeholder="${passwordHint}">
      </label>
      <label for="syp-record-expiry">${this.t('shareExpiryLocalTime')}
        <input id="syp-record-expiry" class="b3-text-field" type="datetime-local" data-record-expiry value="${expiry}">
      </label>
      <label class="syp-check-row" for="syp-record-burn">
        <input id="syp-record-burn" type="checkbox" data-record-burn style="${checkboxStyle}"${record.burnAfterRead ? ' checked' : ''}>
        ${this.t('shareBurnAfterRead')}
      </label>
      <p class="syp-share-hint">${this.t('shareBurnHint')}</p>
      <p class="syp-status" data-record-settings-status role="status" aria-live="polite"></p>
      <div class="syp-actions">
        <button class="b3-button b3-button--outline" data-record-settings-cancel type="button">${buttonIcon('iconClose')}${this.t('cancel')}</button>
        <button class="b3-button" data-record-settings-save type="button">${buttonIcon('iconSave')}${this.t('save')}</button>
      </div>
    </div>`, width: 'min(560px, 92vw)', destroyCallback: () => undefined });
    const root = dialog.element;
    const select = root.querySelector<HTMLSelectElement>('[data-record-visibility]')!;
    const password = root.querySelector<HTMLInputElement>('[data-record-password]')!;
    const passwordRow = root.querySelector<HTMLElement>('[data-record-password-row]')!;
    const expiryInput = root.querySelector<HTMLInputElement>('[data-record-expiry]')!;
    const burnInput = root.querySelector<HTMLInputElement>('[data-record-burn]')!;
    const status = root.querySelector<HTMLElement>('[data-record-settings-status]')!;
    const say = (text: string) => { status.textContent = text; };
    select.value = visibility;
    passwordRow.hidden = visibility !== 'password';
    select.onchange = () => { passwordRow.hidden = select.value !== 'password'; };
    root.querySelector<HTMLButtonElement>('[data-record-settings-cancel]')!.onclick = () => dialog.destroy();
    root.querySelector<HTMLButtonElement>('[data-record-settings-save]')!.onclick = async () => {
      const nextVisibility = select.value as 'link' | 'public' | 'password';
      if (!['link', 'public', 'password'].includes(nextVisibility)) { say(this.t('shareSettingsTitle')); return; }
      const nextPassword = password.value;
      if (nextVisibility === 'password' && !nextPassword && !record.hasPassword) {
        say(this.t('sharePasswordInvalid'));
        return;
      }
      const expiresAt = expiryInput.value ? new Date(expiryInput.value).getTime() : null;
      if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
        say(this.t('shareExpiryInvalid'));
        return;
      }
      try {
        await site.updateShareSettings(device, record.publicationId, {
          visibility: nextVisibility,
          ...(nextVisibility === 'password' && nextPassword ? { password: nextPassword } : {}),
          expiresAt,
          burnAfterRead: burnInput.checked,
        });
        showMessage(this.t('shareSettingsSaved'));
        dialog.destroy();
        reload();
      } catch (error) { say(this.errorText(error)); }
    };
  }

  private async toggleDraft(documentId: string, draft: boolean) {
    try {
      await setDraft(documentId, draft, this.transport);
      if (draft) this.showDraftStatus(documentId);
      else showMessage(this.t('draftUnmarked'));
    } catch (error) {
      showMessage(this.errorText(error), 4_000, 'error');
    }
  }

  private showDraftStatus(documentId: string) {
    this.draftDialog?.destroy();
    const { origin, device } = this.session.current;
    const dialog = new Dialog({ title: this.t('draftStatusTitle'), width: 'min(560px, 92vw)',
      content: `<div class="syp-dialog">
        <p>${this.t('draftMarked')}</p>
        <p data-draft-status role="status"></p>
        <div class="syp-actions">
          <button class="b3-button b3-button--outline" data-draft-retry type="button" hidden>${buttonIcon('iconRefresh')}${this.t('draftRetryStatus')}</button>
          <button class="b3-button b3-button--outline" data-draft-withdraw type="button" hidden>${buttonIcon('iconCloudOff')}${this.t('withdrawPost')}</button>
          <button class="b3-button" data-draft-done type="button">${buttonIcon('iconCheck')}${this.t('completeAction')}</button>
        </div>
      </div>`, destroyCallback: () => { if (this.draftDialog === dialog) this.draftDialog = undefined; } });
    this.draftDialog = dialog;
    const status = dialog.element.querySelector<HTMLElement>('[data-draft-status]')!;
    const retry = dialog.element.querySelector<HTMLButtonElement>('[data-draft-retry]')!;
    const withdraw = dialog.element.querySelector<HTMLButtonElement>('[data-draft-withdraw]')!;
    dialog.element.querySelector<HTMLButtonElement>('[data-draft-done]')!.onclick = () => dialog.destroy();
    const alive = () => this.draftDialog === dialog;
    const sameSite = () => this.session.current.origin === origin && this.session.current.device === device;
    const read = async () => {
      retry.hidden = withdraw.hidden = true;
      status.textContent = this.t('draftReadingStatus');
      try {
        if (!origin || !device) throw new Error(this.t('bindDeviceFirst'));
        if (!sameSite()) throw new Error(this.t('takeoverDeviceChanged'));
        const site = new PublishSite(origin, this.transport);
        const state = await site.getPostState(device, documentId);
        if (!alive()) return;
        if (state && state.readable === undefined) throw new SiteError('INVALID_RESPONSE');
        if (!state?.readable || !state.publicationId) {
          status.textContent = this.t(state?.status === 'withdrawn' ? 'withdrawPostDone' : 'draftNoReadablePost');
          return;
        }
        const publicationId = state.publicationId;
        const title = state.title || this.t('untitledDocument');
        status.textContent = this.t('draftStillOnline', { title });
        withdraw.hidden = false;
        withdraw.onclick = async () => {
          withdraw.disabled = true;
          try {
            if (!await this.confirmAction(this.t('draftWithdrawConfirm', { title }), this.describeImpact(site, device, publicationId)) || !alive()) return;
            if (!sameSite()) throw new Error(this.t('takeoverDeviceChanged'));
            await site.withdrawPost(device, publicationId);
            if (!alive()) return;
            withdraw.hidden = true;
            status.textContent = this.t('withdrawPostDone');
          } catch (error) {
            if (!alive()) return;
            withdraw.hidden = true;
            status.textContent = this.t('draftWithdrawFailed', { error: this.errorText(error) });
            retry.hidden = false;
          } finally { withdraw.disabled = false; }
        };
      } catch (error) {
        if (!alive()) return;
        status.textContent = this.t('draftStatusUnknown', { error: this.errorText(error) });
        retry.hidden = false;
      }
    };
    retry.onclick = () => void read();
    void read();
  }

  private confirmBlogPublish(title: string, groups: { label: string; titles: string[] }[], count: number,
    sources: readonly SourceDocument[] = [], summary = ''): Promise<boolean> {
    return new Promise((resolve) => {
      let confirmed = false;
      const events = new AbortController();
      const dialog = new Dialog({ title, width: 'min(540px, 94vw)',
        content: `<div class="syp-dialog">
          <div class="syp-preview" data-preview></div>
          <div class="syp-actions">
            <button class="b3-button b3-button--outline" data-cancel type="button">${buttonIcon('iconClose')}${this.t('cancel')}</button>
            <button class="b3-button" data-confirm type="button">${buttonIcon('iconCheck')}${count ? this.t('confirmBlogCount', { count }) : this.t('confirmAction')}</button>
          </div>
        </div>`,
        destroyCallback: () => {
          // 关闭按钮、取消与插件卸载都结束等待，同时清理按钮事件。
          events.abort();
          this.takeoverDialog = undefined;
          resolve(confirmed);
        } });
      this.takeoverDialog = dialog;
      const content = dialog.element.querySelector<HTMLElement>('[data-preview]')!;
      if (summary) {
        const detail = document.createElement('p');
        detail.className = 'syp-record-meta';
        detail.textContent = summary;
        content.append(detail);
      }
      for (const { label, titles } of groups) {
        const section = document.createElement('section');
        section.className = 'syp-section';
        const heading = document.createElement('p');
        heading.className = 'syp-document';
        heading.textContent = this.t('changeCount', { type: label, count: titles.length });
        const list = document.createElement('ul');
        for (const title of titles) {
          const item = document.createElement('li');
          // 标题来自笔记或站点，按文本写入，避免被当作弹窗 HTML 执行。
          item.textContent = title;
          list.append(item);
        }
        section.append(heading, list);
        content.append(section);
      }
      appendDynamicPreview(content, sources, this.t('dynamicSnapshotReview'));
      dialog.element.querySelector<HTMLButtonElement>('[data-confirm]')!.addEventListener('click', () => {
        confirmed = true;
        dialog.destroy();
      }, { signal: events.signal });
      dialog.element.querySelector<HTMLButtonElement>('[data-cancel]')!.addEventListener('click', () => dialog.destroy(),
        { signal: events.signal });
    });
  }

  /**
   * 先核对完整范围，静态正文未变时复用摘要，草稿不进入批次。
   * publish 全量发布并在确认后撤下缺席文章；update 只上线新增和修改。
   */
  private async publishTree(target: DocTreeTarget, mode: 'publish' | 'update' = 'publish',
    single = false) {
    if (this.blogBusy) return;
    const { origin, device } = this.session.current;
    if (!origin) { showMessage(this.t('saveSiteAddressFirst'), 4_000, 'error'); return; }
    if (!device) { showMessage(this.t('bindDeviceFirst'), 4_000, 'error'); return; }
    this.blogBusy = true;
    let stage: MessageKey = 'blogStageScan';
    let stageStarted = Date.now();
    const enterStage = (next: MessageKey) => { stage = next; stageStarted = Date.now(); };
    try {
      const root = await resolvePublishRoot(target, this.transport);
      showMessage(this.t('scanningDocumentTree'));
      const scanned = scanBlogTree(await fetchBlogTree(target.notebookId, this.transport, true), root.path);
      if (!scanned.length) throw new Error(this.t('documentRootNotConfirmed'));
      // 已发布列表的单条更新只处理选中的文章，不能把未发布的子文档一起带上线。
      const scoped = single ? scanned.filter((doc) => doc.id === target.id) : scanned;
      const docs = scoped.filter((doc) => !doc.draft);
      const drafts = scoped.filter((doc) => doc.draft);
      const skipped = drafts.length;
      const order = await fetchBlogSiblingOrder(target.notebookId, docs, this.transport);
      const site = new PublishSite(origin, this.transport);
      // 先确认设备仍有效再导出：撤销后不必等整棵树导完才报错。
      enterStage('blogStageDeviceBeforeExport');
      const beforeExport = await site.getDevice(device);
      // 文章地址只对单篇文档发布生效；整本笔记本没有固定地址。
      const documentId = target.kind === 'doc' ? target.id : undefined;
      const alias = documentId ? localStorage.getItem(aliasStorageKey(documentId))?.trim() || undefined : undefined;
      if (alias && !postAliasSchema.safeParse(alias).success) {
        throw new Error(this.t('articleAddressInvalid'));
      }
      enterStage('blogStagePackage');
      const batchTarget = { ...root, ...(alias ? { alias } : {}), ...(single ? { single: true } : {}) };
      const config = globalThis.window?.siyuan?.config as { system?: { kernelVersion?: string }; export?: unknown; lang?: string };
      const plan = await reviewBlogTree({ docs, order, target: batchTarget, device, site, storage: localStorage,
        onPreview: () => enterStage('blogStagePreview'),
        update: mode === 'update', epoch: beforeExport.epoch, transport: this.transport, untitled: this.t('untitledDocument'),
        format: config?.system?.kernelVersion ? JSON.stringify([config.system.kernelVersion, config.export, config.lang]) : '',
        progress: (doc, current, total) => {
          enterStage('blogStageExport');
          showMessage(this.t('exportProgress', { current, total, title: doc.title }));
        } });
      const { sources, preview } = plan;
      let batch = plan.batch;
      const stats = this.t('blogScanCounts', { scanned: scoped.length, exported: sources.length, rechecked: plan.rechecked });
      // 导出可能耗时，接管状态须以导出后的设备和站点为准。
      enterStage('blogStageDeviceAfterExport');
      const me = await site.getDevice(device);
      const epochKey = takeoverEpochKey(device.deviceId);
      const takeover = me.autoPublish && localStorage.getItem(epochKey) !== String(me.epoch);
      const sourceKey = `siyuan-publish:blog-published:${origin}:${device.deviceId}:${root.notebookId}:${root.path}`;
      const knownPublished = localStorage.getItem(sourceKey) === '1';
      enterStage('blogStagePreview');
      // 站点可能已恢复到首发前。本机记录只兼容未返回首发状态的旧站。
      // 已发布列表的单条更新只针对在线记录，不存在“首次发布”；否则会误弹首发确认并放开撤下。
      const firstPublish = single && mode !== 'publish' ? false : (preview.firstPublish ?? !knownPublished);
      if (preview.epoch !== me.epoch) throw new Error(this.t('takeoverDeviceChanged'));
      // 首发与设备接管都必须让作者看到清单；自动更新无人确认时跳过这两类情况。
      const updatesOnly = mode !== 'publish' && !firstPublish;
      const modifiedTitle = (entry: (typeof preview.modified)[number]) => {
        const title = entry.currentTitle === entry.title ? entry.title : `${entry.currentTitle} → ${entry.title}`;
        const reason: MessageKey = entry.change === 'title' ? 'blogChangeTitle' : entry.change === 'address' ? 'blogChangeAddress'
          : entry.change === 'multiple' ? 'blogChangeMultiple' : 'blogChangeContent';
        return `${title}（${this.t(reason)}）`;
      };
      const groups: { label: string; titles: string[] }[] = [];
      const zh = /^zh/i.test(globalThis.window?.siyuan?.config?.lang ?? '');
      if (firstPublish) {
        const articles = sources.filter(hasBlogBody);
        const articleIds = new Set(articles.map((source) => source.documentId));
        const folders = sources.filter((source) => !articleIds.has(source.documentId));
        groups.push(
          { label: zh ? '将发布' : 'Will publish', titles: articles.map((doc) => doc.title) },
          ...(folders.length ? [{ label: zh ? '仅作目录（无正文）' : 'Directory only (no article body)',
            titles: folders.map((doc) => doc.title) }] : []),
          { label: zh ? '将跳过' : 'Will skip', titles: drafts.map((doc) => {
            const reason = doc.ownDraft ? (zh ? '已标记为博客草稿' : 'Marked as a blog draft')
              : (zh ? '上级文档是博客草稿' : 'An ancestor is a blog draft');
            const title = doc.title || this.t('untitledDocument');
            return zh ? `${title}（${reason}）` : `${title} (${reason})`;
          }) },
          // 重叠来源已有文章时，首发也必须明确显示会撤下的旧文。
          ...(preview.withdrawn.length ? [{ label: this.t(mode === 'update' ? 'withdrawnPending' : 'withdrawn'), titles: preview.withdrawn.map((entry) => entry.title) }] : []),
        );
      } else if (updatesOnly) {
        // 只上线新增和修改；清单外的旧文章留在线上，等作者单独确认撤下。
        if (preview.added.length) groups.push({ label: this.t('added'), titles: preview.added.map((entry) => entry.title) });
        if (preview.modified.length) {
          groups.push({ label: this.t('modified'), titles: preview.modified.map(modifiedTitle) });
        }
        if (preview.withdrawn.length) {
          groups.push({ label: this.t('withdrawnPending'), titles: preview.withdrawn.map((entry) => entry.title) });
        }
      } else if (mode === 'publish') {
        groups.push(
          { label: this.t('added'), titles: preview.added.map((entry) => entry.title) },
          { label: this.t('modified'), titles: preview.modified.map(modifiedTitle) },
          { label: this.t('withdrawn'), titles: preview.withdrawn.map((entry) => entry.title) },
        );
      }
      const changedIds = new Set([...preview.added, ...preview.modified].map(({ documentId }) => documentId));
      if (!firstPublish) {
        const unchanged = docs.filter(row => !changedIds.has(row.id));
        if (unchanged.length) groups.push({ label: this.t('unchangedBlog'), titles: unchanged.map(row => row.title) });
        if (drafts.length) groups.push({ label: this.t('skippedBlogDrafts'), titles: drafts.map(({ title }) => title) });
      }
      if (updatesOnly && !changedIds.size) {
        plan.remember([]);
        showMessage([stats, this.t('noBlogUpdates'), preview.withdrawn.length
          ? this.t('changeCount', { type: this.t('withdrawnPending'), count: preview.withdrawn.length }) : ''].filter(Boolean).join(' · '), 6_000);
        return;
      }
      if (groups.length) {
        const title = firstPublish ? (zh ? '确认博客首发' : 'Review first blog publication')
          : updatesOnly ? this.t('updateBlog') : this.t(takeover ? 'confirmDeviceTakeover' : 'reviewBlogChanges');
        const count = sources.filter((source) => (!updatesOnly || changedIds.has(source.documentId)) && hasBlogBody(source)).length;
        if (!await this.confirmBlogPublish(title, groups, count,
          sources.filter((source) => (!updatesOnly || changedIds.has(source.documentId)) && hasBlogBody(source)), stats)) {
          showMessage(this.t('publishCanceled'));
          return;
        }
        enterStage('blogStageDeviceBeforeUpload');
        if ((await site.getDevice(device)).epoch !== me.epoch) {
          throw new Error(this.t('takeoverDeviceChanged'));
        }
      } else if (takeover) {
        showMessage(this.t('siteMatchesDevice'));
      }
      const submittedSources = updatesOnly ? selectChangedSources(sources, preview.added, preview.modified) : sources;
      // 作者可能停在确认页继续编辑。重查继承草稿、移动与资源，完整发布还要保证撤下清单没变。
      const currentTree = scanBlogTree(await fetchBlogTree(target.notebookId, this.transport, true), root.path);
      const fresh = single ? currentTree.filter(row => row.id === target.id) : currentTree;
      if (JSON.stringify(fresh) !== JSON.stringify(scoped)) throw new SiteError('SOURCE_CHANGED');
      const freshOrder = await fetchBlogSiblingOrder(target.notebookId, docs, this.transport);
      if (docs.some(doc => freshOrder.get(doc.id) !== order.get(doc.id))) throw new SiteError('SOURCE_CHANGED');
      await plan.verify(submittedSources);
      // 更新批次只上传新增和修改的正文；清单外文章由站点侧保留。
      if (updatesOnly) {
        enterStage('blogStagePackage');
        batch = await preparePostBatch(submittedSources, batchTarget, device);
      }
      const current = this.session.current;
      if (current.origin !== origin || current.device !== device) throw new Error(this.t('takeoverDeviceChanged'));
      this.session.track(batch.jobId);
      showMessage(this.t('uploadingContent'));
      enterStage('blogStageUpload');
      await site.submitShare(device, batch, { previewEpoch: preview.epoch, noWithdraw: mode === 'update', protectionVersion: beforeExport.protectionVersion });
      // 站点拒绝旧轮次的任务时，不把这次预览记为已完成接管确认。
      if (takeover) localStorage.setItem(epochKey, String(me.epoch));
      enterStage('blogStageResult');
      const end = Date.now() + 120_000;
      while (Date.now() < end) {
        const result = await site.getJob(device, batch.jobId);
        if (result.state === 'done' && 'posts' in result) {
          // 旧站不返回正文标记时，只对它确认处理成功的文档做本地判定。
          plan.remember(result.posts);
          if (result.posts.length !== submittedSources.length) {
            showMessage(this.t('blogPartial', { done: result.posts.length, total: submittedSources.length }), 10_000, 'error');
            return;
          }
          const legacyPosts = new Set(result.posts.filter((post) => post.hasBody === undefined).map((post) => post.documentId));
          const count = result.posts.filter((post) => post.hasBody).length +
            submittedSources.filter((source) => legacyPosts.has(source.documentId) && hasBlogBody(source)).length;
          // 不把空批次、只有目录或部分成功记成首发完成，重试仍可核对名单。
          if (!knownPublished && (!firstPublish || (count && result.posts.length === batch.manifest.documents.length))) {
            try { localStorage.setItem(sourceKey, '1'); } catch { /* 缓存失败不影响已上线的结果。 */ }
          }
          showMessage(updatesOnly ? this.t('publishedDocuments', { count, skipped: 0 })
            : this.t(skipped ? 'publishedDocumentsWithDrafts' : 'publishedDocuments', { count, skipped }), 6_000);
          return;
        }
        if (result.state === 'failed') throw new SiteError(result.errorCode);
        await wait(1_500);
      }
      throw new SiteError('POLL_TIMEOUT');
    } catch (error) {
      showMessage(this.t('blogStageFailed', { stage: this.t(stage), error: this.errorText(error),
        seconds: ((Date.now() - stageStarted) / 1000).toFixed(1) }), 15_000, 'error');
    } finally {
      this.blogBusy = false;
    }
  }

  /**
   * 分享面板。startMode 供首页快捷入口指定意图：
   * manage 直接打开「管理分享内容」，目标链接失效时只提示；new 明确另建链接，避免误更新已有分享。
   * workflowShare 由首页按相关链接接口精确传入，选择器据此标明跟随策略排除的分支。
   * proposedAdditions 是首页解除排除前已展示过的候选，只在本次确实读到且未排除时预勾选。
   */
  private open(source?: DocumentTarget | { title: string; afterBinding: () => void }, preferredShareUrl?: string, startMode?: 'manage' | 'new',
    initialWorkflow?: WorkflowShare, proposedAdditions: readonly string[] = []) {
    if (this.dialog) return;
    // 绑定只延续本窗口发起的核对。中途切换编辑器不能改变原文，也不能直接触发上传。
    const target = source && 'id' in source ? source : undefined;
    const binding = source && 'afterBinding' in source ? source : undefined;
    let discardReview = () => {};
    const dialog = new Dialog({ title: this.t('pluginTitle'), content: markup((key, params) => this.t(key, params)), width: target ? 'min(760px, 94vw)' : 'min(540px, 94vw)',
      destroyCallback: () => {
        discardReview();
        if (this.dialog === dialog) this.dialog = undefined;
      } });
    this.dialog = dialog;
    const root = dialog.element;
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
    const address = get<HTMLInputElement>('#syp-site');
    const bind = get<HTMLButtonElement>('[data-bind]');
    const testConnection = get<HTMLButtonElement>('[data-test-connection]');
    const connectionStatus = get('[data-connection-status]');
    const setup = get<HTMLButtonElement>('[data-setup]');
    const connection = get('[data-connection]');
    get<HTMLButtonElement>('[data-blog-navigation]').onclick = () => this.openBlogNavigation();
    const action = get<HTMLButtonElement>('[data-action]');
    const reset = get<HTMLButtonElement>('[data-reset]');
    const resend = get<HTMLButtonElement>('[data-resend]');
    const link = get<HTMLInputElement>('#syp-link');
    const status = get('[data-status]');
    let terminal = false;
    let missing = false;
    let reviewed: ReviewedShare | undefined;
    let reviewedSources: SourceDocument[] = [];
    let reviewedExpiry: number | undefined;
    let resultPassword = '';
    let resultBurn = false;
    let reader: Dialog | undefined;
    const alive = () => this.dialog === dialog;
    const say = (text: string) => { if (alive()) status.textContent = text; };
    address.value = this.session.current.origin;
    connectionStatus.textContent = this.checkedOrigin && this.checkedOrigin === this.session.current.origin
      ? this.t('connectionAvailable') : '';
    if (this.pairing?.state === 'claimed') say(this.t('pairingClaimUncertain'));
    const title = get('[data-title]');
    title.hidden = !target;
    title.textContent = target?.title ?? '';
    // 地址输入只对单篇文档有意义，整本笔记本发布时隐藏。
    const aliasInput = get<HTMLInputElement>('#syp-alias');
    const aliasRow = get('[data-alias-row]');
    const aliasHint = get('[data-alias-hint]');
    const autoUpdateRow = get('[data-autoupdate]');
    const autoUpdateText = get('[data-autoupdate-text]');
    const resumeAutoUpdate = get<HTMLButtonElement>('[data-resume]');
    aliasRow.hidden = !target;
    aliasHint.hidden = !target;
    if (target) aliasInput.value = localStorage.getItem(aliasStorageKey(target.id)) ?? '';
    aliasInput.addEventListener('input', () => {
      if (!target) return;
      const value = aliasInput.value.trim();
      // 清空表示回到文档 ID，不保留上次填写的地址。
      if (value) localStorage.setItem(aliasStorageKey(target.id), value);
      else localStorage.removeItem(aliasStorageKey(target.id));
    });
    get('[data-document]').hidden = !!target;
    get('[data-document]').textContent = binding ? this.t('continueAfterBinding', { title: binding.title })
      : target ? '' : this.t('selectDocumentDescription');
    get('[data-share-fields]').hidden = !target;
    get('[data-blog-settings]').hidden = !target;
    const scopeOptions = Array.from(root.querySelectorAll<HTMLInputElement>('input[name="syp-scope"]'));
    const scope = () => (scopeOptions.find((input) => input.checked)?.value ?? 'doc') as PublishManifest['target']['scope'];
    const visibility = get<HTMLSelectElement>('#syp-visibility');
    const password = get<HTMLInputElement>('#syp-password');
    const expiry = get<HTMLSelectElement>('#syp-expiry');
    const expiryDate = get<HTMLInputElement>('#syp-expiry-date');
    const burn = get<HTMLInputElement>('#syp-burn');
    const actionHint = get('[data-action-hint]');
    const shareTarget = get<HTMLSelectElement>('#syp-share-target');
    const lookupStatus = get('[data-share-lookup]');
    const reloadShares = get<HTMLButtonElement>('[data-share-reload]');
    const newLink = 'new';
    let shares: DocumentShare[] = [];
    let shareLookup: 'loading' | 'ready' | 'failed' = 'loading';
    let lookupRequest = 0;
    const selectedShare = () => shares.find(({ shareUrl }) => shareUrl === shareTarget.value);
    const autoShare = get<HTMLInputElement>('[data-share-auto]');
    const autoShareRow = get('[data-share-auto-row]');
    const autoShareStatus = get('[data-share-auto-status]');
    const autoGroup = get<HTMLFieldSetElement>('[data-share-auto-group]');
    const configHelp = get<HTMLDetailsElement>('[data-config-help]');
    const configSummary = get('[data-config-summary]');
    const copyBackground = get<HTMLButtonElement>('[data-copy-background]');
    copyBackground.onclick = () => void this.copyBackgroundConfig();
    let shareAutoBusy = false;
    let shareAutoRequest = 0;
    let newShareAuto = false;
    const creatingShare = () => !selectedShare() &&
      (shareTarget.value === newLink || (shareLookup === 'ready' && shares.length === 0));
    const saveShareAuto = async (entry: AutoShareEntry, enabled: boolean, selected?: DocumentShare) => {
      const stored = await this.loadData(autoSharesFile);
      if (selected && (!alive() || selectedShare() !== selected)) return;
      if (this.session.current.origin !== entry.origin || this.session.current.device?.deviceId !== entry.deviceId) {
        throw new SiteError('AUTH_REQUIRED');
      }
      // 写入只替换这条开关，保留同一文档的其他链接以及别的设备配置。
      await this.saveData(autoSharesFile, setAutoShareFlags(stored, entry, { body: enabled }));
    };
    const shareAutoEntry = (): AutoShareEntry | undefined => {
      const { origin, device } = this.session.current;
      const publicationId = selectedShare()?.publicationId;
      if (origin && device && target && publicationId) {
        return { origin, deviceId: device.deviceId, publicationId, documentId: target.id, notebookId: target.notebookId };
      }
    };
    const loadShareAuto = async () => {
      const request = ++shareAutoRequest;
      const entry = shareAutoEntry();
      const share = selectedShare();
      autoGroup.hidden = true;
      configHelp.hidden = autoShareRow.hidden = autoShareStatus.hidden = copyBackground.hidden = true;
      if (!alive() || getFrontend().includes('mobile')) return;
      // 内核状态文件是密钥是否可用的唯一依据；只有当前站点+设备的记录才算数。
      const status = await this.loadData(autoShareStatusFile).catch(() => undefined);
      if (!alive() || request !== shareAutoRequest) return;
      const { origin: currentOrigin, device: currentDevice } = this.session.current;
      if (currentOrigin && currentDevice) this.bindBackgroundVerification(root, currentDevice, currentOrigin, refreshShareAuto);
      const shareStatus = readShareStatus(status, currentOrigin && currentDevice
        ? { origin: currentOrigin, deviceId: currentDevice.deviceId } : undefined);
      const checked = this.backgroundCheck;
      const localResult = checked && checked.origin === currentOrigin && checked.deviceId === currentDevice?.deviceId ? checked.result : undefined;
      // 同步来的运行记录用于展示错误，只有本次客户端与本机内核的握手能确认配置。
      const secretReady = localResult === 'ready';
      // 分组只在确有开关可操作时出现；按钮和说明只在未配置密钥时展开，避免日常一直占位。
      const showGroup = () => { autoGroup.hidden = false; };
      const setConfigHelp = (needed: boolean) => {
        configHelp.hidden = false;
        configHelp.open = needed;
        configSummary.textContent = this.t(needed ? 'configHelpTitle' : 'configHelpSummaryDone');
      };
      if (creatingShare() && target && this.session.current.device) {
        showGroup();
        autoShareRow.hidden = false;
        autoShareStatus.hidden = !newShareAuto;
        copyBackground.hidden = false;
        autoShare.checked = newShareAuto;
        autoShare.disabled = this.busy;
        // 新建时状态缺失按首次使用引导；只有明确属于本机的 ready 才说“就绪”。
        autoShareStatus.textContent = this.t(secretReady ? 'shareAutoStateReady' :
          localResult === 'other-device' || shareStatus.kind === 'other-device' ? 'shareAutoStateOtherDevice' :
          localResult === 'unconfigured' ? 'shareAutoStateUnconfigured' : 'shareAutoStateUnknown');
        if (newShareAuto) setConfigHelp(!secretReady);
        return;
      }
      if (!share) return;
      if (!entry || !share.automaticShare) {
        showGroup();
        autoShareStatus.hidden = false;
        autoShareStatus.textContent = this.t('shareAutoUnavailable');
        return;
      }
      const stored = await this.loadData(autoSharesFile);
      if (!alive() || request !== shareAutoRequest) return;
      autoShare.checked = readAutoShares(stored, entry.origin, entry.deviceId).some((item) => item.publicationId === entry.publicationId && autoShareFlags(item).body);
      showGroup();
      autoShareRow.hidden = !share.membersComplete && !autoShare.checked;
      autoShare.disabled = this.busy || shareAutoBusy || (!share.membersComplete && !autoShare.checked);
      autoShareStatus.hidden = autoShareRow.hidden;
      copyBackground.hidden = autoShareRow.hidden;
      // 已配置只需步骤可查；未配置或身份不符时展开引导。
      setConfigHelp(autoShare.checked && !secretReady);
      const code = shareStatus.kind === 'ready' ? shareStatus.failures[entry.publicationId] : undefined;
      autoShareStatus.textContent = this.t(
        localResult === 'unconfigured' ? 'shareAutoStateUnconfigured' : localResult === 'invalid' ? 'homeVerifyInvalid' :
        localResult === 'timeout' ? 'homeVerifyTimeout' : localResult === 'unreachable' ? 'backgroundUnreachable' :
        !secretReady && (localResult === 'other-device' || shareStatus.kind === 'other-device') ? 'shareAutoStateOtherDevice' :
        !secretReady && !code ? 'shareAutoStateUnknown' : !autoShare.checked ? 'shareAutoStateOff' : code ?
        (code === 'DYNAMIC_SCOPE_EXPANDED' ? 'backgroundScopeExpanded' : code === 'DYNAMIC_UNSUPPORTED' ? 'dynamicSnapshotUnsupported' :
        code === 'SHARE_MEMBERS_CHANGED' || code === 'BASE_CONFLICT' ? 'shareAutoReview' :
        code === 'SHARE_INACTIVE' || code === 'NOT_FOUND' ? 'shareUpdateUnavailable' :
        code === 'SHARE_AUTO_UNAVAILABLE' ? 'shareAutoUnavailable' :
        code === 'AUTH_REQUIRED' || code === 'DEVICE_REVOKED' ? 'backgroundAuthFailed' :
        code === 'UNREACHABLE' ? 'backgroundUnreachable' : 'shareAutoFailed') : 'shareAutoStateOn');
    };
    const refreshShareAuto = () => void loadShareAuto().catch((error) => { if (alive()) showMessage(this.errorText(error), 4_000, 'error'); });
    autoShare.onchange = async () => {
      if (this.busy) return;
      if (creatingShare()) {
        // 新建时只记意愿，发布成功并核对返回的链接后才写入授权。
        newShareAuto = autoShare.checked;
        refreshShareAuto();
        return;
      }
      const entry = shareAutoEntry();
      const share = selectedShare();
      const enabled = autoShare.checked;
      if (!entry || !share?.automaticShare || (enabled && !share.membersComplete) || shareAutoBusy) return;
      shareAutoBusy = autoShare.disabled = true;
      try {
        await saveShareAuto(entry, enabled, share);
      } catch (error) { if (alive()) showMessage(this.errorText(error), 4_000, 'error'); }
      finally { shareAutoBusy = false; refreshShareAuto(); }
    };
    const reviewList = get('[data-share-list]');
    const addMembers = get<HTMLButtonElement>('[data-share-add]');
    const backToMembers = get<HTMLButtonElement>('[data-share-back]');
    type Member = { documentId: string; title: string; treePath?: string };
    let originalMembers: Member[] = [];
    let candidates: Member[] = [];
    const selectedMembers = new Set<string>();
    let memberErrors: string[] = [];
    let draftMembers = new Set<string>();
    // 「管理分享内容」整窗选择器的草稿；勾选只改本地状态，核对并确认后才提交。
    const pickerElement = get('[data-picker]');
    const pickerTools = get('[data-picker-tools]');
    const pickerTitle = get('[data-picker-title]');
    const pickerLink = get('[data-picker-link]');
    const pickerSearch = get<HTMLInputElement>('[data-picker-search]');
    const pickerChanges = get<HTMLInputElement>('[data-picker-changes]');
    const pickerReload = get<HTMLButtonElement>('[data-picker-reload]');
    const pickerStatus = get('[data-picker-status]');
    const pickerPolicy = get('[data-picker-policy]');
    const pickerList = get('[data-picker-list]');
    const pickerDynamic = get('[data-picker-dynamic]');
    const pickerSummary = get('[data-picker-summary]');
    const pickerCount = get('[data-picker-count]');
    const pickerAction = get<HTMLButtonElement>('[data-picker-action]');
    const pickerBack = get<HTMLButtonElement>('[data-picker-back]');
    const pickerCancel = get<HTMLButtonElement>('[data-picker-cancel]');
    let pickerOpen = false;
    let pickerState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
    let pickerMessage = '';
    let pickerRows: SharePickerRow[] = [];
    // 线上新增但本地树暂时没有的成员：重算后仍要能随草稿提交，不能因不在树上被丢掉。
    const pickerExtras = new Map<string, SharePickerMember>();
    let pickerConflicts: SharePickerConflict[] = [];
    let pickerRequest = 0;
    let reviewedShareUrl = '';
    // 上传被明确拒绝或响应不确定时保留核对页，原地显示错误并允许重试。
    let uploadFailed = false;
    // 首页解除排除后带入的候选只预勾一次；作者之后的勾选和核对仍然有效。
    let pickerSeeded = false;
    // 首页传入选中文档的相关链接；跟进策略只影响标记和整支勾选，不改变旧站行为。
    let workflow = initialWorkflow;
    const baselineIds = () => new Set(originalMembers.map(({ documentId }) => documentId));
    // 提交用的成员顺序沿用 picker 的思源真实层级；未打开过选择器时仍是原清单。
    const selectedMemberList = (ids: ReadonlySet<string>) => {
      const base: readonly SharePickerMember[] = pickerRows.length ? pickerRows : [...originalMembers, ...candidates];
      const known = new Set(base.map(({ documentId }) => documentId));
      const merged = [...base, ...[...pickerExtras.values()].filter(({ documentId }) => !known.has(documentId))];
      return merged.filter(({ documentId }) => ids.has(documentId))
        .map(({ documentId, title, treePath }) => ({ documentId, title, ...(treePath ? { treePath } : {}) }));
    };
    const readReviewDrafts = async (sources: readonly SourceDocument[], transport: typeof fetch) => {
      // 单篇导出可能没有携带内部路径，读回路径才能标出继承自上级的博客草稿。
      const paths = await Promise.all(sources.map(async (source) => source.treePath?.slice(1).split('/') ??
        (await resolvePublishRoot({ kind: 'doc', id: source.documentId, notebookId: source.notebookId }, transport))
          .path.slice(1).split('/')));
      const drafts = await fetchDrafts([...new Set(paths.flat())], transport);
      return new Set(sources.filter((_, index) => paths[index]!.some((id) => drafts.has(id)))
        .map(({ documentId }) => documentId));
    };
    for (const days of [1, 7, 30]) {
      expiry.querySelector<HTMLOptionElement>(`option[value="${days}"]`)!.textContent = this.t('shareExpiryDays', { count: days });
    }
    const shareControls = [...scopeOptions, visibility, password, expiry, expiryDate, burn];
    const readerButton = get<HTMLButtonElement>('[data-share-reader]');
    const pickerReader = get<HTMLButtonElement>('[data-picker-reader]');
    readerButton.onclick = pickerReader.onclick = () => {
      const { origin, device } = this.session.current;
      if (!reviewed || !device || reader || this.busy) return;
      let cleanup = () => {};
      const previewDialog = new Dialog({ title: this.t('reviewAfter'), width: 'min(1120px, 94vw)',
        content: '<div class="syp-dialog syp-share-reader"></div>',
        destroyCallback: () => { cleanup(); reader = undefined; } });
      reader = previewDialog;
      cleanup = showSharePreview(previewDialog.element.querySelector<HTMLElement>('.syp-share-reader')!,
        reviewed.manifest, reviewedSources, new PublishSite(origin, this.transport), device,
        (key, params) => this.t(key, params), reason => this.errorText(reason), () => previewDialog.destroy());
    };
    const previewTitle = get('[data-share-preview-title]');
    const dynamicPreview = document.createElement('div');
    dynamicPreview.className = 'syp-preview';
    get('[data-share-fields]').append(dynamicPreview);
    const previewCount = get('[data-share-count]');
    type PreviewDocument = Pick<PublishManifest['documents'][number], 'documentId' | 'title' | 'hpath' | 'treePath'>;
    let preparation: AbortController | undefined;
    let previewRequest: AbortController | undefined;
    let preview: PreviewDocument[] = [];
    let previewMessage = '';
    const paintPreview = () => {
      const update = selectedShare();
      const docs = reviewed?.manifest.documents ?? preview;
      previewTitle.textContent = this.t(reviewed ? 'shareReviewTitle' : update ? 'shareOriginalMembers' : 'shareDirectory');
      previewCount.textContent = memberErrors.length ? memberErrors.join('\n')
        : docs.length ? this.t('shareReviewCount', { count: docs.length }) : previewMessage;
      reviewList.textContent = '';
      dynamicPreview.textContent = '';
      appendDynamicPreview(dynamicPreview, reviewedSources, this.t('dynamicSnapshotReview'));
      if (update) {
        const previousIds = new Set(originalMembers.map(({ documentId }) => documentId));
        const currentIds = new Set(docs.map(({ documentId }) => documentId));
        const rows = reviewed
          ? [...docs, ...originalMembers.filter(({ documentId }) => !currentIds.has(documentId))]
          : [...originalMembers, ...candidates];
        for (const member of rows) {
          const { documentId, title } = member;
          const row = document.createElement('li');
          const previous = previousIds.has(documentId);
          if (reviewed) {
            const type = !currentIds.has(documentId) ? 'shareMemberRemoved' : previous ? 'shareMemberKept' : 'shareMemberAdded';
            const draft = currentIds.has(documentId) && draftMembers.has(documentId) ? this.t('shareDraftBadge') : '';
            row.textContent = this.t(type, { title }) + draft;
          } else {
            const label = document.createElement('label');
            const choice = document.createElement('input');
            choice.type = 'checkbox';
            choice.dataset.member = documentId;
            choice.checked = selectedMembers.has(documentId);
            choice.disabled = this.busy || !update.membersComplete || documentId === target?.id;
            choice.addEventListener('change', () => {
              if (choice.checked) selectedMembers.add(documentId);
              else selectedMembers.delete(documentId);
              memberErrors = [];
              preview = [...originalMembers, ...candidates].filter(({ documentId }) => selectedMembers.has(documentId))
                .map((member) => ({ ...member, hpath: '' }));
              previewCount.textContent = this.t('shareReviewCount', { count: preview.length });
            });
            label.append(choice, document.createTextNode(title || this.t('untitledDocument')));
            row.append(label);
          }
          reviewList.append(row);
        }
        return;
      }
      // 只对同批次中有父级的文档缩进，分享子树不受笔记本绝对层级影响。
      const paths = new Set(docs.map((doc) => doc.treePath).filter(Boolean));
      for (const doc of docs) {
        let depth = 0;
        let path = doc.treePath ?? '';
        while (path.lastIndexOf('/') > 0) {
          path = path.slice(0, path.lastIndexOf('/'));
          if (paths.has(path)) depth++;
        }
        const row = document.createElement('li');
        row.setAttribute('style', `padding-inline-start:${12 + Math.min(depth, 5) * 14}px`);
        row.title = doc.hpath;
        row.dataset.current = String(doc.documentId === target?.id);
        row.textContent = doc.title + (reviewed && draftMembers.has(doc.documentId) ? this.t('shareDraftBadge') : '');
        reviewList.append(row);
      }
    };
    const abortableTransport = (controller: AbortController): typeof fetch => (input, init) => {
      controller.signal.throwIfAborted();
      return this.transport(input, { ...init, signal: init?.signal
        ? AbortSignal.any([controller.signal, init.signal]) : controller.signal });
    };
    const refreshPreview = async () => {
      if (!target || !alive()) return;
      previewRequest?.abort();
      if (selectedShare()) {
        preview = [...originalMembers, ...candidates].filter(({ documentId }) => selectedMembers.has(documentId))
          .map((member) => ({ ...member, hpath: '' }));
        previewMessage = '';
        paintPreview();
        return;
      }
      const currentScope = scope();
      preview = currentScope === 'doc' ? [{ documentId: target.id, title: target.title, hpath: '' }] : [];
      previewMessage = this.t('scanningDocumentTree');
      paintPreview();
      if (currentScope === 'doc') return;
      const controller = new AbortController();
      previewRequest = controller;
      try {
        const docs = await previewShareDocuments(target.id, target.notebookId, currentScope,
          abortableTransport(controller), this.t('untitledDocument'));
        if (!alive() || controller.signal.aborted) return;
        preview = docs;
      } catch (error) {
        if (!alive() || controller.signal.aborted) return;
        previewMessage = this.errorText(error);
      } finally {
        if (previewRequest === controller) previewRequest = undefined;
      }
      if (alive() && !controller.signal.aborted) paintPreview();
    };
    const clearReview = () => {
      // 切换选项或关闭面板时释放上一批尚未确认的正文和附件。
      reader?.destroy();
      resultPassword = '';
      preparation?.abort();
      reviewed = undefined;
      reviewedSources = [];
      reviewedExpiry = undefined;
      reviewedShareUrl = '';
      pickerConflicts = [];
      uploadFailed = false;
      if (alive() && target) paintPreview();
    };
    discardReview = () => {
      previewRequest?.abort();
      clearReview();
      password.value = '';
    };
    const pickerRowElement = (row: SharePickerRow, disabled: boolean, excluded: ReadonlySet<string>, selectable: readonly SharePickerRow[]) => {
      const item = document.createElement('li');
      item.dataset.member = row.documentId;
      item.dataset.current = String(row.documentId === target?.id);
      item.dataset.status = row.online ? 'shared' : 'candidate';
      item.setAttribute('style', `padding-inline-start:${12 + Math.min(row.depth, 6) * 14}px`);
      item.title = row.hpath || row.title;
      const label = document.createElement('label');
      const choice = document.createElement('input');
      choice.type = 'checkbox';
      // 主题可能把勾选框画成不可见；显式给尺寸，触屏和键盘都能命中。
      choice.setAttribute('style', checkboxStyle);
      choice.dataset.member = row.documentId;
      choice.checked = selectedMembers.has(row.documentId);
      const isExcluded = excluded.has(row.documentId);
      // 根文档是链接本身；未在线的排除分支不能在这里重新纳入，已在线成员仍可手动移除。
      choice.disabled = disabled || row.documentId === target?.id || (isExcluded && !row.online);
      if (row.documentId === target?.id) choice.title = this.t('sharePickerRootLocked');
      else if (isExcluded && !row.online) choice.title = this.t('sharePickerExcludedBranch');
      choice.addEventListener('change', () => {
        if (!target || choice.disabled) return;
        setSharePickerDocument(selectedMembers, target.id, row.documentId, choice.checked);
        pickerConflicts = [];
        pickerMessage = '';
        memberErrors = [];
        paintPreview();
        render();
      });
      const title = document.createElement('span');
      title.className = 'syp-picker-title';
      title.textContent = row.title || this.t('untitledDocument');
      label.append(choice, title);
      const selected = selectedMembers.has(row.documentId);
      // 排除行单独写「已排除」；其余行逐行标明已分享/待加入/待移除/可加入。
      const badge = isExcluded && !(row.online && !selected) ? { key: 'sharePickerBadgeExcluded' as const, value: 'excluded' }
        : selected ? (row.online ? { key: 'sharePickerBadgeShared' as const, value: 'shared' }
          : { key: 'sharePickerBadgeAdded' as const, value: 'added' })
        : row.online ? { key: 'sharePickerBadgeRemoved' as const, value: 'removed' }
        : { key: 'sharePickerBadgeAvailable' as const, value: 'available' };
      const mark = document.createElement('span');
      mark.className = 'syp-picker-badge';
      mark.dataset.badge = badge.value;
      mark.textContent = this.t(badge.key);
      label.append(mark);
      // 已移出本地树的线上成员仍要显示，明确它不在当前目录。
      if (row.online && !row.local) {
        const outside = document.createElement('span');
        outside.className = 'syp-picker-badge';
        outside.dataset.badge = 'outside';
        outside.textContent = this.t('sharePickerOutsideTree');
        label.append(outside);
      }
      item.append(label);
      // 整支勾选只对确有后代的目录行出现，叶子行保持单一勾选目标。
      const descendants = pickerRows.filter((candidate) => !!row.treePath && !!candidate.treePath &&
        candidate.treePath.startsWith(`${row.treePath}/`));
      if (row.treePath && descendants.length) {
        // 排除分支不能通过整支勾选重新纳入；先回首页链接设置解除排除。
        const branchBlocked = isExcluded || ![row, ...descendants].some((candidate) =>
          candidate.documentId !== target?.id && !excluded.has(candidate.documentId));
        const branchSelected = sharePickerRowState(selectable, selectedMembers, row) === 'checked';
        const branch = document.createElement('button');
        branch.type = 'button';
        branch.className = 'b3-button b3-button--text syp-picker-branch';
        branch.dataset.branch = row.documentId;
        branch.textContent = this.t(branchSelected ? 'sharePickerClearBranch' : 'sharePickerBranch');
        branch.disabled = disabled || branchBlocked;
        branch.title = branchBlocked ? this.t('sharePickerExcludedBranch') : '';
        branch.setAttribute('aria-label', this.t('sharePickerToggleBranch', { title: row.title }));
        branch.onclick = () => {
          if (!target || branch.disabled) return;
          // 父级仍能整支选择，跳过已排除的子支与未来后代。
          setSharePickerBranch(selectable, selectedMembers, target.id, row, !branchSelected);
          pickerConflicts = [];
          pickerMessage = '';
          memberErrors = [];
          paintPreview();
          render();
        };
        item.append(branch);
      }
      return item;
    };
    const paintPicker = () => {
      if (!pickerOpen || !target) return;
      const update = selectedShare();
      const baseline = baselineIds();
      const reviewing = !!reviewed;
      const disabled = this.busy || !update?.membersComplete;
      const counts = sharePickerCounts(pickerRows, selectedMembers, baseline);
      const excluded = sharePickerExcludedIds(pickerRows,
        workflow && workflow.workflow.enabled ? workflow.workflow.excludedIds : []);
      const selectable = pickerRows.filter((row) => !excluded.has(row.documentId));
      const available = selectable.filter((row) => row.local && !row.online && !selectedMembers.has(row.documentId)).length;
      pickerTitle.textContent = this.t(reviewed ? 'sharePickerReviewChanges' : 'sharePickerTitle');
      // 优先显示作者可见的链接备注名；旧站没有备注时退回完整地址。
      pickerLink.textContent = workflow && update && workflow.shareUrl === update.shareUrl && workflow.remark
        ? workflow.remark : update?.shareUrl ?? '';
      pickerLink.title = update?.shareUrl ?? '';
      pickerTools.hidden = reviewing;
      pickerReload.hidden = pickerState !== 'failed';
      pickerPolicy.hidden = !excluded.size;
      pickerPolicy.textContent = excluded.size ? this.t('sharePickerExcludedHint') : '';
      pickerSummary.hidden = reviewing || counts.added > 0 || counts.removed > 0;
      pickerSummary.textContent = this.t('sharePickerSummary', { shared: baseline.size, available });
      pickerCount.textContent = this.t('sharePickerCount', {
        original: counts.original, added: counts.added, removed: counts.removed, total: counts.total,
      });
      pickerStatus.textContent = pickerMessage || (pickerState === 'loading' ? this.t('sharePickerLoading') : '');
      pickerList.textContent = '';
      pickerDynamic.textContent = '';
      pickerList.hidden = pickerState !== 'ready' && !reviewed;
      if (reviewed) {
        // 动态快照跟随本次核对结果展示，不能只留在被整窗遮住的旧面板里。
        appendDynamicPreview(pickerDynamic, reviewedSources, this.t('dynamicSnapshotReview'));
        if (pickerConflicts.length) {
          // 实质冲突只列真正变化的文档，作者核对一次后即可确认。
          for (const conflict of pickerConflicts) {
            const item = document.createElement('li');
            item.className = 'syp-picker-conflict';
            item.textContent = this.t(conflict.change === 'added' ? 'sharePickerConflictAdded' : 'sharePickerConflictRemoved',
              { title: conflict.title || this.t('untitledDocument') });
            pickerList.append(item);
          }
        } else {
          const currentIds = new Set(reviewed.manifest.documents.map(({ documentId }) => documentId));
          const added = reviewed.manifest.documents.filter((doc) => !baseline.has(doc.documentId));
          const kept = reviewed.manifest.documents.filter((doc) => baseline.has(doc.documentId));
          const removed = originalMembers.filter((member) => !currentIds.has(member.documentId));
          // 新增/移除优先占位；保留项折叠，避免长清单淹没本次变化。
          for (const doc of added) {
            const item = document.createElement('li');
            item.textContent = this.t('shareMemberAdded', { title: doc.title }) +
              (draftMembers.has(doc.documentId) ? this.t('shareDraftBadge') : '');
            pickerList.append(item);
          }
          for (const member of removed) {
            const item = document.createElement('li');
            item.textContent = this.t('shareMemberRemoved', { title: member.title });
            pickerList.append(item);
          }
          if (kept.length) {
            const item = document.createElement('li');
            item.className = 'syp-picker-kept';
            const details = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = this.t('sharePickerKeptSummary', { count: kept.length });
            const list = document.createElement('ul');
            list.className = 'syp-picker-kept-list';
            for (const doc of kept) {
              const row = document.createElement('li');
              row.textContent = this.t('shareMemberKept', { title: doc.title }) +
                (draftMembers.has(doc.documentId) ? this.t('shareDraftBadge') : '');
              list.append(row);
            }
            details.append(summary, list);
            item.append(details);
            pickerList.append(item);
          }
        }
      } else if (pickerState === 'ready') {
        const rows = filterSharePickerRows(pickerRows, pickerSearch.value, pickerChanges.checked, selectedMembers, baseline);
        // 没有可加入的文档和搜索无结果分别说明，避免空白树让人以为加载失败。
        if (!pickerMessage && !pickerSearch.value.trim() && !pickerChanges.checked && !counts.added && !available) {
          pickerStatus.textContent = this.t('sharePickerNoCandidates');
        } else if (!rows.length) {
          pickerStatus.textContent = this.t('sharePickerNoMatches');
        }
        for (const row of rows) pickerList.append(pickerRowElement(row, disabled, excluded, selectable));
      }
      pickerSearch.disabled = disabled;
      pickerChanges.disabled = disabled;
      pickerReload.disabled = disabled;
      setButtonLabel(pickerBack, reviewing ? this.t('sharePickerBack') : this.t('sharePickerExit'));
      // 任务失败或响应不确定时，同一核对页直接提供重试入口。
      const currentJob = this.session.current.jobId;
      const retryPending = !!currentJob && (terminal || missing || uploadFailed) &&
        !!reviewed && reviewed.jobId === currentJob;
      setButtonLabel(pickerAction, this.t(retryPending ? 'retryUpload' : reviewing ? 'shareConfirmUpdate' : 'sharePickerReviewChanges'));
      pickerAction.disabled = disabled || (!reviewing && (pickerState !== 'ready' || counts.added + counts.removed === 0));
      pickerCancel.disabled = this.busy;
    };
    const openPicker = async () => {
      const update = selectedShare();
      if (!target || !update?.membersComplete || pickerState === 'loading') return;
      pickerOpen = true;
      pickerConflicts = [];
      pickerMessage = '';
      const request = ++pickerRequest;
      pickerState = 'loading';
      render();
      const pickerScope: 'tree' | 'notebook' = workflow && workflow.workflow.scope === 'notebook' ? 'notebook' : 'tree';
      try {
        const docs = await previewShareDocuments(target.id, target.notebookId, pickerScope, this.transport, this.t('untitledDocument'));
        if (!alive() || request !== pickerRequest || !pickerOpen) return;
        // 同级次序必须来自思源；读取失败时不用标题顺序冒充真实顺序。
        const order = await fetchBlogSiblingOrder(target.notebookId,
          docs.map(({ documentId, treePath, hpath, title }) => ({
            id: documentId, path: `${treePath}.sy`, hpath, title, ownDraft: false,
          })), this.transport);
        if (!alive() || request !== pickerRequest || !pickerOpen) return;
        pickerRows = buildSharePickerRows(docs, originalMembers, target.id, order, pickerScope);
        // 首页解除排除后带入的候选：仅本次实际读到、在当前范围且未排除的才预勾选。
        if (!pickerSeeded) {
          pickerSeeded = true;
          const excluded = sharePickerExcludedIds(pickerRows,
            workflow && workflow.workflow.enabled ? workflow.workflow.excludedIds : []);
          for (const documentId of proposedAdditions) {
            const row = pickerRows.find((candidate) => candidate.documentId === documentId);
            if (row?.local && !row.online && !excluded.has(documentId)) selectedMembers.add(documentId);
          }
        }
        // 右栏沿用原清单；候选只包含本地树里尚未分享的文档。
        candidates = pickerRows.filter((row) => row.local && !row.online)
          .map(({ documentId, title, treePath }) => ({ documentId, title, ...(treePath ? { treePath } : {}) }));
        pickerState = 'ready';
      } catch (error) {
        if (!alive() || request !== pickerRequest || !pickerOpen) return;
        pickerState = 'failed';
        pickerMessage = this.t('sharePickerFailed', { error: this.errorText(error) });
      }
      if (!alive() || request !== pickerRequest || !pickerOpen) return;
      paintPreview();
      render();
    };
    pickerReload.onclick = () => void openPicker();
    pickerCancel.onclick = () => dialog.destroy();
    pickerBack.onclick = () => {
      if (this.busy) return;
      const { jobId, device, origin } = this.session.current;
      if (reviewed && device && jobId === reviewed.jobId) {
        void run(async () => {
          // 上次响应可能丢了。只有确认任务不存在或已失败，才允许编辑后生成另一份清单。
          const site = new PublishSite(origin, this.transport);
          const job = await site.getJob(device, jobId).catch((error: unknown) => {
            if (error instanceof SiteError && error.code === 'NOT_FOUND') return undefined;
            throw error;
          });
          if (!alive()) return;
          if (job && job.state !== 'failed') { await follow(site, device, jobId, true, true); return; }
          this.session.track(null);
          this.pending = undefined;
          missing = terminal = false;
          pickerMessage = '';
          clearReview();
        });
        return;
      }
      if (reviewed) {
        clearReview();
        pickerMessage = '';
        paintPreview();
        render();
        return;
      }
      pickerOpen = false;
      pickerRequest++;
      pickerMessage = '';
      render();
    };
    pickerSearch.addEventListener('input', () => paintPicker());
    pickerChanges.addEventListener('change', () => paintPicker());
    const readAccess = (): ShareAccessInput => {
      const expiresAt = expiry.value === 'never' ? undefined : expiry.value === 'custom'
        ? new Date(expiryDate.value).getTime() : Date.now() + Number(expiry.value) * 86_400_000;
      if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) {
        throw new Error(this.t('shareExpiryInvalid'));
      }
      const access = shareAccessInputSchema.safeParse({ visibility: visibility.value,
        ...(visibility.value === 'password' ? { password: password.value } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        burnAfterRead: burn.checked });
      if (!access.success) throw new Error(this.t('sharePasswordInvalid'));
      return access.data;
    };
    get<HTMLButtonElement>('[data-close]').onclick = () => dialog.destroy();
    get<HTMLButtonElement>('[data-result-done]').onclick = () => {
      try { this.session.track(null); } catch (error) { say(this.errorText(error)); return; }
      dialog.destroy();
    };
    const copyPassword = get<HTMLButtonElement>('[data-copy-password]');
    copyPassword.onclick = async () => {
      if (!resultPassword || !link.value) return;
      try {
        await navigator.clipboard.writeText(resultPassword);
        say(this.t('sharePasswordCopied'));
      } catch { say(this.t('sharePasswordCopyFailed')); }
    };
    get<HTMLButtonElement>('[data-result-open]').onclick = async () => {
      if (!link.value || (resultBurn && !await this.confirmAction(this.t('reviewBurnNotice')))) return;
      if (alive()) this.openExternal(link.value);
    };

    /**
     * 恢复历史版本后服务端会暂停该文章的自动更新（D34）。
     * 状态读取失败不阻塞发布主流程，只在确认暂停时展示。
     */
    const refreshPostState = async (): Promise<void> => {
      const { origin, device } = this.session.current;
      if (!target || !device || !origin) { if (alive()) autoUpdateRow.hidden = true; return; }
      // 历史暂停和后台错误可以同时存在，只有单篇暂停才能在这里解除。
      const background = await this.backgroundStatusText({ kind: 'doc', id: target.id, notebookId: target.notebookId });
      try {
        const state = await new PublishSite(origin, this.transport).getPostState(device, target.id);
        if (!alive()) return;
        const paused = state?.autoUpdatePaused === true;
        resumeAutoUpdate.hidden = !paused;
        autoUpdateRow.hidden = !paused && !state?.blogPaused && !background;
        autoUpdateText.textContent = [paused && this.t('historyPostPaused'), state?.blogPaused && this.t('historyBlogPaused'), background].filter(Boolean).join(' · ');
      } catch {
        if (!alive()) return;
        resumeAutoUpdate.hidden = true;
        autoUpdateRow.hidden = !background;
        autoUpdateText.textContent = background ?? '';
      }
    };

    const render = () => {
      if (!alive()) return;
      const { origin, device, jobId } = this.session.current;
      const dirty = address.value !== origin;
      const pairing = this.pairing;
      // 「管理分享内容」是整窗视图：隐藏其余面板，避免两套操作同时可点。
      const pickerVisible = pickerOpen && !!target && !!selectedShare();
      readerButton.hidden = get('[data-reader-hint]').hidden = !reviewed || pickerVisible;
      pickerReader.hidden = !reviewed || !pickerVisible;
      readerButton.disabled = pickerReader.disabled = this.busy;
      pickerElement.hidden = !pickerVisible;
      status.hidden = pickerVisible;
      connection.hidden = pickerVisible || !!link.value || (!!target && !!device);
      get('[data-publish-form]').hidden = pickerVisible || !!link.value;
      address.disabled = this.busy;
      get<HTMLButtonElement>('[data-field] button').disabled = this.busy || !dirty;
      testConnection.disabled = this.busy || !address.value.trim();
      bind.hidden = !!device;
      bind.disabled = this.busy || dirty || !origin || this.checkedOrigin !== origin;
      setButtonLabel(bind, this.t(pairing?.state === 'claimed' ? 'checkPairingAgain' :
        pairing && (pairing.received || Date.now() < pairing.expiresAt) ? 'resumePairing' : 'getPairingCode'));
      get('[data-device]').textContent = this.t(device ? 'deviceBoundStatus' : pairing?.state === 'awaitingClaim' ? 'deviceAwaitingClaim'
        : pairing?.state === 'awaitingApproval' ? 'devicePendingStatus' : 'deviceUnboundStatus');
      get('[data-pairing]').hidden = !pairing || !!device || pairing.state === 'claimed';
      if (pairing) {
        get('[data-code]').textContent = pairing.userCode;
        get<HTMLAnchorElement>('[data-verify]').href = pairing.verificationUrl;
      }
      get('[data-result]').hidden = pickerVisible || !link.value;
      const unfinished = !!jobId && !terminal;
      const disabled = this.busy || dirty || !device || unfinished;
      autoShare.disabled = disabled || shareAutoBusy || (!creatingShare() && !selectedShare()?.membersComplete && !autoShare.checked);
      backToMembers.hidden = !reviewed;
      backToMembers.disabled = disabled;
      const update = selectedShare();
      const updating = !!update;
      const showTarget = !!target && !!device && (shares.length > 0 || shareLookup === 'failed');
      const hasTarget = !showTarget || !!shareTarget.value;
      shareTarget.hidden = get('[data-share-target-label]').hidden = !showTarget;
      shareTarget.disabled = disabled || shareLookup === 'loading';
      lookupStatus.hidden = !target || !device || shareLookup === 'ready';
      reloadShares.hidden = lookupStatus.hidden || shareLookup !== 'failed';
      reloadShares.disabled = disabled;
      for (const control of shareControls) control.disabled = disabled || !hasTarget || shareLookup === 'loading';
      get('[data-share-new-scope]').hidden = updating;
      get('[data-share-members-incomplete]').hidden = !update || update.membersComplete === true;
      addMembers.hidden = !update?.membersComplete || !!reviewed;
      addMembers.disabled = disabled;
      for (const choice of reviewList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
        choice.disabled = disabled || !update?.membersComplete || choice.dataset.member === target?.id;
      }
      for (const control of root.querySelectorAll<HTMLElement>('[data-share-access]')) control.hidden = updating;
      get('[data-share-access-kept]').hidden = !updating;
      get('[data-password-row]').hidden = updating || visibility.value !== 'password';
      get('[data-expiry-row]').hidden = updating || expiry.value !== 'custom';
      // 上传失败或响应不确定时，表单入口也提供同一任务的重试。
      const retryTask = !!jobId && !!reviewed && reviewed.jobId === jobId && (uploadFailed || terminal || missing);
      setButtonLabel(action, this.t(retryTask ? 'retryUpload' : unfinished ? 'queryPublishResult' : updating || (shares.length > 0 && !hasTarget)
        ? (reviewed ? 'shareConfirmUpdate' : 'shareUpdate') : (reviewed ? 'shareConfirm' : 'shareReview')));
      action.disabled = this.busy || dirty || !device || (!unfinished && !retryTask &&
        (!target || shareLookup === 'loading' || !hasTarget || (updating && !update.membersComplete)));
      // 主按钮禁用时说明原因，不让用户对着灰按钮猜。用独立提示行，不覆盖任务状态。
      const blockedHint = !action.disabled ? '' : unfinished ? ''
        : dirty ? this.t('blockedSiteDirty') : !device ? this.t('blockedNoDevice')
        : shareLookup === 'loading' ? this.t('blockedLoading') : updating && !update.membersComplete ? this.t('shareMembersIncomplete') : '';
      actionHint.hidden = !blockedHint || !target;
      actionHint.textContent = blockedHint;
      action.hidden = !!link.value || (!target && !unfinished && !retryTask);
      reset.hidden = !jobId || terminal || !missing;
      reset.disabled = this.busy;
      resumeAutoUpdate.disabled = this.busy;
      resend.hidden = !jobId || !missing || this.pending?.jobId !== jobId;
      resend.disabled = this.busy;
      if (pickerVisible) paintPicker();
    };

    const syncShareMembers = () => {
      const update = selectedShare();
      originalMembers = (update?.members ?? (update && target && !update.hasDirectory
        ? [{ documentId: target.id, title: target.title, treePath: null, position: 0 }] : []))
        .map(({ documentId, title, treePath }) => ({ documentId, title, ...(treePath ? { treePath } : {}) }));
      candidates = [];
      selectedMembers.clear();
      for (const { documentId } of originalMembers) selectedMembers.add(documentId);
      // 换链接或重新读取时清空选择器草稿，避免把上一条链接的勾选带过去。
      pickerOpen = false;
      pickerRequest++;
      pickerState = 'idle';
      pickerMessage = '';
      pickerRows = [];
      pickerExtras.clear();
      pickerConflicts = [];
      reviewedShareUrl = '';
      pickerSeeded = false;
      uploadFailed = false;
      // 换链接时只沿用与当前链接完全一致的相关链接策略。
      workflow = initialWorkflow && initialWorkflow.shareUrl === shareTarget.value ? initialWorkflow : undefined;
      for (const option of scopeOptions) option.checked = option.value === 'doc';
      memberErrors = [];
    };
    const refreshShares = async () => {
      const request = ++lookupRequest;
      const previous = shareTarget.value;
      const lookup = target && this.documentShares(target.id);
      shares = [];
      shareTarget.textContent = '';
      shareLookup = lookup ? 'loading' : 'ready';
      lookupStatus.textContent = this.t('readingShareLinks');
      refreshShareAuto();
      render();
      if (!lookup) return;
      try {
        const links = await lookup;
        if (!alive() || request !== lookupRequest) return;
        shares = links;
        shareLookup = 'ready';
      } catch (error) {
        if (!alive() || request !== lookupRequest) return;
        shareLookup = 'failed';
        lookupStatus.textContent = this.t('shareLookupFailed', { error: this.errorText(error) });
      }
      const addOption = (value: string, label: string) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        shareTarget.append(option);
      };
      if (shares.length || shareLookup === 'failed') {
        addOption('', this.t('chooseShareTarget'));
        for (const { shareUrl } of shares) addOption(shareUrl, shareUrl);
        addOption(newLink, this.t('createSeparateShare'));
      }
      // 从列表进入时只认用户点中的那条分享，不能因它失效而换成同文档的另一条链接。
      const preferred = preferredShareUrl && shares.some(({ shareUrl }) => shareUrl === preferredShareUrl)
        ? preferredShareUrl : undefined;
      const keepTarget = shares.some(({ shareUrl }) => shareUrl === previous);
      // 指定了来源分享时只认那一条：它失效就留空并提示，不能退回自动选中。
      shareTarget.value = startMode === 'new' ? newLink
        : preferredShareUrl ? (preferred ?? '')
        : (keepTarget ? previous : shares.length === 1 ? shares[0]!.shareUrl : '');
      if (preferredShareUrl && !preferred && shareLookup === 'ready') say(this.t('shareUpdateUnavailable'));
      syncShareMembers();
      refreshShareAuto();
      void refreshPreview();
      render();
      // 首页快捷入口：manage 直接进入选择器；目标链接失效时只提示，不打开空面板。
      if (startMode === 'manage' && preferredShareUrl && shareLookup === 'ready') {
        const share = shares.find(({ shareUrl }) => shareUrl === preferredShareUrl);
        if (!share) say(this.t('shareUpdateUnavailable'));
        else if (!share.membersComplete) say(this.t('shareMembersIncomplete'));
        else void openPicker();
      }
    };
    backToMembers.onclick = () => { clearReview(); void refreshPreview(); render(); };
    reloadShares.onclick = () => void refreshShares();
    shareTarget.addEventListener('change', () => {
      syncShareMembers();
      refreshShareAuto();
      clearReview();
      password.value = '';
      say('');
      void refreshPreview();
      render();
    });

    const run = async (work: () => Promise<void>) => {
      if (this.busy) return;
      this.busy = true;
      render();
      try { await work(); } catch (error) {
        // 设备接管后旧核对不可重放。退回选择页，保留作者已勾选的篇目。
        if (error instanceof SiteError && error.code === 'EPOCH_STALE' && reviewed) {
          if (this.session.current.jobId === reviewed.jobId) {
            this.session.track(null);
            this.pending = this.pendingShareAuto = undefined;
            missing = terminal = false;
          }
          clearReview();
        }
        const text = this.errorText(error);
        // 选择器打开时全局状态被隐藏，错误同时写进选择器，草稿保留可重试。
        if (pickerOpen) pickerMessage = reviewed ? this.t('sharePickerFailedKept', { error: text }) : text;
        say(text);
        if (error instanceof SiteError && ['DEVICE_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) {
          try { this.session.forgetDevice(); this.pending = undefined; } catch (storageError) { say(this.errorText(storageError)); }
        }
      } finally {
        this.busy = false;
        render();
        // 任务运行时关闭再打开，解除新面板上随任务禁用的操作。
        if (!alive()) this.dialog?.element.dispatchEvent(new Event('syp-update'));
      }
    };

    addMembers.onclick = () => {
      // 整窗选择器自己处理载入、搜索和重试；草稿保留到核对提交前。
      if (reviewed) return;
      void openPicker();
    };

    const follow = async (site: PublishSite, device: NonNullable<typeof this.session.current.device>,
      jobId: string, once = false, update = this.pending?.manifest?.baseRevisionId != null) => {
      const end = Date.now() + 60_000;
      do {
        try {
          const result = await site.getJob(device, jobId);
          missing = false;
          this.pending = undefined;
          if (result.state === 'done') {
            let autoResult = '';
            const intent = this.pendingShareAuto;
            if (intent?.jobId === jobId) {
              this.pendingShareAuto = undefined;
              if ('shareUrl' in result) {
                try {
                  // 完整地址精确匹配，不能把同文档的另一条分享当作新建结果。
                  const matches = (await site.listDocumentShares(device, intent.documentId))
                    .filter((share) => share.shareUrl === result.shareUrl);
                  const share = matches.length === 1 ? matches[0] : undefined;
                  if (!share?.automaticShare || !share.publicationId || !share.membersComplete) throw new SiteError('SHARE_AUTO_UNAVAILABLE');
                  await saveShareAuto({ origin: intent.origin, deviceId: intent.deviceId, documentId: intent.documentId,
                    notebookId: intent.notebookId, publicationId: share.publicationId }, true);
                  autoResult = this.t('shareAutoEnabledHint');
                } catch { autoResult = this.t('shareAutoEnableFailed'); }
              }
            }
            if (!alive()) return;
            terminal = true;
            if ('shareUrl' in result) {
              // 更新必须回到原链接；站点返回别的地址时不能报成功。
              if (update && reviewedShareUrl && result.shareUrl !== reviewedShareUrl) {
                terminal = true;
                throw new SiteError('INVALID_RESPONSE');
              }
              // 结果页接管整窗，选择器不再保持打开。
              pickerOpen = false;
              pickerMessage = '';
              pickerConflicts = [];
              link.value = result.shareUrl;
              // 只允许从当前窗口已确认的这次上传复制密码。重开任务时不查回密码。
              const raw = reviewed?.jobId === jobId ? reviewed.form.get('manifest') : null;
              const access = typeof raw === 'string' ? JSON.parse(raw).access as ShareAccessInput | undefined : undefined;
              resultPassword = access?.password ?? '';
              copyPassword.hidden = !resultPassword;
              resultBurn = result.burnAfterRead ?? access?.burnAfterRead ?? selectedShare()?.burnAfterRead ?? false;
              reviewed = undefined;
              reviewedSources = [];
              get('[data-result-auto]').hidden = !autoResult;
              get('[data-result-auto]').textContent = autoResult;
              get('[data-result-title]').textContent = this.t(once ? 'previousResultRestored' : update ? 'shareUpdated' : 'publishSucceeded');
              get('[data-result-count]').textContent = typeof result.documentCount === 'number'
                ? this.t('shareCompletedCount', { count: result.documentCount }) : this.t('shareCountUnknown');
              say('');
            } else {
              say(once ? this.t('previousResultRestored') : this.t('publishedDocuments', {
                count: result.posts.filter((post) => post.hasBody !== false).length,
              }));
            }
            return;
          }
          if (result.state === 'failed' && this.pendingShareAuto?.jobId === jobId) this.pendingShareAuto = undefined;
          if (!alive()) return;
          if (result.state === 'failed') {
            terminal = true;
            // 更新冲突由提交动作重新取清单重算；先刷新列表会清掉作者草稿。
            if (result.errorCode === 'NOT_FOUND' || (result.errorCode === 'BASE_CONFLICT' && !update)) void refreshShares();
            if (result.errorCode === 'NOT_FOUND') throw new Error(this.t('shareUpdateUnavailable'));
            throw new SiteError(result.errorCode);
          }
          say(result.state === 'queued' ? this.t('queued') : this.t('siteProcessingDocument'));
          // 打开面板时的自动查询只查一次，仍在处理则保留「查询发布结果」让用户继续跟随。
          if (once) return;
        } catch (error) {
          if (error instanceof SiteError && error.code === 'NOT_FOUND') {
            missing = true;
            say(this.t(this.pending ? 'jobMissingCanRetry' : 'jobMissingCanQueryOrClear'));
            return;
          }
          // 网络暂时中断时继续轮询，服务端可能已经完成。
          if (!(error instanceof SiteError) || error.code !== 'UNREACHABLE') throw error;
          say(this.t('networkRetrying'));
        }
        if (!alive()) return;
        await wait(1_000);
      } while (alive() && Date.now() < end);
      if (alive()) throw new SiteError('POLL_TIMEOUT');
    };

    root.addEventListener('syp-update', render);
    address.addEventListener('input', () => {
      setup.hidden = true;
      connectionStatus.textContent = address.value === this.checkedOrigin ? this.t('connectionAvailable') : '';
      clearReview();
      render();
    });
    for (const control of shareControls) {
      control.addEventListener('input', () => {
        clearReview();
        if (scopeOptions.includes(control as HTMLInputElement)) void refreshPreview();
        if (visibility.value !== 'password') password.value = '';
        say('');
        render();
      });
    }
    const saveAddress = () => {
      const previous = this.session.current.origin;
      this.session.setOrigin(address.value);
      address.value = this.session.current.origin;
      if (previous !== address.value) {
        this.pending = undefined;
        this.pairing = undefined;
        this.checkedOrigin = undefined;
        terminal = false;
        missing = false;
        link.value = '';
        void refreshShares();
      }
    };
    get('[data-field]').addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.busy) return;
      try {
        saveAddress();
        connectionStatus.textContent = this.t(this.checkedOrigin === address.value ? 'connectionAvailable' : 'siteAddressSaved');
      } catch (error) { connectionStatus.textContent = this.errorText(error); }
      render();
    });
    testConnection.onclick = () => void run(async () => {
      connectionStatus.textContent = this.t('testingConnection');
      setup.hidden = true;
      this.checkedOrigin = undefined;
      try {
        const site = new PublishSite(address.value, this.transport);
        await site.testConnection();
        if (!alive()) return;
        saveAddress();
        this.checkedOrigin = site.origin;
        connectionStatus.textContent = this.t('connectionAvailable');
      } catch (error) {
        connectionStatus.textContent = this.errorText(error);
        if (alive() && error instanceof PluginMessageError && error.key === 'errorSitePairingUnavailable') {
          const site = new PublishSite(address.value, this.transport);
          setup.hidden = false;
          setup.onclick = () => this.openSitePage(site.origin, '/setup');
        }
      }
    });
    bind.onclick = () => void run(async () => {
      const site = new PublishSite(this.session.current.origin, this.transport);
      if (this.checkedOrigin !== site.origin) return;
      let pairing = this.pairing;
      if (pairing?.state === 'claimed' && !pairing.received && Date.now() >= pairing.expiresAt) {
        // 短码已无法核对时，需要作者确认已清理上次孤立的授权，不能自动再建一条。
        if (!window.confirm(this.t('pairingRestartConfirmed'))) return;
        pairing = undefined;
      }
      if (!pairing || (!pairing.received && Date.now() >= pairing.expiresAt)) {
        this.pairing = undefined;
        const frontend = getFrontend();
        say(this.t('gettingPairingCode'));
        const { userCode, deviceCode, expiresAt, verificationUrl } = await site.startPairing(
          this.t('deviceName', { type: this.t(frontend.includes('mobile') ? 'deviceMobile' : 'deviceDesktop') }), frontend);
        pairing = this.pairing = { userCode, deviceCode, expiresAt, verificationUrl, origin: site.origin, state: 'awaitingApproval' };
      }
      if (pairing.origin !== site.origin) return;
      while (alive()) {
        if (pairing.received) {
          // 服务端令牌只发一次，本机保存失败时重试保存同一份结果。
          this.session.bind(site.origin, pairing.received);
          this.pairing = undefined;
          if (binding) { this.switchDialog(binding.afterBinding); return; }
          say(this.t('deviceBound'));
          void refreshShares();
          void refreshPostState();
          return;
        }
        if (pairing.state !== 'claimed' && Date.now() >= pairing.expiresAt) {
          this.pairing = undefined;
          throw new SiteError('DEVICE_AUTHORIZATION_NOT_FOUND');
        }
        try {
          pairing.state = await site.pairingStatus(pairing.deviceCode);
        } catch (error) {
          if (pairing.state === 'claimed') say(this.t('pairingClaimUncertain'));
          else throw error;
          return;
        }
        if (pairing.state === 'revoked') {
          this.pairing = undefined;
          say(this.t('errorSiteDeviceRevoked'));
          return;
        }
        if (!alive()) return;
        render();
        if (pairing.state === 'claimed') {
          // 领取响应丢失时，先由作者核对已登记设备，避免再次绑定造成重复。
          say(this.t('pairingClaimUncertain'));
          return;
        }
        if (pairing.state === 'awaitingClaim') {
          say(this.t('claimingDevice'));
          const received = await site.claimPairing(pairing.deviceCode);
          if (received) pairing.received = received;
          if (pairing.received && !alive()) {
            // 关闭面板不能丢掉已经发出的唯一令牌；如果保存失败仍留在内存供重试。
            this.session.bind(site.origin, pairing.received);
            this.pairing = undefined;
            return;
          }
          if (pairing.received) continue;
        } else {
          say(this.t('waitingDeviceConfirmation'));
        }
        await wait(2_000);
      }
    });
    const submitAction = () => void run(async () => {
      const { origin, device, jobId } = this.session.current;
      if (!device) return;
      const site = new PublishSite(origin, this.transport);
      // 上传失败或响应不确定：同一个核对页提供重试，先查再安全重传同一任务。
      const retryShare = reviewed;
      if (jobId && retryShare && retryShare.jobId === jobId && (uploadFailed || terminal || missing)) {
        say(this.t('retryingUpload'));
        try {
          const known = await site.getJob(device, jobId);
          // 响应丢失时任务可能已经完成；只有真实失败的任务才请求重跑。
          if (known.state === 'failed') await site.retryJob(device, jobId);
        } catch (error) {
          if (!(error instanceof SiteError) || error.code !== 'NOT_FOUND') throw error;
          await site.submitShare(device, retryShare, { previewEpoch: retryShare.previewEpoch });
        }
        uploadFailed = false;
        if (alive()) await follow(site, device, jobId, false, retryShare.manifest.baseRevisionId !== null);
        return;
      }
      if (jobId && !terminal) {
        say(this.t('checkingPublishResult'));
        await follow(site, device, jobId);
        return;
      }
      if (!target || shareLookup === 'loading' ||
          ((shares.length || shareLookup === 'failed') && !shareTarget.value)) return;
      if (!reviewed) {
        const update = selectedShare();
        if (update && !update.membersComplete) return;
        const baseRevisionId = update?.revisionId ?? null;
        // 阅后即焚不可逆：只有新开链接勾选时需要确认，已有开关的更新沿用原设置。
        const burnConfirm = baseRevisionId === null && burn.checked &&
          !(await this.confirmAction(this.t('shareBurnConfirm')));
        if (burnConfirm) return;
        const access = baseRevisionId === null ? readAccess() : undefined;
        const controller = new AbortController();
        preparation = controller;
        // 关闭面板时中止本地打包。只有确认后的批次才会交给站点。
        try {
          say(this.t('scanningDocumentTree'));
          const transport = abortableTransport(controller);
          const untitled = this.t('untitledDocument');
          const progress = (current: number, total: number) => say(this.t('shareExportProgress', { current, total }));
          memberErrors = [];
          const { epoch, protectionVersion } = await site.getDevice(device);
          const result = update
            ? await exportSelectedShareDocuments(target.id, target.notebookId,
              selectedMemberList(selectedMembers), update.hasDirectory, transport, untitled,
              progress, (title, error) => memberErrors.push(this.t('shareMemberUnreadable', { title, error: this.errorText(error) })))
            : await exportShareDocuments(target.id, target.notebookId, scope(), transport, untitled, progress);
          if (!alive() || controller.signal.aborted) return;
          if (!result) {
            // 失败时保留选择器草稿；具体哪篇不可读要能在整窗里看到。
            pickerMessage = memberErrors.length ? memberErrors.join('；') : this.t('shareMembersBlocked');
            paintPreview();
            say(this.t('shareMembersBlocked'));
            return;
          }
          const { sources, target: batchTarget } = result;
          // 单篇导出可能没有携带内部路径，读回路径才能标出继承自上级的博客草稿。
          draftMembers = await readReviewDrafts(sources, transport);
          const batch = await prepareShareBatch(sources, batchTarget, device, access, undefined, baseRevisionId, undefined, protectionVersion);
          if (!alive() || controller.signal.aborted) return;
          reviewed = { ...batch, previewEpoch: epoch };
          reviewedSources = sources;
          reviewedExpiry = access?.expiresAt;
          reviewedShareUrl = update?.shareUrl ?? '';
          uploadFailed = false;
          previewRequest?.abort();
          preview = batch.manifest.documents;
          pickerMessage = '';
          paintPreview();
          say('');
        } finally {
          if (preparation === controller) preparation = undefined;
        }
        return;
      }
      if (reviewedExpiry !== undefined && reviewedExpiry <= Date.now()) {
        clearReview();
        throw new Error(this.t('shareExpiryInvalid'));
      }

      /**
       * 冲突时重取跟随策略。只有旧站真实 404 才允许沿用已知策略；
       * 身份不符、网络失败和坏响应都不能假定排除分支可以加入。
       */
      const confirmWorkflow = async (shareUrl: string, documentId: string) => {
        try {
          const related = await site.listRelatedShares(device, documentId);
          const current = related.find((link) => link.shareUrl === shareUrl && link.rootDocumentId === documentId &&
            (!workflow || link.publicationId === workflow.publicationId));
          if (!current) throw new SiteError('INVALID_RESPONSE');
          workflow = current;
          const excluded = sharePickerExcludedIds(pickerRows, current.workflow.enabled ? current.workflow.excludedIds : []);
          const online = new Set(current.members.map((m) => m.documentId));
          const blocked = [...selectedMembers].filter((id) => !online.has(id) && excluded.has(id));
          if (blocked.length) {
            for (const id of blocked) selectedMembers.delete(id);
            clearReview();
            pickerMessage = this.t('shareExclusionChanged', { title: blocked.map((id) => pickerRows.find((row) => row.documentId === id)?.title || id).join('、') });
            return false;
          }
          return true;
        } catch (error) {
          if (!workflow && error instanceof SiteError && error.status === 404) return true;
          pickerMessage = this.t('sharePickerWorkflowUnavailable');
          say(pickerMessage);
          return false;
        }
      };

      // 按最新线上清单重算作者意图并重新打包；相同变更合并，实质冲突留给作者再核对一次。
      const reviewLatest = async (latest: DocumentShare, documentId: string, notebookId: string) => {
        const reconciled = reconcileSharePicker({ rows: pickerRows, selected: selectedMembers,
          baseline: baselineIds(), rootDocumentId: documentId }, latest.members ?? []);
        selectedMembers.clear();
        for (const memberId of reconciled.selected) selectedMembers.add(memberId);
        // 记录重算后出现的线上成员，返回修改清单再核对时仍能按草稿提交。
        for (const member of reconciled.members) pickerExtras.set(member.documentId, member);
        pickerConflicts = [];
        const controller = new AbortController();
        preparation = controller;
        try {
          const transport = abortableTransport(controller);
          const untitled = this.t('untitledDocument');
          const progress = (current: number, total: number) => say(this.t('shareExportProgress', { current, total }));
          memberErrors = [];
          const { epoch, protectionVersion } = await site.getDevice(device);
          if (reviewed && reviewed.previewEpoch !== epoch) throw new SiteError('EPOCH_STALE');
          const result = await exportSelectedShareDocuments(documentId, notebookId, reconciled.members,
            latest.hasDirectory, transport, untitled, progress,
            (title, error) => memberErrors.push(this.t('shareMemberUnreadable', { title, error: this.errorText(error) })));
          if (!alive() || controller.signal.aborted) return false;
          if (!result) {
            // 失败时保留选择器草稿；具体哪篇不可读要能在整窗里看到。
            paintPreview();
            pickerMessage = memberErrors.length ? memberErrors.join('；') : this.t('shareMembersBlocked');
            say(this.t('shareMembersBlocked'));
            return false;
          }
          draftMembers = await readReviewDrafts(result.sources, transport);
          const batch = await prepareShareBatch(result.sources, result.target, device, undefined, undefined, latest.revisionId, undefined, protectionVersion);
          if (!alive() || controller.signal.aborted) return false;
          // 摘要、树状态与下一次重算统一以最新线上清单为基线。
          shares = shares.map((item) => item.shareUrl === latest.shareUrl ? latest : item);
          originalMembers = (latest.members ?? []).map(({ documentId, title, treePath }) =>
            ({ documentId, title, ...(treePath ? { treePath } : {}) }));
          const online = baselineIds();
          pickerRows = pickerRows.map((row) => ({ ...row, online: online.has(row.documentId) }));
          for (const member of originalMembers) if (!pickerRows.some((row) => row.documentId === member.documentId)) {
            pickerRows.push({ ...member, treePath: member.treePath ?? null, depth: 0, position: pickerRows.length, local: false, online: true });
          }
          reviewed = { ...batch, previewEpoch: epoch };
          reviewedSources = result.sources;
          reviewedShareUrl = latest.shareUrl;
          uploadFailed = false;
          pickerConflicts = reconciled.conflicts;
          previewRequest?.abort();
          preview = batch.manifest.documents;
          paintPreview();
          // 相同变更已合并；真正变化的文档只列一次，下一次确认才提交。
          pickerMessage = reconciled.conflicts.length ? this.t('sharePickerConflictNotice') : '';
          say('');
          return true;
        } finally {
          if (preparation === controller) preparation = undefined;
        }
      };

      // 线上基线可能已被其他设备更新：按作者的勾选意图重算；链接失效则停止，实质冲突先列给作者确认。
      if (reviewed.manifest.baseRevisionId !== null && reviewedShareUrl) {
        say(this.t('sharePickerCheckingBaseline'));
        const latest = (await new PublishSite(origin, this.transport).listDocumentShares(device, target.id))
          .find(({ shareUrl }) => shareUrl === reviewedShareUrl);
        if (!alive()) return;
        if (!latest?.membersComplete) {
          // 链接已撤销、焚毁或过期；草稿保留，但不再提交到旧链接。
          pickerMessage = this.t('shareUpdateUnavailable');
          say(this.t('shareUpdateUnavailable'));
          void refreshShares();
          return;
        }
        // 策略与正文各自有版本，即便正文未变化，另一台设备也可能刚刚排除某个分支。
        if (workflow && !await confirmWorkflow(latest.shareUrl, target.id)) return;
        if (latest.revisionId !== reviewed.manifest.baseRevisionId) {
          if (!pickerRows.length) await openPicker();
          if (!workflow && !await confirmWorkflow(latest.shareUrl, target.id)) return;
          if (!await reviewLatest(latest, target.id, target.notebookId)) return;
          // 实质冲突只展示一次，下一次确认才提交重算后的清单。
          if (pickerConflicts.length) return;
        }
      }
      // 只有第二次点击才上传，复用已展示清单对应的原始 FormData。
      const share = reviewed;
      const submittedShareUrl = reviewedShareUrl;
      if ((await site.getDevice(device)).epoch !== share.previewEpoch) throw new SiteError('EPOCH_STALE');
      if (!alive() || reviewed !== share) return;
      if (reviewedExpiry !== undefined && reviewedExpiry <= Date.now()) {
        clearReview();
        throw new Error(this.t('shareExpiryInvalid'));
      }
      // 不在这里 clearReview：上传失败时核对页和草稿要留在原地，供作者重试或返回修改。
      password.value = '';
      if (terminal) link.value = '';
      terminal = false;
      missing = false;
      uploadFailed = false;
      // 请求可能已经受理但响应丢失，上传前记录任务 ID，关闭后仍可查询。
      this.session.track(share.jobId);
      this.pending = share;
      this.pendingShareAuto = share.manifest.baseRevisionId === null && newShareAuto
        ? { jobId: share.jobId, origin, deviceId: device.deviceId, documentId: target.id, notebookId: target.notebookId }
        : undefined;
      render();
      say(this.t('uploadingContent'));
      try { await site.submitShare(device, share, { previewEpoch: share.previewEpoch }); } catch (error) {
        if (error instanceof SiteError && ['UPLOAD_TOO_LARGE', 'INVALID_MANIFEST'].includes(error.code)) {
          terminal = true;
          this.pending = undefined;
        } else {
          // 明确未受理（如 503）时保留核对页，允许原地重试。
          uploadFailed = true;
        }
        throw error;
      }
      uploadFailed = false;
      try {
        if (alive()) await follow(site, device, share.jobId, false, share.manifest.baseRevisionId !== null);
      } catch (error) {
        // D27：确认后其他设备又改了基线，重新取清单并展示重算；草稿和原链接都保留。
        if (error instanceof SiteError && error.code === 'BASE_CONFLICT' && target) {
          const latest = (await new PublishSite(origin, this.transport).listDocumentShares(device, target.id))
            .find(({ shareUrl }) => shareUrl === submittedShareUrl);
          if (!alive()) return;
          if (!latest?.membersComplete) {
            pickerMessage = this.t('shareUpdateUnavailable');
            say(this.t('shareUpdateUnavailable'));
            void refreshShares();
            return;
          }
          // 整链更新可能从未打开过选择器；先载入真实目录树再展示重算清单。
          if (!pickerRows.length) await openPicker();
          if (!await confirmWorkflow(latest.shareUrl, target.id)) return;
          if (!await reviewLatest(latest, target.id, target.notebookId)) return;
          pickerOpen = true;
          render();
          return;
        }
        throw error;
      }
    });
    // 选择器与表单共用同一套核对/提交逻辑，避免出现两条不同的更新路径。
    action.onclick = submitAction;
    pickerAction.onclick = submitAction;
    resend.onclick = () => void run(async () => {
      const { origin, device, jobId } = this.session.current;
      if (!device || !this.pending || this.pending.jobId !== jobId) return;
      const site = new PublishSite(origin, this.transport);
      say(this.t('retryingUpload'));
      try {
        await site.retryJob(device, jobId);
      } catch (error) {
        // 服务端没有可重放的记录：可能只是响应丢失，用同一 jobId 重传仍然幂等。
        if (!(error instanceof SiteError) || error.code !== 'NOT_FOUND') throw error;
        await site.submitShare(device, this.pending, { previewEpoch: this.pending.previewEpoch });
      }
      if (alive()) await follow(site, device, jobId);
    });
    reset.onclick = () => {
      if (!window.confirm(this.t('clearTaskConfirmation'))) return;
      try {
        this.session.track(null);
        this.pending = undefined;
        missing = false;
        say(this.t('taskCleared'));
      } catch (error) { say(this.errorText(error)); }
      render();
    };
    resumeAutoUpdate.onclick = () => void run(async () => {
      const { origin, device } = this.session.current;
      if (!target || !device || !origin) return;
      say(this.t('resumingAutoUpdate'));
      const site = new PublishSite(origin, this.transport);
      const state = await site.getPostState(device, target.id);
      if (!state?.autoUpdatePaused || !alive()) return refreshPostState();
      if (state.revisionId) {
        this.switchDialog(() => this.openHome(target));
        return;
      }
      await site.resumeAutoUpdate(device, target.id);
      if (alive()) { autoUpdateRow.hidden = true; say(this.t('autoUpdateResumed')); }
    });
    get<HTMLButtonElement>('[data-copy]').onclick = async () => {
      link.select();
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(link.value);
        else if (!document.execCommand('copy')) throw new Error();
        say(this.t('linkCopied'));
      } catch { say(this.t('copySelectedLink')); }
    };
    link.addEventListener('focus', () => link.select());
    render();
    void refreshPreview();
    void refreshShares();
    if (this.session.current.jobId) {
      // 打开面板时先查一次上次任务，仍在处理时保留查询按钮。
      void run(async () => {
        const { origin, device, jobId } = this.session.current;
        if (!origin || !device || !jobId) return;
        say(this.t('checkingPreviousResult'));
        await follow(new PublishSite(origin, this.transport), device, jobId, true);
      });
    }
    void refreshPostState();
  }
}
