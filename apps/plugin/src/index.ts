import { Dialog, getActiveEditor, getFrontend, Plugin, showMessage } from 'siyuan';
import { postAliasSchema } from '@siyuan-publish/shared';
import { blogRootConfirmUrl, docTreeTarget, resolveBlogRootSource, resolvePublishRoot, type DocTreeTarget } from './blog-root.js';
import { readDraft, setDraft } from './blog-draft.js';
import { fetchBlogSiblingOrder, fetchBlogTree, scanBlogTree } from './blog-tree.js';
import { preparePostBatch, prepareShare, type PreparedShare } from './publish.js';
import { DeviceSession } from './session.js';
import { PublishSite, SiteError, type BatchPreview, type Pairing } from './site.js';
import { exportDocument } from './siyuan-document.js';
import { createSiyuanTransport } from './siyuan-transport.js';
import './index.css';

const label = '发布当前文档';
// esbuild 构建时注入默认站点；测试环境没有该常量时回退为空字符串。
declare const __DEFAULT_SITE__: string;
const defaultSite = typeof __DEFAULT_SITE__ === 'string' ? __DEFAULT_SITE__ : '';
// 文章地址按文档存在本机：它是作者的发布意图，不随思源工作区同步到其他设备。
const aliasStorageKey = (documentId: string) => `siyuan-publish:alias:v1:${documentId}`;
const takeoverEpochKey = (deviceId: string) => `siyuan-publish:takeover-epoch:${deviceId}`;
const markup = `<div class="syp-dialog">
  <form class="syp-row" data-field="settings">
    <label for="syp-site">发布站地址</label>
    <input id="syp-site" class="b3-text-field" type="text" inputmode="url" placeholder="https://share.example.com" autocomplete="off" required>
    <button class="b3-button b3-button--outline" type="submit">保存地址</button>
  </form>
  <div class="syp-row"><span>本机设备</span><span data-device></span>
    <button class="b3-button b3-button--outline" data-bind type="button">获取绑定短码</button></div>
  <div class="syp-section" data-pairing hidden>
    <div>设备短码 <code data-code></code></div>
    <div>在发布站登录并输入短码，确认后此处会自动完成绑定。</div>
    <a data-verify target="_blank" rel="noopener noreferrer">打开设备确认页</a>
  </div>
  <div class="syp-section">
    <p class="syp-document" data-title hidden></p>
    <p data-document></p>
    <form class="syp-row" data-alias-row hidden>
      <label for="syp-alias">文章地址</label>
      <input id="syp-alias" class="b3-text-field" type="text" placeholder="留空使用文档 ID" autocomplete="off" spellcheck="false">
    </form>
    <p class="syp-status" data-alias-hint hidden>只对博客发布生效，可填中文；改地址后旧地址自动跳转。</p>
    <div class="syp-row" data-autoupdate hidden>
      <span>自动更新</span><span data-autoupdate-text></span>
      <button class="b3-button b3-button--outline" data-resume type="button">恢复自动更新</button>
    </div>
    <div class="syp-actions">
      <button class="b3-button b3-button--text" data-reset type="button" hidden>清除任务记录</button>
      <button class="b3-button b3-button--outline" data-resend type="button" hidden>重试同一次上传</button>
      <button class="b3-button" data-action type="button">发布并创建新链接</button>
    </div>
  </div>
  <p class="syp-status" data-status role="status" aria-live="polite"></p>
  <div class="syp-row" data-result hidden>
    <label for="syp-link">分享链接</label>
    <input id="syp-link" class="b3-text-field" readonly>
    <button class="b3-button b3-button--outline" data-copy type="button">复制链接</button>
  </div>
</div>`;

