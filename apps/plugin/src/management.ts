import type { ManagementScope } from '@siyuan-publish/shared';
import type { DocumentTarget, Translate } from './document-home.js';
import { element, action, toggle } from './review-panel.js';
import type { DeviceSession } from './session.js';
import { SiteError, type Device, type PublishSite } from './site.js';

type Comment = Awaited<ReturnType<PublishSite['comments']>>['comments'][number];
type Page = Awaited<ReturnType<PublishSite['commentPages']>>['publications'][number];
export type Inbox = {
  status: Comment['status'] | 'settings'; offset: number; selected?: string; query?: string;
  publicationId?: string; documentId?: string; scroll?: number;
};
export type Access = {
  site: PublishSite; device: Device; session: DeviceSession; t: Translate;
  error: (reason: unknown) => string; active: () => boolean; confirm: (question: string) => Promise<boolean>;
  devices: () => void; open: (documentId: string) => void;
  review: (target: DocumentTarget, publicationId: string, back: Inbox) => void;
};
export type Panel = Access & {
  root: HTMLElement; token: string; run: (fn: () => Promise<void>, button?: HTMLButtonElement) => void;
  notice: (message: string) => void;
};

export function showSiteSummary(root: HTMLElement, status: Awaited<ReturnType<PublishSite['getSiteStatus']>>, t: Translate) {
  if (!status) { root.textContent = t('statusLegacy'); return; }
  const row = (key: Parameters<Translate>[0], value: string, warn = false) => {
    const line = element('div', 'syp-status-line');
    line.append(element('span', '', t(key)), element('span', warn ? 'syp-status-warning' : '', value));
    root.append(line);
  };
  const { autoDevice, freeBytes, minFreeBytes, readingStyles, backups } = status;
  row('statusShareOrigin', status.shareOrigin ?? t('statusAutoUnknown'));
  row('statusAutoDevice', !autoDevice ? t('statusNoAutoDevice') :
    autoDevice.current ? t('statusThisDevice', { name: autoDevice.name }) : autoDevice.name);
  const size = (bytes: number) => bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + ' GiB' : Math.floor(bytes / 2 ** 20) + ' MiB';
  const low = freeBytes !== null && freeBytes < minFreeBytes;
  row('statusSpace', freeBytes === null ? t('statusAutoUnknown') :
    low ? t('statusLowSpace', { free: size(freeBytes), reserve: size(minFreeBytes) }) : size(freeBytes), low);
  row('statusStyles', t(readingStyles ? 'statusStylesReady' : 'statusStylesMissing'), !readingStyles);
  if (!backups.length) row('statusBackups', t('statusBackupOff'));
  for (const { target, state, lastSuccessAt } of backups) {
    const label = t(({ none: 'statusBackupNone', running: 'statusBackupRunning',
      complete: 'statusBackupComplete', failed: 'statusBackupFailed' } as const)[state]);
    const time = lastSuccessAt === null ? '' : ' · ' + t('statusBackupSuccess', { time: new Date(lastSuccessAt).toLocaleString() });
    row(target === 'local' ? 'statusBackupLocal' : 'statusBackupS3', label + time, state === 'failed');
  }
  row('statusChecked', new Date(status.checkedAt).toLocaleString());
}
export function manage(root: HTMLElement, scope: ManagementScope, access: Access, render: (panel: Panel) => void) {
  const { site, device, session, t, active, devices } = access;
  const view = element('div', 'syp-center-view');
  const message = element('p', 'syp-center-notice');
  message.setAttribute('role', 'status');
  const notice = (text: string) => { message.textContent = text; };
  const refresh = action(t('refreshRecords'), check);
  root.replaceChildren(message, view);
  async function run(fn: () => Promise<void>, button?: HTMLButtonElement) {
    if (!active() || button?.disabled) return;
    if (button) button.disabled = true;
    notice('');
    try { await fn(); }
    catch (reason) {
      if (!active()) return;
      if (reason instanceof SiteError && reason.status === 401) {
        // 撤权后立即丢弃当前列表和回复框，不让旧数据留在面板内。
        view.replaceChildren(refresh);
        notice(t('centerDenied'));
      } else {
        notice(reason instanceof SiteError && reason.status === 409 ? t('centerStale') : access.error(reason));
        if (!view.childElementCount) view.append(refresh);
      }
    } finally { if (button) button.disabled = false; }
  }
  function check() {
    void run(async () => {
      notice(t('centerBusy'));
      const permissions = await site.permissions(device).catch(reason => {
        if (reason instanceof SiteError && reason.status === 404) throw new Error(t('centerOld'));
        throw reason;
      });
      if (!active()) return;
      notice('');
      const entry = permissions.find(item => item.scope === scope);
      const token = entry && session.permission(device, scope, entry.id);
      if (entry?.approved && token) {
        view.replaceChildren();
        render({ ...access, root: view, token, run, notice });
        return;
      }
      const line = element('div', 'syp-record-actions');
      const purpose = t(({ comments: 'centerDoComments', stats: 'centerDoStats', topics: 'centerDoTopics' } as const)[scope]);
      view.replaceChildren(element('p', '', t('centerAuthorize', { action: purpose })));
      if (entry) {
        view.append(element('strong', '', token ? t('centerPending', { code: entry.id.slice(0, 8).toUpperCase() }) : t('centerMissing')));
        line.append(action(t('centerGo'), devices, true));
      } else {
        const apply = action(t('centerGrant'), () => run(async () => {
          const { id, token } = await site.applyFor(device, scope);
          // 申请只返回一次密钥，关窗不应丢失，设备变更则由会话拒绝保存。
          session.rememberPermission(device, scope, id, token);
          if (active()) check();
        }, apply), true);
        line.append(apply);
      }
      line.append(refresh);
      view.append(line);
    }, refresh);
  }
  check();
}

