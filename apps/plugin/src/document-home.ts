import type { MessageKey } from './i18n.js';
import { postAliasSchema } from '@siyuan-publish/shared';
import { SiteError, type Device, type PublishSite, type WorkflowShare } from './site.js';

export type DocumentTarget = { id: string; notebookId: string; title: string };
export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 按钮图标只引用思源图标集里现存的 symbol（如 iconShare 不存在，缺名会渲染空白）。 */
const icon = (name: string) => `<svg class="syp-button-icon" aria-hidden="true"><use xlink:href="#${name}"></use></svg>`;
/** 改按钮文字时先取出图标，写完再放回最前，避免 textContent 把图标一起清掉。 */
const setLabel = (button: HTMLElement, text: string) => {
  const svg = button.querySelector('.syp-button-icon');
  button.textContent = text;
  if (svg) button.prepend(svg);
};

export function documentHomeMarkup(t: Translate) {
  return `<div class="syp-dialog syp-home" data-home>
    <p class="syp-document" data-home-document></p>
    <section class="syp-home-section"><div class="syp-home-heading"><h3>${t('homeDirectLinks')}</h3>
      <button class="b3-button" data-home-action="share" type="button">${icon('iconForward')}${t('homeNewShare')}</button></div>
      <p class="syp-record-meta" data-home-direct-status></p><ul class="syp-home-links" data-home-direct></ul></section>
    <section class="syp-home-section"><h3>${t('homeDirectoryLinks')}</h3>
      <p class="syp-record-meta" data-home-containing-status></p><ul class="syp-home-links" data-home-containing></ul>
      <button class="b3-button b3-button--text" data-home-reload type="button" hidden>${icon('iconRefresh')}${t('retryShareLookup')}</button></section>
    <section class="syp-home-section"><div class="syp-home-heading"><h3>${t('homeBlog')}</h3>
      <button class="b3-button b3-button--outline" data-home-action="blog" type="button">${icon('iconPublish')}${t('publishBlogCurrent')}</button></div>
      <p class="syp-record-meta" data-home-blog-status></p><div class="syp-home-inline" data-home-blog-links></div></section>
    <p data-home-status role="status" aria-live="polite"></p>
    <nav class="syp-home-nav" aria-label="${t('publishHome')}">
      <button class="b3-button b3-button--text" data-home-action="published" type="button">${icon('iconFiles')}${t('published')}</button>
      <button class="b3-button b3-button--text" data-home-action="status" type="button">${icon('iconTaskInProgress')}${t('publishStatus')}</button>
      <button class="b3-button b3-button--text" data-home-settings type="button">${icon('iconSettings')}${t('publishSettings')}</button>
      <button class="b3-button b3-button--text" data-home-changelog type="button">${icon('iconSparkles')}${t('whatsNew')}</button>
    </nav></div>`;
}

function button(label: string, action: () => void, primary = false, iconName?: string) {
  const element = document.createElement('button');
  element.className = primary ? 'b3-button' : 'b3-button b3-button--outline';
  element.type = 'button';
  if (iconName) element.insertAdjacentHTML('afterbegin', icon(iconName));
  // 名称可能带文档标题，用文本节点写入，避免标题里的尖括号被当成标签。
  element.append(document.createTextNode(label));
  element.onclick = action;
  return element;
}

function link(label: string, href: string) {
  const element = document.createElement('a');
  element.href = href;
  element.textContent = label;
  element.target = '_blank';
  element.rel = 'noopener noreferrer';
  return element;
}

export function shareDisplayName(share: WorkflowShare) {
  // 多条同名分享在未起备注名时用真实链接尾段区分。
  return share.remark || `${share.rootTitle} · ${share.shareUrl.slice(-6)}`;
}

type HomeActions = {
  alive: () => boolean;
  manage: (share: WorkflowShare) => void;
  settings: (share: WorkflowShare) => void;
  update: (share: WorkflowShare, whole: boolean, tell: (text: string) => void) => Promise<boolean>;
  error: (error: unknown) => string;
  issue: (share: WorkflowShare) => Promise<string>;
  blogSettings: () => void;
  updateBlog: () => void;
};

