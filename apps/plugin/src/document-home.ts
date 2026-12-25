import type { MessageKey } from './i18n.js';
import type { Destination } from './multi-update.js';
import type { PublishTransport } from './publish-transport.js';
import { action, element, showReview } from './review-panel.js';
import { postAliasSchema } from '@siyuan-publish/shared';
import { SiteError, type Device, type PublishSite, type WorkflowShare } from './site.js';

export type DocumentTarget = { id: string; notebookId: string; title: string };
export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;
export type IndicatorState = 'checking' | 'paused' | 'automatic' | 'unknown' | 'fixed';
type ProtectionState = Awaited<ReturnType<PublishSite['protection']>>;
type DestinationPage = Awaited<ReturnType<PublishSite['destinations']>>;
type BlogState = Awaited<ReturnType<PublishSite['getPostState']>>;
export type AutomaticState = {
  shares: Set<string>;
  blog: boolean;
  unknown: MessageKey[];
  protection: PromiseSettledResult<ProtectionState>;
  destinations: PromiseSettledResult<DestinationPage>;
  blogState?: PromiseSettledResult<BlogState>;
};
export type DocumentInspection = {
  automatic: Promise<AutomaticState>;
  protection: Promise<ProtectionState>;
  destinations: Promise<DestinationPage>;
  blogState: () => Promise<BlogState>;
};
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
    <div class="syp-home-heading"><p class="syp-document" data-home-document></p>
      <div class="syp-actions">
        <button type="button" class="b3-button b3-button--text" data-home-action="status">${icon('iconTaskInProgress')}${t('reviewCenter')}</button>
        <button class="b3-button" data-review-multiple disabled type="button">${t('reviewMulti')}</button>
      </div></div>
    <div class="syp-protection" data-protection role="status">${t('reviewUnknown')}</div>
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

export function shareDisplayName(share: Pick<WorkflowShare, 'remark' | 'rootTitle' | 'shareUrl'>) {
  // 多条同名分享在未起备注名时用真实链接尾段区分。
  return share.remark || `${share.rootTitle} · ${share.shareUrl.slice(-6)}`;
}