type DocumentTarget = { id: string; notebookId: string; title: string };
function documentTarget(editor: NonNullable<ReturnType<typeof getActiveEditor>>['protyle'] | undefined): DocumentTarget | undefined {
  if (!editor) return;
  const { block, notebookId, title } = editor;
  if (!block.rootID || !notebookId) return;
  // 移动端不在编辑器内渲染标题输入节点，统一通过标题对象读取摘要。
  return { id: block.rootID, notebookId, title: title?.getText().trim() || '当前文档' };
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';

export default class SiyuanPublish extends Plugin {
  private dialog: Dialog | undefined;
  private takeoverDialog: Dialog | undefined;
  // 浏览器本机存储不走思源工作区同步，每台设备仍需独立授权。
  private readonly session = new DeviceSession({
    getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value),
  }, 'siyuan-publish:device:v1', defaultSite);
  private readonly transport = createSiyuanTransport();
  private pending: PreparedShare | undefined;
  private busy = false;
  private blogBusy = false;

  onload() {
    this.addTopBar({ id: 'siyuan-publish', title: label, icon: 'iconShare', callback: () => this.openForCurrentDocument(), position: 'right' });
    this.addCommand({ langKey: 'publish-current-document', langText: label, callback: (context) => {
      this.open(documentTarget(context?.protyle ?? getActiveEditor()?.protyle));
    } });
    // 文档树右键是博客日常入口；事件可能由思源多次触发，回调必须可重入。
    this.eventBus.on('open-menu-doctree', (event) => {
      const target = docTreeTarget(event.detail);
      if (!target) return;
      event.detail.menu.addItem({ label: '设为博客根目录', icon: 'iconFile', click: () => void this.addBlogRoot(target) });
      event.detail.menu.addItem({ label: '发布到博客（含子文档）', icon: 'iconUpload',
        click: () => void this.publishTree(target) });
      if (target.kind !== 'doc') return;
      // 菜单先出现，草稿状态异步补齐后再追加切换项。
      void readDraft(target.id, this.transport).then((draft) => {
        event.detail.menu.addItem({ label: draft ? '取消博客草稿' : '标记为博客草稿', icon: 'iconDraft',
          click: () => void this.toggleDraft(target.id, !draft) });
      }).catch(() => undefined);
    });
  }

  onunload() { this.dialog?.destroy(); this.takeoverDialog?.destroy(); }

  openSetting() { this.open(); }

  /**
   * 右键入口只负责把来源带到站点，写权限仍由作者在网页确认。
   * 站点地址来自本机已保存设置，未配置时先提示，不静默失败。
   */
  private async addBlogRoot(target: DocTreeTarget) {
    const { origin } = this.session.current;
    if (!origin) {
      showMessage('请先打开「发布当前文档」保存发布站地址。', 4_000, 'error');
      return;
    }
    try {
      const source = await resolveBlogRootSource(target, this.transport);
      // 与设备确认页一致，用带 target 的链接交给宿主打开，桌面端会转到系统浏览器。
      const link = document.createElement('a');
      link.href = blogRootConfirmUrl(origin, source);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.click();
      showMessage('已打开确认页，请用作者账号确认。');
    } catch (error) {
      showMessage(errorText(error), 4_000, 'error');
    }
  }

  private openForCurrentDocument() {
    this.open(documentTarget(getActiveEditor()?.protyle));
  }

  private async toggleDraft(documentId: string, draft: boolean) {
    try {
      await setDraft(documentId, draft, this.transport);
      showMessage(draft ? '已标记为博客草稿，整棵子树暂停发布。' : '已取消博客草稿。');
    } catch (error) {
      showMessage(errorText(error), 4_000, 'error');
    }
  }

  private confirmTakeover(preview: BatchPreview): Promise<boolean> {
    return new Promise((resolve) => {
      let confirmed = false;
      const events = new AbortController();
      const dialog = new Dialog({ title: '确认设备接管后的内容差异', width: 'min(540px, 94vw)',
        content: `<div class="syp-dialog">
          <div class="syp-preview" data-preview></div>
          <div class="syp-actions">
            <button class="b3-button b3-button--outline" data-cancel type="button">取消</button>
            <button class="b3-button" data-confirm type="button">确认并发布</button>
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
      const groups = [
        { label: '新增', titles: preview.added.map((entry) => entry.title) },
        { label: '修改', titles: preview.modified.map((entry) => `${entry.currentTitle} → ${entry.title}`) },
        { label: '撤下', titles: preview.withdrawn.map((entry) => entry.title) },
      ];
      for (const { label, titles } of groups) {
        const section = document.createElement('section');
        section.className = 'syp-section';
        const heading = document.createElement('p');
        heading.className = 'syp-document';
        heading.textContent = `${label} ${titles.length} 篇`;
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
      dialog.element.querySelector<HTMLButtonElement>('[data-confirm]')!.addEventListener('click', () => {
        confirmed = true;
        dialog.destroy();
      }, { signal: events.signal });
      dialog.element.querySelector<HTMLButtonElement>('[data-cancel]')!.addEventListener('click', () => dialog.destroy(),
        { signal: events.signal });
    });
  }

  /** 扫描整棵子树后逐篇导出，草稿（含父级草稿）不进入批次。 */
  private async publishTree(target: DocTreeTarget) {
    if (this.blogBusy) return;
    const { origin, device } = this.session.current;
    if (!origin) { showMessage('请先打开「发布当前文档」保存发布站地址。', 4_000, 'error'); return; }
    if (!device) { showMessage('请先在「发布当前文档」中绑定设备。', 4_000, 'error'); return; }
    this.blogBusy = true;
    try {
      const root = await resolvePublishRoot(target, this.transport);
      showMessage('正在扫描文档树…');
      const scanned = scanBlogTree(await fetchBlogTree(target.notebookId, this.transport), root.path);
      if (!scanned.length) throw new Error('未能确认这个根目录下的文档。');
      const docs = scanned.filter((doc) => !doc.draft);
      const skipped = scanned.length - docs.length;
      const order = await fetchBlogSiblingOrder(target.notebookId, docs, this.transport);
      const site = new PublishSite(origin, this.transport);
      // 先确认设备仍有效再导出：撤销后不必等整棵树导完才报错。
      const me = await site.getDevice(device);
      const sources = [];
      for (const [index, doc] of docs.entries()) {
        showMessage(`正在导出 ${index + 1}/${docs.length}：${doc.title}`);
        const source = await exportDocument(doc.id, target.notebookId, this.transport, true);
        if (source.treePath !== doc.path.slice(0, -3)) throw new Error('导出时文档位置已变化，请重新发布。');
        sources.push({ ...source, siblingOrder: order.get(doc.id) });
      }
      // 文章地址只对单篇文档发布生效；整本笔记本没有固定地址。
      const documentId = target.kind === 'doc' ? target.id : undefined;
      const alias = documentId ? localStorage.getItem(aliasStorageKey(documentId))?.trim() || undefined : undefined;
      if (alias && !postAliasSchema.safeParse(alias).success) {
        throw new Error('文章地址只能包含文字、数字、下划线和连字符。');
      }
      const batch = await preparePostBatch(sources, alias ? { ...root, alias } : root, device);
      const epochKey = takeoverEpochKey(device.deviceId);
      if (me.autoPublish && localStorage.getItem(epochKey) !== String(me.epoch)) {
        const preview = await site.previewBatch(device, batch.manifest);
        // 读取状态后若又切换了设备，当前差异已过期，留待重新发布确认。
        if (preview.epoch !== me.epoch) throw new Error('自动发布设备已变化，请重新发布以确认最新差异。');
        if (preview.added.length || preview.modified.length || preview.withdrawn.length) {
          if (!await this.confirmTakeover(preview)) {
            showMessage('已取消发布，网站内容没有变化。');
            return;
          }
        } else {
          showMessage('网站内容与这台设备一致，开始发布。');
        }
        localStorage.setItem(epochKey, String(me.epoch));
      }
      this.session.track(batch.jobId);
      showMessage('正在上传正文和附件…');
      await site.submitShare(device, batch);
      const end = Date.now() + 120_000;
      while (Date.now() < end) {
        const result = await site.getJob(device, batch.jobId);
        if (result.state === 'done' && 'posts' in result) {
          showMessage(`已发布 ${result.posts.length} 篇${skipped ? `，跳过 ${skipped} 篇草稿` : ''}。`, 6_000);
          return;
        }
        if (result.state === 'failed') throw new SiteError(result.errorCode);
        await wait(1_500);
      }
      throw new SiteError('POLL_TIMEOUT');
    } catch (error) {
      showMessage(errorText(error), 5_000, 'error');
    } finally {
      this.blogBusy = false;
    }
  }

  private open(target?: DocumentTarget) {
    if (this.dialog) return;
    const dialog = new Dialog({ title: '思源发布站', content: markup, width: 'min(540px, 94vw)',
      destroyCallback: () => { this.dialog = undefined; } });
    this.dialog = dialog;
    const root = dialog.element;
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
    const address = get<HTMLInputElement>('#syp-site');
    const bind = get<HTMLButtonElement>('[data-bind]');
    const action = get<HTMLButtonElement>('[data-action]');
    const reset = get<HTMLButtonElement>('[data-reset]');
    const resend = get<HTMLButtonElement>('[data-resend]');
    const link = get<HTMLInputElement>('#syp-link');
    const status = get('[data-status]');
    let pairing: Pairing | undefined;
    let terminal = false;
    let missing = false;
    const alive = () => this.dialog === dialog;
    const say = (text: string) => { if (alive()) status.textContent = text; };
    address.value = this.session.current.origin;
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
    get('[data-document]').textContent = target
      ? '发布后，取得链接的人可阅读这篇文档和随文上传的附件。'
      : '打开要分享的文档，再运行「发布当前文档」。';

    /**
     * 恢复历史版本后服务端会暂停该文章的自动更新（D34）。
     * 状态读取失败不阻塞发布主流程，只在确认暂停时展示。
     */
    const refreshPostState = async (): Promise<void> => {
      const { origin, device } = this.session.current;
      if (!target || !device || !origin) { if (alive()) autoUpdateRow.hidden = true; return; }
      try {
        const state = await new PublishSite(origin, this.transport).getPostState(device, target.id);
        if (!alive()) return;
        autoUpdateRow.hidden = state?.autoUpdatePaused !== true;
        if (state?.autoUpdatePaused) autoUpdateText.textContent = '因恢复历史版本已暂停';
      } catch {
        if (alive()) autoUpdateRow.hidden = true;
      }
    };

    const render = () => {
      if (!alive()) return;
      const { origin, device, jobId } = this.session.current;
      const dirty = address.value !== origin;
      address.disabled = this.busy;
      get<HTMLButtonElement>('[data-field] button').disabled = this.busy || !dirty;
      bind.hidden = !!device || !!pairing;
      bind.disabled = this.busy || dirty || !origin;
      get('[data-device]').textContent = device ? '已绑定' : pairing ? '等待确认' : '未绑定';
      get('[data-pairing]').hidden = !pairing;
      get('[data-result]').hidden = !link.value;
      action.textContent = jobId && !terminal ? '查询发布结果' : '发布并创建新链接';
      action.disabled = this.busy || dirty || !device || ((!jobId || terminal) && !target);
      reset.hidden = !jobId || terminal || !missing;
      reset.disabled = this.busy;
      resumeAutoUpdate.disabled = this.busy;
      resend.hidden = !jobId || !missing || this.pending?.jobId !== jobId;
      resend.disabled = this.busy;
    };

    const run = async (work: () => Promise<void>) => {
      if (this.busy) return;
      this.busy = true;
      render();
      try { await work(); } catch (error) {
        say(errorText(error));
        if (error instanceof SiteError && ['DEVICE_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) {
          try { this.session.forgetDevice(); this.pending = undefined; } catch (storageError) { say(errorText(storageError)); }
        }
      } finally {
        this.busy = false;
        render();
        // 任务运行时关闭再打开，解除新面板上随任务禁用的操作。
        if (!alive()) this.dialog?.element.dispatchEvent(new Event('syp-update'));
      }
    };

    const follow = async (site: PublishSite, device: NonNullable<typeof this.session.current.device>,
      jobId: string, once = false) => {
      const end = Date.now() + 60_000;
      do {
        try {
          const result = await site.getJob(device, jobId);
          missing = false;
          this.pending = undefined;
          if (!alive()) return;
          if (result.state === 'done') {
            terminal = true;
            // 文档树批量发布不经过这个面板；这里只处理单篇分享链接。
            link.value = 'shareUrl' in result ? result.shareUrl : '';
            // 自动查询的是历史任务，文案不能说得像刚刚发布了当前文档。
            say(once ? '已恢复上次发布结果。'
              : 'posts' in result ? `已发布 ${result.posts.length} 篇文章。` : '发布成功，分享链接已可访问。');
            return;
          }
          if (result.state === 'failed') {
            terminal = true;
            throw new SiteError(result.errorCode);
          }
          say(result.state === 'queued' ? '排队中…' : '发布站正在处理文档…');
          // 打开面板时的自动查询只查一次，仍在处理则保留「查询发布结果」让用户继续跟随。
          if (once) return;
        } catch (error) {
          if (error instanceof SiteError && error.code === 'NOT_FOUND') {
            missing = true;
            say(this.pending ? '暂未查到任务，可以重试同一次上传。' : '暂未查到任务，可以再次查询或清除任务记录。');
            return;
          }
          // 网络暂时中断时继续轮询，服务端可能已经完成。
          if (!(error instanceof SiteError) || error.code !== 'UNREACHABLE') throw error;
          say('网络中断，正在重试…');
        }
        if (!alive()) return;
        await wait(1_000);
      } while (alive() && Date.now() < end);
      if (alive()) throw new SiteError('POLL_TIMEOUT');
    };

    root.addEventListener('syp-update', render);
    address.addEventListener('input', render);
    get('[data-field]').addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.busy) return;
      try {
        const previous = this.session.current.origin;
        this.session.setOrigin(address.value);
        address.value = this.session.current.origin;
        if (previous !== address.value) {
          this.pending = undefined;
          pairing = undefined;
          terminal = false;
          missing = false;
          link.value = '';
        }
        say('发布站地址已保存。');
      } catch (error) { say(errorText(error)); }
      render();
    });
    bind.onclick = () => void run(async () => {
      try {
        const site = new PublishSite(this.session.current.origin, this.transport);
        const frontend = getFrontend();
        say('正在获取设备短码…');
        pairing = await site.startPairing(`思源 · ${frontend.includes('mobile') ? '手机' : '桌面'}`, frontend);
        if (!alive()) return;
        get('[data-code]').textContent = pairing.userCode;
        get<HTMLAnchorElement>('[data-verify]').href = pairing.verificationUrl;
        render();
        say('等待你在发布站确认设备。');
        while (alive() && Date.now() < pairing.expiresAt) {
          const device = await site.claimPairing(pairing.deviceCode);
          // 确认后凭据只发一次。即使刚关闭面板，也要保存已经领取的设备令牌。
          if (device) {
            this.session.bind(site.origin, device);
            say('设备绑定成功。');
            void refreshPostState();
            return;
          }
          await wait(3_000);
        }
        if (alive()) throw new SiteError('DEVICE_AUTHORIZATION_NOT_FOUND');
      } finally { pairing = undefined; }
    });
    action.onclick = () => void run(async () => {
      const { origin, device, jobId } = this.session.current;
      if (!device) return;
      const site = new PublishSite(origin, this.transport);
      if (jobId && !terminal) {
        say('正在查询发布结果…');
        await follow(site, device, jobId);
        return;
      }
      if (!target) return;
      say('正在导出当前文档及附件…');
      await site.checkDevice(device);
      const share = await prepareShare(await exportDocument(target.id, target.notebookId), device);
      if (!alive()) return;
      if (terminal) link.value = '';
      terminal = false;
      missing = false;
      // 请求可能已经受理但响应丢失，上传前记录任务 ID，关闭后仍可查询。
      this.session.track(share.jobId);
      this.pending = share;
      render();
      say('正在上传正文和附件…');
      try { await site.submitShare(device, share); } catch (error) {
        if (error instanceof SiteError && ['UPLOAD_TOO_LARGE', 'INVALID_MANIFEST'].includes(error.code)) {
          terminal = true;
          this.pending = undefined;
        }
        throw error;
      }
      if (alive()) await follow(site, device, share.jobId);
    });
    resend.onclick = () => void run(async () => {
      const { origin, device, jobId } = this.session.current;
      if (!device || !this.pending || this.pending.jobId !== jobId) return;
      const site = new PublishSite(origin, this.transport);
      say('正在重试原上传…');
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
      if (!window.confirm('清除本机任务记录？已经发布的分享不会撤销。')) return;
      try {
        this.session.track(null);
        this.pending = undefined;
        missing = false;
        say('已清除任务记录。');
      } catch (error) { say(errorText(error)); }
      render();
    };
    resumeAutoUpdate.onclick = () => void run(async () => {
      const { origin, device } = this.session.current;
      if (!target || !device || !origin) return;
      say('正在恢复自动更新…');
      await new PublishSite(origin, this.transport).resumeAutoUpdate(device, target.id);
      if (alive()) { autoUpdateRow.hidden = true; say('已恢复自动更新，下次源笔记变化会照常同步。'); }
    });
    get<HTMLButtonElement>('[data-copy]').onclick = async () => {
      link.select();
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(link.value);
        else if (!document.execCommand('copy')) throw new Error();
        say('链接已复制。');
      } catch { say('请复制已选中的分享链接。'); }
    };
    link.addEventListener('focus', () => link.select());
    render();
    if (this.session.current.jobId) {
      // 打开面板时先查一次上次任务：已完成就直接展示结果，让按钮回到「发布并创建新链接」，
      // 避免用户把「查询发布结果」误当成发布当前文档；仍在处理时保留查询按钮。
      void run(async () => {
        const { origin, device, jobId } = this.session.current;
        if (!origin || !device || !jobId) return;
        say('正在查询上次发布结果…');
        await follow(new PublishSite(origin, this.transport), device, jobId, true);
      });
    }
    void refreshPostState();
  }
}