/** 链接发现与博客读取互相独立；较慢的上次查询不能盖过新一次重试的结果。 */
export function loadDocumentHome(root: HTMLElement, target: DocumentTarget, site: PublishSite, device: Device,
  t: Translate, actions: HomeActions) {
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const reload = get<HTMLButtonElement>('[data-home-reload]');
  const direct = get('[data-home-direct]'), containing = get('[data-home-containing]');
  const directStatus = get('[data-home-direct-status]'), containingStatus = get('[data-home-containing-status]');
  const homeStatus = get('[data-home-status]');
  let generation = 0;
  let updating = false;
  const updateControls = new Set<HTMLButtonElement>();
  async function readShares() {
    const request = ++generation;
    const current = () => actions.alive() && generation === request;
    reload.hidden = true;
    directStatus.textContent = t('readingShareLinks');
    containingStatus.textContent = '';
    direct.textContent = containing.textContent = '';
    updateControls.clear();
    try {
      const shares = await site.listRelatedShares(device, target.id);
      if (!current()) return;
      for (const share of shares) {
        const isDirect = share.rootDocumentId === target.id;
        const row = document.createElement('li');
        row.className = 'syp-home-link';
        row.dataset.publicationId = share.publicationId;
        const heading = document.createElement('div');
        heading.className = 'syp-home-heading';
        const title = link(shareDisplayName(share), share.shareUrl);
        title.className = 'syp-record-title';
        const access = document.createElement('span');
        access.className = 'syp-record-meta';
        access.textContent = t(share.visibility === 'public' ? 'shareVisibilityPublic' : share.visibility === 'link' ? 'shareVisibilityLink' : 'shareVisibilityPassword');
        heading.append(title, access);
        const meta = document.createElement('p');
        meta.className = 'syp-record-meta';
        meta.textContent = t('homeShareDetails', { title: share.rootTitle, count: share.members.length,
          time: new Date(share.updatedAt).toLocaleString() });
        const feedback = document.createElement('p');
        feedback.setAttribute('role', 'status');
        feedback.className = 'syp-home-feedback';
        const buttons = document.createElement('div');
        buttons.className = 'syp-record-actions';
        const publish = async (whole: boolean) => {
          if (updating || !current()) return;
          updating = true;
          for (const control of updateControls) control.disabled = true;
          const tell = (text: string) => { if (current()) feedback.textContent = text; };
          try {
            if (await actions.update(share, whole, tell) && current()) {
              homeStatus.textContent = t('homeUpdated', { title: shareDisplayName(share) });
              await readShares();
            }
          } catch (error) {
            tell(actions.error(error));
            if (error instanceof SiteError && ['BASE_CONFLICT', 'SHARE_INACTIVE', 'NOT_FOUND'].includes(error.code)) reload.hidden = false;
          } finally {
            updating = false;
            for (const control of updateControls) control.disabled = false;
          }
        };
        const primary = button(t('homeUpdateOne', { title: target.title }), () => void publish(false), true, 'iconRefresh');
        primary.dataset.updateOne = '';
        const manage = button(t('shareAddMembers'), () => actions.manage(share), false, 'iconUsers');
        manage.dataset.manage = '';
        buttons.append(primary, manage);
        updateControls.add(primary);
        if (share.hasDirectory || share.members.length > 1) {
          const whole = button(t('homeUpdateWhole'), () => void publish(true), false, 'iconRefresh');
          updateControls.add(whole); buttons.append(whole);
        }
        buttons.append(button(t('homeLinkSettings'), () => actions.settings(share), false, 'iconSettings'));
        if (share.latestFailure) {
          const failure = share.latestFailure;
          const member = 'documentId' in failure && share.members.find((item) => item.documentId === failure.documentId);
          feedback.textContent = t(member ? 'homeDocumentFailure' : 'homeLinkFailure', { title: member ? member.title : '',
            reason: failure.message || actions.error(new SiteError(failure.code)) });
        }
        const background = document.createElement('p');
        background.className = 'syp-home-feedback';
        void actions.issue(share).then((message) => { if (current()) background.textContent = message; }).catch(() => {});
        row.append(heading, meta, feedback, background, buttons);
        (isDirect ? direct : containing).append(row);
      }
      directStatus.textContent = shares.some((s) => s.rootDocumentId === target.id) ? '' : t('homeNoDirect');
      containingStatus.textContent = shares.some((s) => s.rootDocumentId !== target.id) ? '' : t('homeNoContaining');
    } catch (error) {
      if (!current()) return;
      directStatus.textContent = t('shareLookupFailed', { error: actions.error(error) });
      reload.hidden = false;
    }
  }
  reload.onclick = () => void readShares();
  void readShares();
  const blogStatus = get('[data-home-blog-status]');
  const blogLinks = get('[data-home-blog-links]');
  blogLinks.append(button(t('blogDocumentSettings'), actions.blogSettings, false, 'iconSettings'));
  blogStatus.textContent = t('homeBlogLoading');
  void site.getPostState(device, target.id).then((post) => {
    if (!actions.alive()) return;
    blogStatus.textContent = t(!post ? 'homeBlogUnpublished' : post.readable ? 'homeBlogOnline' :
      post.status === 'withdrawn' ? 'recordStatusWithdrawn' : 'homeBlogUnknown');
    if (post?.readable && postAliasSchema.safeParse(post.alias).success) {
      blogLinks.append(link(t('homeReadBlog'), `${site.origin}/blog/${encodeURIComponent(post.alias)}`));
      const action = get<HTMLButtonElement>('[data-home-action="blog"]');
      setLabel(action, t('updateContent'));
      action.onclick = actions.updateBlog;
    }
  }, (error) => { if (actions.alive()) blogStatus.textContent = actions.error(error); });
}