export function pager(t: Translate, offset: number, size: number, more: boolean, go: (offset: number) => void) {
  const pages = element('div', 'syp-record-actions');
  if (offset) pages.append(action(t('centerPrev'), () => go(Math.max(0, offset - size))));
  if (more) pages.append(action(t('centerNext'), () => go(offset + size)));
  return pages;
}

export function showInbox(panel: Panel, state: Inbox) {
  const { t, root, site, token, run, active, notice } = panel;
  const bar = element('div', 'syp-center-tools');
  const content = element('div', 'syp-center-content');
  const sections = { pending: 'centerWait', approved: 'centerVisible', hidden: 'centerHidden', settings: 'centerPages' } as const;
  root.append(bar, content);
  let request = 0;
  const kind = (p: Page) => p.kind === 'post' ? t('reviewPublic') : [t('recordKindShare'),
    t(({ link: 'centerLink', password: 'centerProtected', public: 'centerPublic' } as const)[p.visibility]), p.remark || p.publicationId.slice(-6)].join(' · ');
  function load(offset = 0, done = '') {
    const current = ++request;
    const { publicationId, documentId, status, query } = state;
    state.offset = offset;
    bar.replaceChildren();
    for (const key of Object.keys(sections) as Inbox['status'][]) {
      bar.append(toggle(t(sections[key]), key === status, () => {
        state.status = key;
        delete state.selected;
        state.scroll = 0;
        load();
      }));
    }
    bar.append(action(t('refreshRecords'), () => load(offset)));
    if (publicationId && status !== 'settings') bar.append(action(t('centerAll'), () => {
      delete state.publicationId; delete state.documentId;
      load();
    }));
    content.textContent = t('centerBusy');
    run(async () => {
      if (done) notice(done);
      const filter = { status, ...(state.selected && { focus: state.selected }), ...(publicationId && { publicationId }), ...(documentId && { documentId }) };
      const result = status === 'settings' ? await site.commentPages(token, query ?? '', offset)
        : await site.comments(token, filter, offset).catch(reason => {
          if (current === request && reason instanceof SiteError && reason.status === 409) {
            delete state.selected;
            content.replaceChildren();
          }
          throw reason;
        });
      if (!active() || current !== request) return;
      if ('comments' in result) state.offset = offset = result.offset;
      content.replaceChildren();
      if ('publications' in result) {
        const form = element('form', 'syp-center-search');
        const search = element('input', 'b3-text-field');
        search.type = 'search'; search.maxLength = 150; search.value = query ?? '';
        search.placeholder = t('centerFindPage'); search.setAttribute('aria-label', search.placeholder);
        const submit = element('button', 'b3-button b3-button--outline', t('centerSearch'));
        form.onsubmit = e => { e.preventDefault(); state.query = search.value.trim(); load(); };
        form.append(search, submit);
        content.append(form);
        const list = element('div', 'syp-center-list');
        for (const row of result.publications) {
          const item = element('div', 'syp-record');
          const controls = element('div', 'syp-record-actions');
          const change = action(t(row.enabled ? 'centerClose' : 'centerOpen'), () => run(async () => {
            if (!await panel.confirm(t(row.enabled ? 'centerDisableNote' : 'centerEnableNote', { name: row.remark || row.title })) || !active()) return;
            state.scroll = list.scrollTop;
            await site.setComments(token, row.publicationId, !row.enabled);
            if (active() && current === request) load(offset, t(row.enabled ? 'centerOff' : 'centerOn'));
          }, change));
          change.disabled = !row.readable && !row.enabled;
          controls.append(change, action(t('centerFilter'), () => {
            state.status = 'pending'; state.publicationId = row.publicationId;
            delete state.selected;
            delete state.documentId; state.scroll = 0; load();
          }));
          item.append(element('strong', '', row.title), element('span', 'syp-record-meta', kind(row) + ' · ' +
            t(!row.readable ? 'centerUnavailable' : row.enabled ? 'centerOn' : 'centerOff')), controls);
          list.append(item);
        }
        if (!result.publications.length) list.textContent = t('centerNoResults');
        content.append(list);
        list.scrollTop = state.scroll ?? 0;
      } else if (result.comments.length) {
        const columns = element('div', 'syp-center-columns');
        const list = element('div', 'syp-center-list');
        const detail = element('div', 'syp-center-detail');
        columns.append(list, detail);
        content.append(columns);
        const selected = result.comments.find(c => c.id === state.selected) ?? result.comments[0]!;
        const show = (row: Comment) => {
          state.selected = row.id;
          state.scroll = list.scrollTop;
          list.querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', String(item.dataset.entry === row.id)));
          detail.replaceChildren();
          renderComment(panel, row, detail, kind(row), state, (next, message) => {
            if (active() && current === request) { state.scroll = list.scrollTop; load(next, message); }
          });
        };
        for (const row of result.comments) {
          const entry = toggle('', row === selected, () => show(row));
          entry.dataset.entry = row.id;
          entry.className = 'syp-center-entry';
          entry.append(element('strong', '', row.nickname + ' · ' + row.title), element('span', 'syp-record-meta', kind(row)),
            element('span', '', row.body));
          list.append(entry);
        }
        list.scrollTop = state.scroll ?? 0;
        show(selected);
      } else content.textContent = t('centerNoComments');
      content.append(pager(t, offset, 20, result.hasMore, next => { delete state.selected; state.scroll = 0; load(next); }));
    });
  }
  load(state.offset);
}