type HomeActions = {
  alive: () => boolean;
  transport: PublishTransport;
  signal: AbortSignal;
  retry: string[];
  copy: (url: string) => void;
  inspect: (refresh?: boolean) => DocumentInspection;
  indicator: (message: string, state: IndicatorState) => void;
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
  const view = get('[data-home]');
  const protection = get('[data-protection]');
  const multi = get<HTMLButtonElement>('[data-review-multiple]');
  const blogStatus = get('[data-home-blog-status]'), blogLinks = get('[data-home-blog-links]');
  const blogAction = get<HTMLButtonElement>('[data-home-action="blog"]');
  const originalBlog = blogAction.onclick;
  const more = button(t('reviewLoadMore'), () => void readShares(cursor));
  more.hidden = true;
  reload.after(more);
  type Summary = Awaited<ReturnType<PublishSite['destinations']>>['shares'][number];
  const rows = new Map<string, Destination>();
  const labels = new Map<string, HTMLElement>();
  let state: Awaited<ReturnType<PublishSite['protection']>> | undefined;
  let automatic: AutomaticState | undefined;
  let blogPaused = false, readingShares = true, readingBlog = true;
  let cursor: string | undefined;
  let legacy = false, updating = false, reviewing = false, busy = false, incomplete = false;
  let generation = 0, blogGeneration = 0, protectionGeneration = 0;
  let retry = actions.retry;
  const available = () => actions.alive() && !reviewing;
  function risk() {
    if (!available() || busy) return;
    const names: string[] = [];
    const affected: string[] = [];
    const uncertainty = new Set<MessageKey>(automatic?.unknown ?? []);
    if (!automatic) uncertainty.add('reviewUnknownSite');
    if (readingShares || cursor) uncertainty.add('reviewUnknownDestinations');
    if (readingBlog) uncertainty.add('reviewUnknownBlogState');
    if (!state) uncertainty.add('reviewUnknownProtection');
    if (incomplete) uncertainty.add('reviewUnknownRecords');
    const unknown = [...uncertainty].map(key => t(key)).join('、');
    for (const item of rows.values()) {
      const configured = automatic ? (item.kind === 'post' ? automatic.blog : automatic.shares.has(item.publicationId)) : undefined;
      const canBeUnverified = !automatic || uncertainty.has('reviewUnknownSite') || uncertainty.has('reviewUnknownOtherDevices') ||
        uncertainty.has('reviewUnknownDestinations') || (item.kind === 'share' ? uncertainty.has('reviewUnknownShareSettings') :
          uncertainty.has('reviewUnknownBlogDevice') || uncertainty.has('reviewUnknownBlogState'));
      const enabled = item.historyPaused ? false : configured === true ? true : canBeUnverified ? undefined : configured;
      const label = labels.get(item.publicationId);
      if (label) label.textContent = [item.access, item.historyPaused ? t('historySharePaused') :
        enabled === undefined ? t('reviewUnknown') : t(enabled ? state?.paused ? 'reviewNowPaused' : 'reviewAuto' : 'reviewFixed')].filter(Boolean).join(' · ');
      if (enabled) names.push(item.name);
      if (enabled !== false) affected.push(item.publicationId);
    }
    // 自动目录也会收录尚未首发的文章。查询完成前不能误报为固定版本。
    if (automatic?.blog && !blogPaused && !names.includes(t('reviewPublic'))) names.push(t('reviewPublic'));
    const uncertain = uncertainty.size > 0;
    const messageAfterResume = () => names.length ? t('reviewAutomatic', { names: names.join('、') }) : t('reviewFixed');
    const checking = readingShares || readingBlog || automatic === undefined;
    const message = state?.paused ? t('reviewPaused') : names.length && uncertain
      ? t('reviewAutomaticPartial', { names: names.join('、'), reason: unknown })
      : names.length ? messageAfterResume() : checking ? t('reviewAutoChecking')
      : uncertain ? t('reviewUnknownWithReason', { reason: unknown }) : t('reviewFixed');
    const indicator: IndicatorState = state?.paused ? 'paused' : names.length ? 'automatic' : checking ? 'checking' : uncertain ? 'unknown' : 'fixed';
    actions.indicator(message, indicator);
    protection.classList.toggle('is-paused', !!state?.paused);
    protection.replaceChildren(element('span', '', message));
    if (state) {
      const previous = state;
      const toggle = button(t(previous.paused ? 'reviewResume' : 'reviewPause'), () => {
        if (!previous.paused) { void changeProtection(previous); return; }
        if (affected.length) {
          review(affected, previous);
          return;
        }
        protection.replaceChildren(element('p', '', t('reviewResumeNote') + ' ' +
          (uncertain ? t('reviewUnavailable') : messageAfterResume())), action(t('cancel'), risk),
          action(t('reviewSubmitResume'), () => void changeProtection(previous), true));
      });
      toggle.disabled = previous.paused && (readingShares || readingBlog || !automatic);
      protection.append(toggle);
    }
    protection.append(action(t('refreshRecords'), () => void refresh()));
    multi.hidden = legacy || (!cursor && !incomplete && !readingBlog && !readingShares && rows.size < 2);
    multi.disabled = !rows.size || legacy;
  }
  async function changeProtection(previous: NonNullable<typeof state>) {
    busy = true;
    protection.replaceChildren(t('reviewRisk'));
    actions.indicator(t('reviewAutoChecking'), 'checking');
    try {
      await site.protection(device, target.id, { paused: !previous.paused, version: previous.version });
      const verified = await site.protection(device, target.id);
      if (verified.paused === previous.paused) throw new SiteError('PROTECTION_STALE');
      state = verified;
      homeStatus.textContent = '';
    } catch (reason) {
      state = undefined;
      homeStatus.textContent = t('reviewRisk') + ' ' + actions.error(reason);
    } finally { busy = false; risk(); }
  }

  function review(selected: string[] = [], resume?: NonNullable<typeof state> | string, direct = false) {
    if (!available() || updating || busy) return;
    const valid = selected.filter(id => rows.has(id));
    if (valid.length !== selected.length) { homeStatus.textContent = t('sharePolicyChanged'); return; }
    reviewing = true;
    const scroll = view.scrollTop;
    const content = [...view.childNodes];
    const lifecycle = new AbortController();
    const cancel = () => lifecycle.abort();
    actions.signal.addEventListener('abort', cancel, { once: true });
    view.scrollTop = 0;
    showReview(view, { target, t, device, site, transport: actions.transport, error: actions.error, active: actions.alive,
      signal: lifecycle.signal, destinations: [...rows.values()], selected: valid, direct: direct && !!state && !state.paused, copy: actions.copy,
      paused: !!state?.paused, incomplete: incomplete || !!cursor || !automatic || readingShares || readingBlog || !state,
      ...(resume ? { resume: async () => {
        if (!reviewing || lifecycle.signal.aborted) return;
        cancel();
        actions.signal.removeEventListener('abort', cancel);
        reviewing = false;
        view.replaceChildren(...content);
        if (typeof resume === 'string') {
          busy = true;
          try {
            await site.resumeAutoUpdate(device, target.id, resume);
            homeStatus.textContent = t('historyPostResumed');
          } catch (reason) { homeStatus.textContent = actions.error(reason); }
          finally { busy = false; await refresh(); }
        } else await changeProtection(resume);
      } } : {}),
      close: (next) => {
        cancel();
        actions.signal.removeEventListener('abort', cancel);
        reviewing = false;
        view.replaceChildren(...content);
        retry = next ?? [];
        void refresh().then(() => { if (available()) view.scrollTop = scroll; });
      } });
  }

  function renderShare(share: Summary, old?: WorkflowShare) {
    const { publicationId, rootDocumentId, memberCount, position, memberUpdatedAt } = share;
    const name = shareDisplayName(share);
    const access = t(share.visibility === 'public' ? 'shareVisibilityPublic' : share.visibility === 'link' ? 'shareVisibilityLink' : 'shareVisibilityPassword');
    // 资料集首篇也带 doc，明确指定篇目时不应被当成从首页续读。
    const url = memberCount > 1 ? share.shareUrl + '?doc=' + encodeURIComponent(target.id) : share.shareUrl;
    const row = element('li', 'syp-home-link');
    row.dataset.publicationId = publicationId;
    const heading = element('div', 'syp-home-heading');
    const label = element('span', 'syp-record-meta', access);
    labels.set(publicationId, label);
    const title = share.burnAfterRead ? element('strong', '', name) : link(name, url);
    title.className = 'syp-record-title';
    heading.append(title, label);
    const meta = element('p', 'syp-record-meta', [
      share.burnAfterRead && t('reviewBurnNotice'),
      memberCount > 1 && t('reviewOrdinal', { pos: position + 1, count: memberCount }),
      memberUpdatedAt ? t('reviewAt', { time: new Date(memberUpdatedAt).toLocaleString() }) : t('reviewUnknownTime'),
    ].filter(Boolean).join(' · '));
    const feedback = element('p', 'syp-home-feedback');
    feedback.setAttribute('role', 'status');
    const buttons = element('div', 'syp-record-actions');
    const details = element('details', 'syp-home-more');
    details.append(element('summary', '', t('reviewMore')));
    const tell = (text: string) => { if (available()) feedback.textContent = text; };
    if (!old && share.notebookId === target.notebookId) rows.set(publicationId, { kind: 'share', publicationId,
      revisionId: share.revisionId, visibility: share.visibility, url, name, access, historyPaused: !!share.historyPaused, burn: share.burnAfterRead, count: memberCount, position });
    async function detail() {
      const current = old ?? (await site.listRelatedShares(device, target.id, publicationId)).find(item => item.publicationId === publicationId);
      if (!current || current.revisionId !== share.revisionId || current.shareUrl !== share.shareUrl) throw new SiteError('BASE_CONFLICT');
      return current;
    }
    async function publish(whole: boolean) {
      if (updating || !available()) return;
      if (!whole && !old) { review([publicationId], undefined, true); return; }
      updating = true;
      try {
        const current = await detail();
        if (available() && await actions.update(current, whole, tell) && available()) {
          homeStatus.textContent = t('homeUpdated', { title: name });
          await refresh();
        }
      } catch (reason) { tell(actions.error(reason)); }
      finally { updating = false; }
    }
    const copy = action(t(memberCount > 1 ? 'copyArticleLink' : 'copyLink'), () => actions.copy(url));
    const update = action(t('reviewOne'), () => void publish(false));
    update.dataset.updateOne = '';
    const directLink = rootDocumentId === target.id;
    buttons.append(update, copy, details);
    if (!old && rows.has(publicationId)) buttons.insertBefore(action(t('reviewCompare'), () => review([publicationId])), details);
    details.ontoggle = async () => {
      if (!details.open || details.childElementCount > 1) return;
      const tools = element('div', 'syp-record-actions');
      if (memberCount > 1) tools.append(action(t('copyCollectionLink'), () => actions.copy(share.shareUrl)));
      if (!old) tools.append(link(t('historyVersions'), site.origin + '/admin/history?publication=' + publicationId));
      details.append(tools);
      try {
        const current = await detail();
        if (!available() || !row.isConnected) return;
        const manage = action(t('shareAddMembers'), () => actions.manage(current));
        manage.dataset.manage = '';
        tools.append(manage, action(t('homeLinkSettings'), () => actions.settings(current)));
        if (current.hasDirectory) tools.append(action(t('homeUpdateWhole') + ' · ' + memberCount, () => void publish(true)));
        const issue = await actions.issue(current);
        if (issue) tell(issue);
      } catch (reason) { tools.remove(); tell(actions.error(reason)); }
    };
    if (share.latestFailure) tell(t('homeLinkFailure', { reason: share.latestFailure.message || actions.error(new SiteError(share.latestFailure.code)) }));
    const info = element('div', 'syp-home-info');
    info.append(heading, meta, feedback);
    row.append(info, buttons);
    (directLink ? direct : containing).append(row);
  }

  async function readShares(after?: string, initial?: Promise<DestinationPage>) {
    const request = ++generation;
    readingShares = true;
    const current = () => available() && generation === request;
    reload.hidden = more.hidden = true;
    if (!after) {
      directStatus.textContent = t('readingShareLinks');
      containingStatus.textContent = direct.textContent = containing.textContent = '';
      for (const [id, item] of rows) if (item.kind === 'share') rows.delete(id);
      labels.clear();
      legacy = false;
    }
    try {
      const page = await (initial ?? site.destinations(device, target.id, after));
      if (!current()) return;
      for (const item of page.shares) renderShare(item);
      cursor = page.next ?? undefined;
      more.hidden = !cursor;
    } catch (reason) {
      if (!current()) return;
      if (!after && reason instanceof SiteError && reason.status === 404) {
        legacy = true;
        homeStatus.textContent = t('reviewUpgrade');
        try {
          const items = await site.listRelatedShares(device, target.id);
          if (!current()) return;
          for (const item of items) renderShare({ ...item, memberCount: item.members.length,
            position: item.members.findIndex(m => m.documentId === target.id), burnAfterRead: !!item.burnAfterRead,
            memberUpdatedAt: item.hasDirectory ? null : item.updatedAt }, item);
        } catch (error) { if (current()) { reload.hidden = false; directStatus.textContent = actions.error(error); } return; }
      } else {
        incomplete = true;
        directStatus.textContent = t('shareLookupFailed', { error: actions.error(reason) });
        reload.hidden = false;
        return;
      }
    } finally {
      if (current()) { readingShares = false; risk(); }
    }
    directStatus.textContent = direct.childElementCount || cursor ? '' : t('homeNoDirect');
    containingStatus.textContent = containing.childElementCount || cursor ? '' : t('homeNoContaining');
  }

  async function readBlog(initial?: Promise<BlogState>) {
    const request = ++blogGeneration;
    readingBlog = true;
    blogPaused = false;
    blogStatus.textContent = t('homeBlogLoading');
    blogLinks.replaceChildren(button(t('blogDocumentSettings'), actions.blogSettings, false, 'iconSettings'));
    blogAction.onclick = originalBlog;
    setLabel(blogAction, t('publishBlogCurrent'));
    for (const [id, item] of rows) if (item.kind === 'post') rows.delete(id);
    try {
      const post = await (initial ?? site.getPostState(device, target.id));
      if (!available() || request !== blogGeneration) return;
      blogStatus.textContent = t(!post ? 'homeBlogUnpublished' : post.readable ? 'homeBlogOnline' :
        post.status === 'withdrawn' ? 'recordStatusWithdrawn' : 'homeBlogUnknown');
      blogPaused = !!(post?.blogPaused || post?.autoUpdatePaused);
      if (post?.blogPaused) blogStatus.append(' ', t('historyBlogPaused'));
      if (post?.autoUpdatePaused) blogStatus.append(post.blogPaused ? ' · ' : ' ', t('historyPostPaused'));
      if (post?.revisionId && post.publicationId) {
        blogLinks.append(link(t('historyVersions'), site.origin + '/admin/history?publication=' + post.publicationId));
        blogLinks.append(link(t('historyBlog'), site.origin + '/admin/history?batches'));
      }
      if (post?.readable && postAliasSchema.safeParse(post.alias).success) {
        const url = site.origin + '/blog/' + encodeURIComponent(post.alias);
        if (post.updatedAt) blogStatus.append(blogPaused ? ' · ' : ' ', t('reviewAt', { time: new Date(post.updatedAt).toLocaleString() }));
        blogLinks.prepend(link(t('homeReadBlog'), url));
        setLabel(blogAction, t('reviewOne'));
        const id = post.publicationId;
        if (post.revisionId && id) {
          rows.set(id, { kind: 'post', publicationId: id, revisionId: post.revisionId, url, name: t('reviewPublic'),
            access: post.alias, historyPaused: blogPaused, count: 1, position: 0 });
          const revision = post.revisionId;
          if (post.autoUpdatePaused) blogLinks.append(action(t('historyResumePost'), () => review([id], revision)));
          blogAction.onclick = () => review([id]);
        } else blogAction.onclick = actions.updateBlog;
      }
    } catch (reason) {
      if (!available() || request !== blogGeneration) return;
      incomplete = true;
      blogStatus.textContent = actions.error(reason);
      blogLinks.append(action(t('refreshRecords'), () => void refresh()));
    }
    readingBlog = false;
    risk();
  }

  async function refresh() {
    const request = ++protectionGeneration;
    multi.disabled = true;
    incomplete = false;
    automatic = state = cursor = undefined;
    protection.textContent = t('reviewAutoChecking');
    actions.indicator(t('reviewAutoChecking'), 'checking');
    readingShares = readingBlog = true;
    directStatus.textContent = t('readingShareLinks');
    blogStatus.textContent = t('homeBlogLoading');
    const inspection = actions.inspect(request > 1);
    const current = () => available() && request === protectionGeneration;
    await Promise.all([
      readShares(undefined, inspection.destinations),
      readBlog(inspection.blogState()),
      inspection.protection.then((value) => {
        if (!current()) return;
        state = value;
        risk();
      }, () => {
        if (!current()) return;
        homeStatus.textContent = t('reviewRisk');
        risk();
      }),
      inspection.automatic.then((value) => {
        if (!current()) return;
        automatic = value;
        risk();
      }, (reason) => {
        if (!current()) return;
        const failed = { status: 'rejected' as const, reason };
        automatic = { shares: new Set(), blog: false, unknown: ['reviewUnknownSite'], protection: failed, destinations: failed };
        risk();
      }),
    ]);
    if (!current()) return;
    risk();
    if (retry.length) {
      while (cursor && retry.some(id => !rows.has(id)) && !incomplete && available()) await readShares(cursor);
      const selected = retry;
      retry = [];
      review(selected);
    }
  }
  reload.onclick = () => void refresh();
  multi.onclick = () => review();
  void refresh();
}
