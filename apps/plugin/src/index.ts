import { Dialog, getActiveEditor, getFrontend, Plugin, showMessage } from 'siyuan';
import { MAX_PUBLISH_FILES, SHARE_SOURCE_MIB, postAliasSchema, shareAccessInputSchema, type ShareAccessInput, type PublishManifest } from '@siyuan-publish/shared';
import { blogRootConfirmUrl, docTreeTarget, resolveBlogRootSource, resolvePublishRoot, type DocTreeTarget } from './blog-root.js';
import { autoSharesFile, autoShareStatusFile, readAutoShares, type AutoShareEntry } from './auto-share.js';
import { readDraft, setDraft } from './blog-draft.js';
import { fetchBlogSiblingOrder, fetchBlogTree, fetchDrafts, scanBlogTree } from './blog-tree.js';
import { hasBlogBody, preparePostBatch, prepareShareBatch, selectChangedSources, type PreparedShare } from './publish.js';
import { DeviceSession } from './session.js';
import { readShareStatus } from './background-status.js';
import { changelog, changelogReadKey, newEntries, type ChangelogEntry } from './changelog.js';
import { PublishSite, SiteError, type Device, type DocumentShare, type Pairing, type PublishRecord } from './site.js';
import { exportDocument, exportSelectedShareDocuments, exportShareDocuments, previewShareDocuments } from './siyuan-document.js';
import { appendDynamicPreview } from './dynamic-preview.js';
import type { SourceDocument } from './siyuan-document.js';
import { createSiyuanTransport } from './siyuan-transport.js';
import './index.css';
import { formatMessage, type MessageKey } from './i18n.js';
import { errorText as localizedErrorText } from './message-error.js';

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
// 自动更新的目录清单由内核读取；只记录站点、设备和目录，不保存设备令牌。
// 旧版本把开关存在浏览器本机，升级时按同一前缀迁移一次。
const autoRootsFile = 'background-roots.json';
const legacyAutoUpdatePrefix = 'siyuan-publish:auto-update:v1:';
// 首页只做入口目录，和发布设置面板分开渲染，避免两套界面互相遮挡。
const homeMarkup = (t: (key: MessageKey) => string) => `<div class="syp-dialog">
  <section class="syp-section" data-home aria-label="${t('publishHome')}">
    <p class="syp-document" data-home-document></p>
    <nav class="syp-actions" aria-label="${t('publishHome')}">
      <button class="b3-button" data-home-action="share" type="button">${t('shareLink')}</button>
      <button class="b3-button b3-button--outline" data-home-action="blog" type="button">${t('publishBlogCurrent')}</button>
      <button class="b3-button b3-button--outline" data-home-action="published" type="button">${t('published')}</button>
      <button class="b3-button b3-button--outline" data-home-action="status" type="button">${t('publishStatus')}</button>
      <button class="b3-button b3-button--outline" data-home-changelog type="button">${t('whatsNew')}</button>
    </nav>
    <p class="syp-status" data-home-status role="status"></p>
    <button class="b3-button b3-button--text" data-home-settings type="button">${t('publishSettings')}</button>
  </section>
</div>`;
const markup = (t: (key: MessageKey, params?: Record<string, string | number>) => string) => `<div class="syp-dialog" style="grid-template-columns:minmax(0,1fr);max-height:calc(85vh - 48px);overflow:auto;overflow-wrap:anywhere;box-sizing:border-box">
  <section class="syp-connection" data-connection aria-label="${t('publishSettings')}">
    <form class="syp-row" data-field="settings">
      <label for="syp-site">${t('siteAddress')}</label>
      <input id="syp-site" class="b3-text-field" type="text" inputmode="url" placeholder="https://share.example.com" autocomplete="off" required>
      <div class="syp-actions">
        <button class="b3-button b3-button--text" type="submit">${t('saveAddress')}</button>
        <button class="b3-button b3-button--outline" data-test-connection type="button">${t('testConnection')}</button>
      </div>
    </form>
    <p class="syp-status" data-connection-status role="status"></p>
    <button class="b3-button b3-button--text" data-blog-navigation type="button">${t('manageBlogNavigation')}</button>
    <p>${t('blogNavigationHint')}</p>
    <div class="syp-row"><span>${t('thisDevice')}</span><span data-device role="status"></span>
      <button class="b3-button b3-button--outline" data-bind type="button">${t('getPairingCode')}</button></div>
    <div class="syp-section" data-pairing hidden>
      <div>${t('pairingCode')} <code data-code></code></div>
      <div>${t('pairingInstructions')}</div>
      <a data-verify target="_blank" rel="noopener noreferrer">${t('openConfirmation')}</a>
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
        <button class="b3-button b3-button--outline" data-share-reload type="button" hidden>${t('retryShareLookup')}</button>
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
            <button class="b3-button b3-button--outline" data-copy-background type="button" hidden>${t('copyBackgroundConfig')}</button>
          </details>
        </fieldset>
        <fieldset class="syp-share-group" data-share-access-group>
          <legend>${t('shareAccessGroupTitle')}</legend>
          <p class="syp-share-hint" data-share-members-incomplete hidden>${t('shareMembersIncomplete')}</p>
          <button class="b3-button b3-button--outline" data-share-add type="button" hidden>${t('shareAddMembers')}</button>
          <label for="syp-visibility" data-share-access>${t('shareVisibility')}</label>
          <select id="syp-visibility" class="b3-select" data-share-access>
            <option value="link">${t('shareVisibilityLink')}</option>
            <option value="public">${t('shareVisibilityPublic')}</option>
            <option value="password">${t('shareVisibilityPassword')}</option>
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
        <button class="b3-button b3-button--outline" data-resume type="button">${t('resumeAutoUpdate')}</button>
      </div>
    </details>
    <div class="syp-actions">
      <button class="b3-button b3-button--text" data-close type="button">${t('cancel')}</button>
      <button class="b3-button b3-button--text" data-share-back type="button" hidden>${t('shareBackToMembers')}</button>
      <button class="b3-button b3-button--text" data-reset type="button" hidden>${t('clearTask')}</button>
      <button class="b3-button b3-button--outline" data-resend type="button" hidden>${t('retryUpload')}</button>
      <button class="b3-button" data-action type="button">${t('publishAndCreateLink')}</button>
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
      <button class="b3-button b3-button--outline" data-copy type="button">${t('copyLink')}</button>
      <button class="b3-button b3-button--outline" data-result-open type="button">${t('shareOpenLink')}</button>
      <button class="b3-button" data-result-done type="button">${t('completeAction')}</button>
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
  private dialog: Dialog | undefined;
  private takeoverDialog: Dialog | undefined;
  private draftDialog: Dialog | undefined;
  // 浏览器本机存储不走思源工作区同步，每台设备仍需独立授权；Cookie 兜底应对桌面端端口变化。
  private readonly session = new DeviceSession({
    getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value),
  }, 'siyuan-publish:device:v1', defaultSite, deviceCookie);
  private readonly transport = createSiyuanTransport(fetch, undefined, getFrontend());
  private pending: PreparedShare | undefined;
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
    this.addTopBar({ id: 'siyuan-publish', title: this.t(labelKey), icon: 'iconPublish', callback: () => this.openForCurrentDocument(), position: 'right' });
    // 首页聚合日常入口，设置仍可通过命令面板的「发布当前文档」打开。
    // 显式使用当前语言的命令名称，让宿主菜单与命令面板共用同一份文案。
    this.addCommand({ langKey: labelKey, langText: this.t(labelKey), callback: (context) => {
      this.open(documentTarget(context?.protyle ?? getActiveEditor()?.protyle, this.t('currentDocument')));
    } });
    // 旧版本的自动更新开关存在浏览器本机，升级后搬到内核读取的目录清单。
    void this.migrateAutoUpdate();
    // 文档树右键是博客日常入口；事件可能由思源多次触发，回调必须可重入。
    this.eventBus.on('open-menu-doctree', (event) => {
      const target = docTreeTarget(event.detail);
      if (!target) return;
      if (target.kind === 'doc') {
        let shareItem: HTMLElement | undefined;
        event.detail.menu.addItem({ label: this.t('share'), icon: 'iconShare',
          bind: (element: HTMLElement) => { shareItem = element; }, click: () => this.shareFromTree(target) });
        void this.documentShares(target.id)?.then((shares) => {
          const label = shareItem?.querySelector('.b3-menu__label');
          if (shares.length && label) label.textContent = this.t('shareUpdate');
        }).catch(() => {});
      }
      event.detail.menu.addItem({ label: this.t('setBlogRoot'), icon: 'iconFile', click: () => void this.addBlogRoot(target) });
      event.detail.menu.addItem({ label: this.t('publishBlogTree'), icon: 'iconUpload',
        click: () => this.openBlogFromTree(target) });
      // 「更新博客」与「发布」分开：更新只上线新增和修改，清单外旧文章留待作者确认撤下。
      event.detail.menu.addItem({ label: this.t('updateBlog'), icon: 'iconRefresh',
        click: () => void this.publishTree(target, 'update') });
      let autoItem: HTMLElement | undefined;
      event.detail.menu.addItem({ label: this.t('enableAutoUpdate'), icon: 'iconClock',
        bind: (element: HTMLElement) => { autoItem = element; },
        click: () => void this.toggleAutoUpdate(target) });
      void this.readAutoUpdate(target).then((enabled) => {
        const label = autoItem?.querySelector('.b3-menu__label');
        if (label) label.textContent = this.t(enabled ? 'disableAutoUpdate' : 'enableAutoUpdate');
      }).catch(() => {});
      if (target.kind !== 'doc') return;
      // 思源只在事件同步阶段生成菜单 DOM，草稿状态稍后回填到已绑定的菜单项。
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
      event.detail.menu.addItem({ label: this.t('readingBlogDraft'), icon: 'iconEdit', disabled: true,
        bind: (element: HTMLElement) => { item = element; },
        click: () => {
          if (draft !== undefined) void this.toggleDraft(target.id, !draft);
          else read();
        } });
      read();
    });
    this.announceChangelog();
  }

  onunload() {
    this.dialog?.destroy();
    this.takeoverDialog?.destroy();
    this.draftDialog?.destroy();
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

  private openHome(target?: DocumentTarget) {
    if (this.dialog) return;
    const dialog = new Dialog({ title: this.t('publishHome'), content: homeMarkup((key) => this.t(key)), width: 'min(540px, 94vw)',
      // 思源可能延后回调；旧首页关闭不能清除刚打开的分享面板。
      destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    root.querySelector<HTMLElement>('[data-home-document]')!.textContent = target
      ? this.t('currentDocumentWithTitle', { title: target.title })
      : this.t('noCurrentDocument');
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-home-action]')) {
      button.onclick = () => this.onHomeAction(button.dataset.homeAction as PublishHomeAction, target);
    }
    root.querySelector<HTMLButtonElement>('[data-home-settings]')!.onclick = () => this.switchDialog(() => this.open());
    root.querySelector<HTMLButtonElement>('[data-home-changelog]')!.onclick =
      () => this.switchDialog(() => this.openChangelog(changelog));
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
        <div class="syp-actions"><button class="b3-button" data-whats-new-close type="button">${this.t('whatsNewClose')}</button></div>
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
  private async openStatus() {
    if (this.dialog) return;
    const { origin, device, jobId } = this.session.current;
    const dialog = new Dialog({ title: this.t('publishStatus'), width: 'min(620px, 94vw)', content: `<div class="syp-dialog syp-status-center">
      <section class="syp-section">
        <div class="syp-status-line"><span>${this.t('statusSite')}</span><span data-status-site></span></div>
        <div class="syp-status-line"><span>${this.t('statusHealth')}</span><span data-status-health role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusDevice')}</span><span data-status-device></span></div>
      </section>
      <section class="syp-section">
        <div class="syp-status-line"><span>${this.t('statusJob')}</span><span data-status-job role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusBlogAuto')}</span><span data-status-blog role="status"></span></div>
        <div class="syp-status-line"><span>${this.t('statusShareAuto')}</span><span data-status-share role="status"></span></div>
      </section>
      <div class="syp-actions">
        <button class="b3-button b3-button--text" data-status-published type="button">${this.t('published')}</button>
        <button class="b3-button b3-button--outline" data-status-close type="button">${this.t('close')}</button>
      </div>
    </div>`, destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const alive = () => this.dialog === dialog;
    const set = (selector: string, text: string) => { if (alive()) root.querySelector(selector)!.textContent = text; };
    set('[data-status-site]', origin || this.t('statusNoSite'));
    set('[data-status-device]', device ? this.t('statusDeviceBound') : this.t('statusDeviceUnbound'));
    root.querySelector<HTMLButtonElement>('[data-status-close]')!.onclick = () => dialog.destroy();
    root.querySelector<HTMLButtonElement>('[data-status-published]')!.onclick =
      () => this.switchDialog(() => this.openPublished());

    // 本机只跟踪一个手动任务；没有记录时明确说明，而不是显示空白。
    if (jobId && origin && device) {
      try {
        const job = await new PublishSite(origin, this.transport).getJob(device, jobId);
        set('[data-status-job]', job.state === 'done' ? this.t('statusJobDone') :
          job.state === 'failed' ? this.t('statusJobFailed', { code: job.errorCode }) : this.t('statusJobRunning'));
      } catch { set('[data-status-job]', this.t('statusJobUnknown')); }
    } else set('[data-status-job]', this.t('statusNoJob'));

    // 站点健康只取公开接口的版本与状态；失败时不推断服务端数据状态。
    if (origin) {
      try {
        const response = await this.transport(`${origin}/healthz`, { method: 'GET' });
        const health = response.ok ? await response.json().catch(() => undefined) as
          { status?: unknown; version?: unknown } | undefined : undefined;
        set('[data-status-health]', health?.status === 'ok' && typeof health.version === 'string'
          ? this.t('statusHealthOk', { version: health.version }) : this.t('statusHealthFail'));
      } catch { set('[data-status-health]', this.t('statusHealthFail')); }
    } else set('[data-status-health]', this.t('statusHealthNoSite'));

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
    if (!this.session.current.device) {
      this.switchDialog(() => this.open());
      showMessage(this.t('bindDeviceFirst'));
      return;
    }
    if (action === 'share') this.switchDialog(() => this.open(target));
    else this.switchDialog(() => this.openBlogFromTree({ kind: 'doc', id: target.id, notebookId: target.notebookId }, target.title));
  }

  private openBlogNavigation() {
    const { origin } = this.session.current;
    if (origin) this.openSitePage(origin, '/admin/blog-roots');
    else showMessage(this.t('saveSiteAddressFirst'), 4_000, 'error');
  }

  /** 文档树右键的分享入口：先用内核标题补齐 DocumentTarget，再打开单篇发布面板。 */
  private shareFromTree(target: DocTreeTarget) {
    if (target.kind !== 'doc') return;
    void (async () => {
      let title = this.t('unnamedDocument');
      try {
        const { navName } = await resolveBlogRootSource(target, this.transport, this.t('unnamedDocument'));
        title = navName;
      } catch {
        // 标题读取失败不影响分享：面板仍用文档 ID 发布，标题只用于显示。
      }
      this.switchDialog(() => this.open({ id: target.id, notebookId: target.notebookId, title }));
    })();
  }

  /**
   * 右键发布先确认范围。首发和接管仍由批次流程展示实际清单后确认。
   */
  private openBlogFromTree(target: DocTreeTarget, currentTitle?: string) {
    if (this.dialog || this.blogBusy) return;
    const isNotebook = target.kind === 'notebook';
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
          <button class="b3-button b3-button--outline" data-blog-cancel type="button">${this.t('cancel')}</button>
          <button class="b3-button" data-blog-confirm type="button">${this.t('reviewBlogBatch')}</button>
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
      <div class="syp-row">
        <label for="syp-records-filter">${this.t('publishedFilter')}</label>
        <select id="syp-records-filter" class="b3-select" data-records-filter>
          <option value="active">${this.t('publishedFilterActive')}</option>
          <option value="history">${this.t('publishedFilterHistory')}</option>
        </select>
        <button class="b3-button b3-button--outline" data-records-refresh type="button">${this.t('refreshRecords')}</button>
      </div>
      <p class="syp-status" data-records-status role="status" aria-live="polite"></p>
      <ul class="syp-records" data-records></ul>
    </div>`, width: 'min(760px, 94vw)',
      destroyCallback: () => { if (this.dialog === dialog) this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const status = root.querySelector<HTMLElement>('[data-records-status]')!;
    const list = root.querySelector<HTMLElement>('[data-records]')!;
    const filter = root.querySelector<HTMLSelectElement>('[data-records-filter]')!;
    if (!origin || !device) { status.textContent = this.t('bindDeviceFirst'); return; }
    const site = new PublishSite(origin, this.transport);
    const alive = () => this.dialog === dialog;
    // 快速切换筛选时，较早发出的请求可能后返回；只认最后一次请求的结果。
    let loadRequest = 0;
    const load = async () => {
      const request = ++loadRequest;
      status.textContent = this.t('recordsLoading');
      try {
        const records = await site.listRecords(device, filter.value === 'history' ? 'history' : 'active');
        if (!alive() || request !== loadRequest) return;
        list.textContent = '';
        for (const record of records) list.append(this.recordRow(record, { site, device, reload: () => void load() }));
        status.textContent = records.length
          ? this.t('recordsCount', { count: records.length }) : this.t('noPublishedRecords');
      } catch (error) {
        if (alive() && request === loadRequest) status.textContent = this.errorText(error);
      }
    };
    filter.onchange = () => void load();
    root.querySelector<HTMLButtonElement>('[data-records-refresh]')!.onclick = () => void load();
    void load();
  }

  /** 单条记录只暴露当前状态允许的动作，避免对已撤销项再次执行撤下。 */
  private recordRow(record: PublishRecord, action: { site: PublishSite; device: Device; reload: () => void }): HTMLElement {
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
    title.textContent = record.title || this.t('untitledDocument');
    // 标题即链接：剪贴板不可用时仍能在浏览器打开后手动复制。
    title.href = record.url;
    title.target = '_blank';
    title.rel = 'noopener noreferrer';
    title.onclick = (event?: Event) => { event?.preventDefault(); this.openExternal(record.url); };
    const meta = document.createElement('span');
    meta.className = 'syp-record-meta';
    let metaText = `${this.t(record.kind === 'share' ? 'recordKindShare' : 'recordKindPost')} · ${this.t(statusKeys[record.status])}`;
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
      if (navigator.clipboard) await navigator.clipboard.writeText(value);
      else if (!document.execCommand('copy')) throw new Error();
      showMessage(this.t('copyBackgroundDone'), 8_000);
    } catch { showMessage(this.t('copyBackgroundFailed'), 4_000, 'error'); }
  }

  private confirmAction(message: string): Promise<boolean> {
    return new Promise((resolve) => {
      let confirmed = false;
      const dialog = new Dialog({ title: this.t('confirmActionTitle'), content: `<div class="syp-dialog">
        <p data-confirm-message></p>
        <div class="syp-actions">
          <button class="b3-button b3-button--outline" data-confirm-cancel type="button">${this.t('cancel')}</button>
          <button class="b3-button" data-confirm-ok type="button">${this.t('confirmAction')}</button>
        </div>
      </div>`, destroyCallback: () => resolve(confirmed) });
      const root = dialog.element;
      root.querySelector<HTMLElement>('[data-confirm-message]')!.textContent = message;
      root.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.onclick = () => dialog.destroy();
      root.querySelector<HTMLButtonElement>('[data-confirm-ok]')!.onclick = () => { confirmed = true; dialog.destroy(); };
    });
  }

  private async revokeShare(record: PublishRecord, site: PublishSite, device: Device, reload: () => void) {
    if (!await this.confirmAction(this.t('revokeShareConfirm'))) return;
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
    if (!await this.confirmAction(this.t('withdrawPostConfirm'))) return;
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
        <option value="link">${this.t('shareVisibilityLink')}</option>
        <option value="public">${this.t('shareVisibilityPublic')}</option>
        <option value="password">${this.t('shareVisibilityPassword')}</option>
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
        <button class="b3-button b3-button--outline" data-record-settings-cancel type="button">${this.t('cancel')}</button>
        <button class="b3-button" data-record-settings-save type="button">${this.t('save')}</button>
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
          <button class="b3-button b3-button--outline" data-draft-retry type="button" hidden>${this.t('draftRetryStatus')}</button>
          <button class="b3-button b3-button--outline" data-draft-withdraw type="button" hidden>${this.t('withdrawPost')}</button>
          <button class="b3-button" data-draft-done type="button">${this.t('completeAction')}</button>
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
            if (!await this.confirmAction(this.t('draftWithdrawConfirm', { title })) || !alive()) return;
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
    sources: readonly SourceDocument[] = []): Promise<boolean> {
    return new Promise((resolve) => {
      let confirmed = false;
      const events = new AbortController();
      const dialog = new Dialog({ title, width: 'min(540px, 94vw)',
        content: `<div class="syp-dialog">
          <div class="syp-preview" data-preview></div>
          <div class="syp-actions">
            <button class="b3-button b3-button--outline" data-cancel type="button">${this.t('cancel')}</button>
            <button class="b3-button" data-confirm type="button">${count ? this.t('confirmBlogCount', { count }) : this.t('confirmAction')}</button>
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
   * 扫描整棵子树后逐篇导出，草稿（含父级草稿）不进入批次。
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
      const scanned = scanBlogTree(await fetchBlogTree(target.notebookId, this.transport), root.path);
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
      await site.getDevice(device);
      const sources = [];
      for (const [index, doc] of docs.entries()) {
        showMessage(this.t('exportProgress', { current: index + 1, total: docs.length, title: doc.title }));
        enterStage('blogStageExport');
        const source = await exportDocument(doc.id, target.notebookId, this.transport, true, this.t('untitledDocument'));
        if (source.treePath !== doc.path.slice(0, -3)) throw new Error(this.t('documentMovedDuringExport'));
        sources.push({ ...source, siblingOrder: order.get(doc.id) });
      }
      // 文章地址只对单篇文档发布生效；整本笔记本没有固定地址。
      const documentId = target.kind === 'doc' ? target.id : undefined;
      const alias = documentId ? localStorage.getItem(aliasStorageKey(documentId))?.trim() || undefined : undefined;
      if (alias && !postAliasSchema.safeParse(alias).success) {
        throw new Error(this.t('articleAddressInvalid'));
      }
      enterStage('blogStagePackage');
      const batchTarget = { ...root, ...(alias ? { alias } : {}), ...(single ? { single: true } : {}) };
      let batch = await preparePostBatch(sources, batchTarget, device);
      // 导出可能耗时，接管状态须以导出后的设备和站点为准。
      enterStage('blogStageDeviceAfterExport');
      const me = await site.getDevice(device);
      const epochKey = takeoverEpochKey(device.deviceId);
      const takeover = me.autoPublish && localStorage.getItem(epochKey) !== String(me.epoch);
      const sourceKey = `siyuan-publish:blog-published:${origin}:${device.deviceId}:${root.notebookId}:${root.path}`;
      const knownPublished = localStorage.getItem(sourceKey) === '1';
      enterStage('blogStagePreview');
      const preview = await site.previewBatch(device, batch.manifest, { noWithdraw: mode !== 'publish' });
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
          ...(preview.withdrawn.length ? [{ label: this.t('withdrawn'), titles: preview.withdrawn.map((entry) => entry.title) }] : []),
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
        groups.push({ label: this.t('unchangedBlog'), titles: sources.filter(({ documentId }) => !changedIds.has(documentId)).map(({ title }) => title) });
        if (drafts.length) groups.push({ label: this.t('skippedBlogDrafts'), titles: drafts.map(({ title }) => title) });
      }
      if (updatesOnly && !changedIds.size) {
        showMessage(this.t('noBlogUpdates'), 4_000);
        return;
      }
      if (groups.length) {
        const title = firstPublish ? (zh ? '确认博客首发' : 'Review first blog publication')
          : updatesOnly ? this.t('updateBlog') : this.t(takeover ? 'confirmDeviceTakeover' : 'reviewBlogChanges');
        const count = sources.filter((source) => (!updatesOnly || changedIds.has(source.documentId)) && hasBlogBody(source)).length;
        if (!await this.confirmBlogPublish(title, groups, count,
          sources.filter((source) => (!updatesOnly || changedIds.has(source.documentId)) && hasBlogBody(source)))) {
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
      await site.submitShare(device, batch, { previewEpoch: preview.epoch, noWithdraw: updatesOnly });
      // 站点拒绝旧轮次的任务时，不把这次预览记为已完成接管确认。
      if (takeover) localStorage.setItem(epochKey, String(me.epoch));
      enterStage('blogStageResult');
      const end = Date.now() + 120_000;
      while (Date.now() < end) {
        const result = await site.getJob(device, batch.jobId);
        if (result.state === 'done' && 'posts' in result) {
          // 旧站不返回正文标记时，只对它确认处理成功的文档做本地判定。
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

  private open(target?: DocumentTarget, preferredShareUrl?: string) {
    if (this.dialog) return;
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
    const connection = get('[data-connection]');
    get<HTMLButtonElement>('[data-blog-navigation]').onclick = () => this.openBlogNavigation();
    const action = get<HTMLButtonElement>('[data-action]');
    const reset = get<HTMLButtonElement>('[data-reset]');
    const resend = get<HTMLButtonElement>('[data-resend]');
    const link = get<HTMLInputElement>('#syp-link');
    const status = get('[data-status]');
    let terminal = false;
    let missing = false;
    let reviewed: (PreparedShare & { manifest: PublishManifest }) | undefined;
    let reviewedSources: SourceDocument[] = [];
    let reviewedExpiry: number | undefined;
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
    get('[data-document]').textContent = target ? '' : this.t('selectDocumentDescription');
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
      const entries = Array.isArray(stored) ? stored.filter((item) => item?.origin !== entry.origin ||
        item.deviceId !== entry.deviceId || item.publicationId !== entry.publicationId) : [];
      await this.saveData(autoSharesFile, enabled ? [...entries, entry] : entries);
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
      autoShareRow.hidden = autoShareStatus.hidden = copyBackground.hidden = true;
      if (!alive()) return;
      // 内核状态文件是密钥是否可用的唯一依据；只有当前站点+设备的记录才算数。
      const status = await this.loadData(autoShareStatusFile).catch(() => undefined);
      if (!alive() || request !== shareAutoRequest) return;
      const { origin: currentOrigin, device: currentDevice } = this.session.current;
      const shareStatus = readShareStatus(status, currentOrigin && currentDevice
        ? { origin: currentOrigin, deviceId: currentDevice.deviceId } : undefined);
      const secretReady = shareStatus.kind === 'ready';
      // 分组只在确有开关可操作时出现；按钮和说明只在未配置密钥时展开，避免日常一直占位。
      const showGroup = () => { autoGroup.hidden = false; };
      const setConfigHelp = (needed: boolean) => {
        configHelp.hidden = false;
        configHelp.open = needed;
        configSummary.textContent = this.t(needed ? 'configHelpTitle' : 'configHelpSummaryDone');
      };
      if (creatingShare() && target && this.session.current.device) {
        showGroup();
        autoShareRow.hidden = autoShareStatus.hidden = false;
        copyBackground.hidden = false;
        autoShare.checked = newShareAuto;
        autoShare.disabled = this.busy;
        // 新建时状态缺失按首次使用引导；只有明确属于本机的 ready 才说“就绪”。
        autoShareStatus.textContent = this.t(secretReady ? 'shareAutoStateReady' :
          shareStatus.kind === 'other-device' ? 'shareAutoStateOtherDevice' : 'shareAutoStateUnconfigured');
        setConfigHelp(!secretReady);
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
      autoShare.checked = readAutoShares(stored, entry.origin, entry.deviceId).some((item) => item.publicationId === entry.publicationId);
      showGroup();
      autoShareRow.hidden = !share.membersComplete && !autoShare.checked;
      autoShare.disabled = this.busy || shareAutoBusy || (!share.membersComplete && !autoShare.checked);
      autoShareStatus.hidden = autoShareRow.hidden;
      copyBackground.hidden = autoShareRow.hidden;
      // 已配置只需步骤可查；未配置或身份不符时展开引导。
      setConfigHelp(shareStatus.kind === 'unconfigured' || shareStatus.kind === 'other-device');
      const code = shareStatus.kind === 'ready' ? shareStatus.failures[entry.publicationId] : undefined;
      autoShareStatus.textContent = this.t(
        shareStatus.kind === 'unconfigured' ? 'shareAutoStateUnconfigured' :
        shareStatus.kind === 'other-device' ? 'shareAutoStateOtherDevice' :
        shareStatus.kind === 'unknown' ? 'shareAutoStateUnknown' :
        !autoShare.checked ? 'shareAutoStateOff' : code ?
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
    for (const days of [1, 7, 30]) {
      expiry.querySelector<HTMLOptionElement>(`option[value="${days}"]`)!.textContent = this.t('shareExpiryDays', { count: days });
    }
    const shareControls = [...scopeOptions, visibility, password, expiry, expiryDate, burn];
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
      preparation?.abort();
      reviewed = undefined;
      reviewedSources = [];
      reviewedExpiry = undefined;
      if (alive() && target) paintPreview();
    };
    discardReview = () => {
      previewRequest?.abort();
      clearReview();
      password.value = '';
    };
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
    get<HTMLButtonElement>('[data-result-open]').onclick = () => { if (link.value) this.openExternal(link.value); };

    /**
     * 恢复历史版本后服务端会暂停该文章的自动更新（D34）。
     * 状态读取失败不阻塞发布主流程，只在确认暂停时展示。
     */
    const refreshPostState = async (): Promise<void> => {
      const { origin, device } = this.session.current;
      if (!target || !device || !origin) { if (alive()) autoUpdateRow.hidden = true; return; }
      // 站点暂停说明这一篇为什么停更；后台状态说明目录为什么整体没上线，两种原因不同时成立。
      const background = await this.backgroundStatusText({ kind: 'doc', id: target.id, notebookId: target.notebookId });
      try {
        const state = await new PublishSite(origin, this.transport).getPostState(device, target.id);
        if (!alive()) return;
        const paused = state?.autoUpdatePaused === true;
        autoUpdateRow.hidden = !paused && !background;
        autoUpdateText.textContent = paused ? this.t('autoUpdatePaused') : background ?? '';
      } catch {
        if (!alive()) return;
        autoUpdateRow.hidden = !background;
        autoUpdateText.textContent = background ?? '';
      }
    };

    const render = () => {
      if (!alive()) return;
      const { origin, device, jobId } = this.session.current;
      const dirty = address.value !== origin;
      const pairing = this.pairing;
      connection.hidden = !!link.value || (!!target && !!device);
      get('[data-publish-form]').hidden = !!link.value;
      address.disabled = this.busy;
      get<HTMLButtonElement>('[data-field] button').disabled = this.busy || !dirty;
      testConnection.disabled = this.busy || !address.value.trim();
      bind.hidden = !!device;
      bind.disabled = this.busy || dirty || !origin || this.checkedOrigin !== origin;
      bind.textContent = this.t(pairing?.state === 'claimed' ? 'checkPairingAgain' :
        pairing && (pairing.received || Date.now() < pairing.expiresAt) ? 'resumePairing' : 'getPairingCode');
      get('[data-device]').textContent = this.t(device ? 'deviceBoundStatus' : pairing?.state === 'awaitingClaim' ? 'deviceAwaitingClaim'
        : pairing?.state === 'awaitingApproval' ? 'devicePendingStatus' : 'deviceUnboundStatus');
      get('[data-pairing]').hidden = !pairing || !!device || pairing.state === 'claimed';
      if (pairing) {
        get('[data-code]').textContent = pairing.userCode;
        get<HTMLAnchorElement>('[data-verify]').href = pairing.verificationUrl;
      }
      get('[data-result]').hidden = !link.value;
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
      action.textContent = this.t(unfinished ? 'queryPublishResult' : updating || (shares.length > 0 && !hasTarget)
        ? (reviewed ? 'shareConfirmUpdate' : 'shareUpdate') : (reviewed ? 'shareConfirm' : 'shareReview'));
      action.disabled = this.busy || dirty || !device || (!unfinished &&
        (!target || shareLookup === 'loading' || !hasTarget || (updating && !update.membersComplete)));
      // 主按钮禁用时说明原因，不让用户对着灰按钮猜。用独立提示行，不覆盖任务状态。
      const blockedHint = !action.disabled ? '' : unfinished ? ''
        : dirty ? this.t('blockedSiteDirty') : !device ? this.t('blockedNoDevice')
        : shareLookup === 'loading' ? this.t('blockedLoading') : updating && !update.membersComplete ? this.t('shareMembersIncomplete') : '';
      actionHint.hidden = !blockedHint;
      actionHint.textContent = blockedHint;
      action.hidden = !!link.value;
      reset.hidden = !jobId || terminal || !missing;
      reset.disabled = this.busy;
      resumeAutoUpdate.disabled = this.busy;
      resend.hidden = !jobId || !missing || this.pending?.jobId !== jobId;
      resend.disabled = this.busy;
    };

    const syncShareMembers = () => {
      const update = selectedShare();
      originalMembers = (update?.members ?? (update && target && !update.hasDirectory
        ? [{ documentId: target.id, title: target.title, treePath: null, position: 0 }] : []))
        .map(({ documentId, title, treePath }) => ({ documentId, title, ...(treePath ? { treePath } : {}) }));
      candidates = [];
      selectedMembers.clear();
      for (const { documentId } of originalMembers) selectedMembers.add(documentId);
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
      shareTarget.value = preferredShareUrl ? (preferred ?? '')
        : (keepTarget ? previous : shares.length === 1 ? shares[0]!.shareUrl : '');
      if (preferredShareUrl && !preferred && shareLookup === 'ready') say(this.t('shareUpdateUnavailable'));
      syncShareMembers();
      refreshShareAuto();
      void refreshPreview();
      render();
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
        say(this.errorText(error));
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

    addMembers.onclick = () => void run(async () => {
      const update = selectedShare();
      if (!target || !update?.membersComplete || reviewed) return;
      say(this.t('scanningDocumentTree'));
      const docs = await previewShareDocuments(target.id, target.notebookId, 'tree', this.transport, this.t('untitledDocument'));
      if (!alive() || selectedShare() !== update) return;
      const known = new Set(originalMembers.map(({ documentId }) => documentId));
      candidates = docs.filter(({ documentId }) => !known.has(documentId));
      await refreshPreview();
      say(candidates.length ? this.t('shareChooseAdditions') : this.t('shareNoAdditions'));
    });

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
              link.value = result.shareUrl;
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
            if (['BASE_CONFLICT', 'NOT_FOUND'].includes(result.errorCode)) void refreshShares();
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
    action.onclick = () => void run(async () => {
      const { origin, device, jobId } = this.session.current;
      if (!device) return;
      const site = new PublishSite(origin, this.transport);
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
          const result = update
            ? await exportSelectedShareDocuments(target.id, target.notebookId,
              [...originalMembers, ...candidates].filter(({ documentId }) => selectedMembers.has(documentId)),
              update.hasDirectory, transport, untitled,
              progress, (title, error) => memberErrors.push(this.t('shareMemberUnreadable', { title, error: this.errorText(error) })))
            : await exportShareDocuments(target.id, target.notebookId, scope(), transport, untitled, progress);
          if (!alive() || controller.signal.aborted) return;
          if (!result) { paintPreview(); say(this.t('shareMembersBlocked')); return; }
          const { sources, target: batchTarget } = result;
          // 单篇导出可能没有携带内部路径，读回路径才能标出继承自上级的博客草稿。
          const paths = await Promise.all(sources.map(async (source) => source.treePath?.slice(1).split('/') ??
            (await resolvePublishRoot({ kind: 'doc', id: source.documentId, notebookId: source.notebookId }, transport))
              .path.slice(1).split('/')));
          const drafts = await fetchDrafts([...new Set(paths.flat())], transport);
          draftMembers = new Set(sources.filter((_, index) => paths[index]!.some((id) => drafts.has(id)))
            .map(({ documentId }) => documentId));
          const batch = await prepareShareBatch(sources, batchTarget, device, access, undefined, baseRevisionId);
          if (!alive() || controller.signal.aborted) return;
          reviewed = batch;
          reviewedSources = sources;
          reviewedExpiry = access?.expiresAt;
          previewRequest?.abort();
          preview = batch.manifest.documents;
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
      // 只有第二次点击才上传，复用已展示清单对应的原始 FormData。
      const share = reviewed;
      await site.checkDevice(device);
      if (!alive() || reviewed !== share) return;
      if (reviewedExpiry !== undefined && reviewedExpiry <= Date.now()) {
        clearReview();
        throw new Error(this.t('shareExpiryInvalid'));
      }
      clearReview();
      password.value = '';
      if (terminal) link.value = '';
      terminal = false;
      missing = false;
      // 请求可能已经受理但响应丢失，上传前记录任务 ID，关闭后仍可查询。
      this.session.track(share.jobId);
      this.pending = share;
      this.pendingShareAuto = share.manifest.baseRevisionId === null && newShareAuto
        ? { jobId: share.jobId, origin, deviceId: device.deviceId, documentId: target.id, notebookId: target.notebookId }
        : undefined;
      render();
      say(this.t('uploadingContent'));
      try { await site.submitShare(device, share); } catch (error) {
        if (error instanceof SiteError && ['UPLOAD_TOO_LARGE', 'INVALID_MANIFEST'].includes(error.code)) {
          terminal = true;
          this.pending = undefined;
        }
        throw error;
      }
      if (alive()) await follow(site, device, share.jobId, false, share.manifest.baseRevisionId !== null);
    });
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
        await site.submitShare(device, this.pending);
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
      await new PublishSite(origin, this.transport).resumeAutoUpdate(device, target.id);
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