function renderComment(panel: Panel, row: Comment, detail: HTMLElement, name: string, state: Inbox,
  reload: (next: number, message?: string) => void) {
  const { t, site, token, run, active } = panel;
  const controls = element('div', 'syp-record-actions');
  const sources = element('div', 'syp-record-actions');
  const version = row.seq ? t('centerVersion', { seq: row.seq }) : t('centerUnknownVersion');
  const online = row.readable && row.currentSeq ? t('centerLatest', { seq: row.currentSeq }) : t('centerUnavailable');
  detail.append(element('strong', 'syp-document', row.documentId ? row.title : t('centerLegacy')),
    element('p', 'syp-record-meta', [name, row.destination !== row.title ? row.destination : '', version, online].filter(Boolean).join(' · ')),
    element('b', '', [t(row.isAuthor ? 'centerAuthor' : 'centerGuest'), row.nickname, new Date(row.createdAt).toLocaleString()].join(' · ')));
  if (row.parentBody) detail.append(element('p', 'syp-record-meta syp-comment-text', row.parentBody));
  detail.append(element('p', 'syp-comment-text', row.body));
  if (row.needsConfirmation) detail.append(element('p', 'syp-home-feedback', t('centerRestoreNotice')));
  if (!row.enabled) detail.append(element('p', 'syp-home-feedback', t('centerOff')));
  detail.append(controls, sources);
  for (const status of ['approved', 'hidden', 'deleted'] as const) {
    if (row.status === status) continue;
    const keys = { approved: 'centerApprove', hidden: 'centerHide', deleted: 'centerDelete' } as const;
    const button = action(t(keys[status]), () => run(async () => {
      if (status === 'deleted' && !await panel.confirm(t('centerDeleteCheck', { name: row.nickname }))) return;
      if (!active() || state.selected !== row.id) return;
      await site.moderate(token, row.id, status);
      if (!active() || state.selected !== row.id) return;
      if (status === 'approved') { state.status = 'approved'; state.offset = 0; }
      else delete state.selected;
      reload(state.offset);
    }, button), status === 'approved');
    controls.append(button);
  }
  if (row.needsConfirmation && row.readable && row.currentSeq) {
    const restore = action(t('centerRestore'), () => run(async () => {
      if (!await panel.confirm(t('centerRestoreCheck', { name: row.title })) || !active()) return;
      await site.restoreThread(token, row.id, row.currentSeq!);
      reload(state.offset);
    }, restore));
    controls.append(restore);
  }
  const id = row.documentId;
  if (id) {
    sources.append(action(t('centerOpenSource'), () => panel.open(id)));
    if (row.readable) sources.append(action(t('centerUpdate'), () => panel.review({ id, notebookId: row.notebookId,
      title: row.title }, row.publicationId, { ...state })));
    if (state.documentId !== id || state.publicationId !== row.publicationId) sources.append(action(t('centerMember'), () => {
      state.publicationId = row.publicationId; state.documentId = id; reload(0);
    }));
  }
  if (!row.canReply || row.isAuthor) return;
  const input = element('textarea', 'b3-text-field');
  input.placeholder = t('centerReplyHint'); input.setAttribute('aria-label', input.placeholder);
  input.rows = 3; input.maxLength = 2000;
  const send = action(t('centerReply'), () => run(async () => {
    input.disabled = true;
    try { await site.reply(token, row.id, input.value.trim()); }
    catch (reason) {
      input.disabled = false;
      if (reason instanceof SiteError && ['UNREACHABLE', 'INVALID_RESPONSE'].includes(reason.code)) throw new Error(t('centerReplyCheck'));
      throw reason;
    }
    reload(state.offset, t('centerReplied'));
  }, send), true);
  send.disabled = true;
  input.oninput = () => { send.disabled = !input.value.trim(); };
  detail.append(input, send);
}

export function showStatistics({ t, root, site, token, active, run }: Panel) {
  const bar = element('div', 'syp-center-tools');
  const content = element('div', 'syp-center-content');
  root.append(bar, element('p', 'syp-record-meta', t('centerStatsNote')), content);
  let request = 0;
  function render(days: number, offset = 0, id?: string) {
    const current = ++request;
    bar.replaceChildren(...[7, 30, 90].map(n => toggle(t('centerRange', { days: n }), days === n, () => render(n, 0, id))));
    bar.append(action(t('refreshRecords'), () => render(days, offset, id)));
    if (id) bar.append(action(t('centerAll'), () => render(days)));
    content.textContent = t('centerBusy');
    run(async () => {
      const data = await site.statistics(token, days, offset, id);
      if (!active() || current !== request) return;
      content.replaceChildren(element('strong', 'syp-document', t('centerVisits', { count: data.total })));
      if (!data.total) { content.append(element('p', '', t('centerNoVisits'))); return; }
      const list = element('div', 'syp-center-list');
      const max = Math.max(1, ...data.destinations.map(d => d.count));
      for (const row of data.destinations) {
        const name = row.title ? [t(row.kind === 'share' ? 'recordKindShare' : 'recordKindPost'), row.title,
          row.publicationId?.slice(-6)].join(' · ') : t('centerLost');
        const entry = element('button', 'syp-visit');
        entry.type = 'button';
        entry.disabled = !row.publicationId || !!id;
        entry.onclick = () => render(days, 0, row.publicationId!);
        const meter = element('meter');
        meter.max = max; meter.value = row.count; meter.setAttribute('aria-label', name);
        entry.append(element('span', '', name), meter, element('b', '', String(row.count)));
        list.append(entry);
      }
      content.append(list, pager(t, offset, data.destinations.length, data.hasMore, next => render(days, next, id)));
      function group(label: string, rows: [string, number][]) {
        if (!rows.length) return;
        const details = element('details');
        details.append(element('summary', '', label));
        for (const [name, count] of rows) {
          const line = element('div', 'syp-status-line');
          line.append(element('b', '', name), element('span', '', String(count)));
          details.append(line);
        }
        content.append(details);
      }
      group(t('centerDaily'), data.series.reverse().map(d => [d.day, d.count]));
      group(t('centerDevices'), data.devices.map(d => [t(({ desktop: 'centerDesktop', tablet: 'centerTablet',
        mobile: 'centerMobile', unknown: 'centerUnknown' } as const)[d.deviceClass]), d.count]));
      group(t('centerSources'), data.referrers.map(d => [d.host, d.count]));
    });
  }
  render(30);
}
