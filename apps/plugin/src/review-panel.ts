import type { PublishManifest } from '@siyuan-publish/shared';
import type { SourceDocument } from './siyuan-document.js';
import type { DocumentTarget, Translate } from './document-home.js';
import { appendDynamicPreview } from './dynamic-preview.js';
import { lookupUpdate, recoverUpdate, prepareReviews, submitReviews, updateHistory, type Destination, type UpdateTask } from './multi-update.js';
import type { PublishTransport } from './publish-transport.js';
import { SiteError, type Device, type PublishSite } from './site.js';

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, name = '', text = '') {
  const node = document.createElement(tag);
  node.className = name;
  node.textContent = text;
  return node;
}

export function action(text: string, click: () => void, primary = false) {
  const node = element('button', primary ? 'b3-button' : 'b3-button b3-button--outline', text);
  node.type = 'button';
  node.onclick = click;
  return node;
}

export function toggle(text: string, on: boolean, click: () => void) {
  const button = action(text, click);
  button.setAttribute('aria-pressed', String(on));
  return button;
}

export function taskText(task: UpdateTask, t: Translate, error: (reason: unknown) => string) {
  if (task.state === 'failed') return t('reviewFailed', { error: error(new SiteError(task.error ?? 'EXPORT_FAILED')) });
  return t(({ done: 'reviewSaved', unchanged: 'reviewSame', sending: 'reviewSending', pending: 'reviewPending' } as const)[task.state]);
}

// 使用目标窗口的真实布局宽度，缩放已排好的页面。切换宽度不会重复请求正文或附件。
export function fitPreview(frame: HTMLIFrameElement, narrow: boolean) {
  const container = frame.parentElement;
  if (!container?.clientWidth || !container.clientHeight) return;
  const width = narrow ? 390 : 1100;
  const zoom = Math.min(1, container.clientWidth / width);
  frame.style.width = width + 'px';
  frame.style.zoom = String(zoom);
  frame.style.height = Math.floor(container.clientHeight / zoom) + 'px';
}
// Chromium 会拦截跨来源的本机 Blob。只给带附件的框保留来源，脚本、跳转和外部请求仍禁用。
function frame(title: string, html: string, files: Map<string, string>, missing: string, blog: boolean, css: string | undefined,
  readImage?: (hash: string) => Promise<string | undefined>) {
  const output = element('iframe', 'syp-review-frame syp-topic-preview');
  output.title = title;
  output.referrerPolicy = 'no-referrer';
  const template = element('template');
  template.innerHTML = html;
  template.content.querySelectorAll('meta,base,link,iframe,script,object,embed,form').forEach(node => {
    if (node.tagName === 'IFRAME' && node.classList.contains('syp-html-block')) return;
    node.remove();
  });
  template.content.querySelectorAll('[href]').forEach(node => node.removeAttribute('href'));
  const embeds = template.content.querySelectorAll<HTMLIFrameElement>('iframe.syp-html-block');
  for (const embed of embeds) {
    const hash = /^\/assets\/([a-f0-9]{64})\//.exec(embed.getAttribute('src') ?? '')?.[1];
    const url = hash ? files.get(hash) : undefined;
    embed.setAttribute('sandbox', 'allow-scripts');
    embed.setAttribute('referrerpolicy', 'no-referrer');
    if (url) embed.src = url;
    else embed.remove();
  }
  const images = template.content.querySelectorAll('img');
  output.setAttribute('sandbox', images.length || embeds.length ? 'allow-same-origin' : '');
  for (const image of images) {
    const hash = /^\/assets\/([a-f0-9]{64})\//.exec(image.getAttribute('src') ?? '')?.[1];
    image.removeAttribute('srcset');
    image.removeAttribute('src');
    if (hash && files.has(hash)) image.src = files.get(hash)!;
    else if (hash && readImage) image.dataset.reviewImage = hash;
    else image.replaceWith(image.alt || missing);
  }
  if (readImage) output.onload = async () => {
    // 先显示文字，逐张补齐原图。取消后不再请求，不用同名的新文件代替。
    const pending = output.contentDocument?.querySelectorAll<HTMLImageElement>('img[data-review-image]');
    if (!pending) return;
    for (const image of pending) {
      if (!output.isConnected) return;
      const hash = image.dataset.reviewImage!;
      const url = files.get(hash) ?? await readImage(hash);
      if (url) image.src = url;
      else image.replaceWith(missing);
    }
  };
  const page = blog ? 'blog-page blog-article-page' : 'reader-page reader-share-page';
  // 样式只能留在当前 style 内；离线预览用浏览器自身的 MathML，不重复显示 KaTeX 的两份公式。
  const style = css?.replaceAll('<', '\\3c ') ?? 'body{font:15px/1.8 system-ui;margin:16px}';
  output.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src blob:; style-src 'unsafe-inline'; frame-src blob:; base-uri 'none'; form-action 'none'">
    <style>${style}
    body{overflow-wrap:anywhere}img{max-width:100%}a{pointer-events:none}pre{overflow:auto}
    iframe.syp-html-block{display:block;width:100%;max-width:100%;height:480px;min-height:320px;border:0}
    .katex-html,.share-directory:empty{display:none}*{animation:none!important}
    @media(max-width:760px){.share-side{display:none}}</style></head>
    <body inert class="${css ? page : ''}">${template.innerHTML}</body></html>`;
  return output;
}

function localImages(doc: PublishManifest['documents'][number], source: SourceDocument, urls: string[]) {
  const files = new Map<string, string>();
  for (const [index, file] of doc.assets.entries()) {
    const blob = source.assets[index]?.blob;
    if (!blob) continue;
    const html = /^text\/html$/i.test(blob.type);
    if (!html && !/^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(blob.type)) continue;
    const url = URL.createObjectURL(html ? new Blob([blob], { type: 'text/html' }) : blob);
    urls.push(url);
    files.set(file.hash, url);
  }
  return files;
}

/** 一次只预览本次导出的一篇。切篇或关窗后，迟到的正文和本机图片都不能复用。 */
export function showSharePreview(view: HTMLElement, manifest: PublishManifest, sources: SourceDocument[],
  site: PublishSite, device: Device, t: Translate, error: (reason: unknown) => string, close: () => void) {
  const chooser = element('select', 'b3-select');
  chooser.setAttribute('aria-label', t('shareDirectory'));
  const docs = manifest.documents;
  docs.forEach((doc, index) => {
    const option = element('option', '', (index + 1) + ' · ' + doc.title);
    option.value = String(index);
    chooser.append(option);
  });
  chooser.value = String(Math.max(0, docs.findIndex(doc => doc.documentId === manifest.target.documentId)));
  const toolbar = element('div', 'syp-center-tools syp-review-tools');
  let narrow = view.clientWidth < 600;
  const phone = toggle(t('topicPhone'), narrow, () => resize(true));
  const wide = toggle(t('topicWide'), !narrow, () => resize(false));
  const status = element('p', 'syp-record-meta');
  status.setAttribute('role', 'status');
  const viewport = element('div', 'syp-topic-viewport');
  const retry = action(t('sharePickerRetry'), () => void load());
  toolbar.append(chooser, phone, wide);
  const footer = element('div', 'syp-actions');
  footer.append(retry, action(t('close'), close));
  view.replaceChildren(toolbar, status, viewport, footer);
  const fit = () => {
    const preview = viewport.querySelector('iframe');
    if (preview) fitPreview(preview, narrow);
  };
  function resize(small: boolean) {
    narrow = small;
    phone.setAttribute('aria-pressed', String(small));
    wide.setAttribute('aria-pressed', String(!small));
    fit();
  }
  const observer = new ResizeObserver(fit);
  observer.observe(viewport);
  let request: AbortController | undefined;
  const urls: string[] = [];
  const clear = () => {
    request?.abort();
    viewport.replaceChildren();
    urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  };
  async function load() {
    clear();
    request = new AbortController();
    const { signal } = request;
    const index = Number(chooser.value);
    const source = sources[index];
    const doc = docs[index];
    status.textContent = t('sharePreviewLoading');
    retry.hidden = true;
    try {
      if (!doc || !source || source.documentId !== doc.documentId) throw new SiteError('INVALID_MANIFEST');
      const result = await site.sharePreview(device, manifest, index, source.html, signal);
      if (signal.aborted) return;
      const files = localImages(doc, source, urls);
      viewport.append(frame(doc.title, result.html, files, t('reviewImageMissing'), false, result.layoutCss));
      status.textContent = t('reviewStatic');
      fit();
    } catch (reason) {
      if (signal.aborted) return;
      status.textContent = reason instanceof SiteError && reason.status === 404 ? t('reviewUpgrade') : error(reason);
      retry.hidden = false;
    }
  }
  chooser.onchange = () => void load();
  void load();
  return () => { observer.disconnect(); clear(); };
}
export function showReview(view: HTMLElement, options: {
  target: DocumentTarget; site: PublishSite; device: Device; transport: PublishTransport;
  t: Translate; error: (reason: unknown) => string; active: () => boolean; close: (retry?: string[]) => void;
  destinations: Destination[]; selected: string[]; direct: boolean; copy: (url: string) => void; signal: AbortSignal;
  paused: boolean; incomplete: boolean; resume?: () => Promise<void>;
}) {
  const { target, site, device, transport, t, error, active, close, destinations } = options;
  const chosen = new Set(options.selected);
  const history = updateHistory(localStorage, site.origin, device);
  const heading = element('div', 'syp-home-heading');
  heading.append(element('strong', 'syp-document', target.title), action(t('reviewClosed'), () => close()));
  const note = element('p', 'syp-record-meta', options.resume ? t('reviewResumeNote') +
    (options.incomplete ? ' ' + t('reviewUnavailable') : '') : t(options.paused ? 'reviewPauseHint' : 'reviewNote'));
  const list = element('div', 'syp-review-list');
  const message = element('p', 'syp-home-feedback');
  message.setAttribute('role', 'status');
  const footer = element('div', 'syp-actions syp-review-footer');
  view.replaceChildren(heading, note, list, message, footer);
  const urls: string[] = [];
  let sizes: ResizeObserver | undefined;
  const release = () => {
    sizes?.disconnect();
    urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  };
  options.signal.addEventListener('abort', release, { once: true });
  const current = () => active() && !options.signal.aborted && view.contains(list);
  const showSelection = () => {
    release();
    list.replaceChildren();
    view.scrollTop = 0;
    message.textContent = destinations.length ? '' : t('reviewEmpty');
    const next = action('', () => void preview(), true);
    const count = () => {
      next.disabled = !chosen.size;
      next.textContent = t('reviewCheck', { count: chosen.size });
    };
    list.append(element('h3', '', t('reviewChoose')));
    for (const d of destinations) {
      const row = element('label', 'syp-review-option');
      const check = element('input');
      check.type = 'checkbox';
      check.checked = chosen.has(d.publicationId);
      check.onchange = () => {
        if (check.checked) chosen.add(d.publicationId); else chosen.delete(d.publicationId);
        count();
      };
      const info = element('span', 'syp-review-label');
      info.append(element('strong', '', d.name), element('span', 'syp-record-meta',
        [d.access, d.count > 1 && t('reviewOrdinal', { pos: d.position + 1, count: d.count }), new URL(d.url).pathname].filter(Boolean).join(' · ')));
      row.append(check, info);
      list.append(row);
    }
    footer.replaceChildren(next);
    count();
    list.querySelector('input')?.focus();
  };

  async function preview(direct = false) {
    const selected = destinations.filter(d => chosen.has(d.publicationId));
    list.querySelectorAll('input').forEach(input => { input.disabled = true; });
    const dest = selected.length === 1 ? selected[0] : undefined;
    if (dest) list.replaceChildren(element('h3', '', dest.name + ' · ' + dest.access));
    message.textContent = t('reviewChecking');
    footer.replaceChildren();
    let slow: ReturnType<typeof setTimeout> | undefined;
    try {
      if (direct && dest) {
        const prior = await recoverUpdate(site, device, history, target.id, dest.publicationId);
        if (!current()) return;
        if (prior) { message.textContent = taskText(prior, t, error); return; }
      }
      const plan = await prepareReviews(target, selected, site, device, transport, t('untitledDocument'), {
        direct, signal: options.signal, stage: stage => {
          if (!current()) return;
          clearTimeout(slow);
          message.textContent = t(stage === 'source' ? 'exportingCurrentDocument' : stage === 'preview' ? 'sharePreviewLoading' : 'reviewChecking');
          if (stage !== 'source') slow = setTimeout(() => {
            if (current()) message.textContent = t(stage === 'preview' ? 'reviewStillPreviewing' : 'reviewStillChecking');
          }, 3000);
        },
      });
      clearTimeout(slow);
      if (!current()) return;
      if (direct && plan.failures.size) throw plan.failures.values().next().value;
      if (plan.quick) {
        const item = plan.quick;
        const show = (state: UpdateTask['state'], detail = '') => {
          if (!current()) return;
          const success = state === 'unchanged' || state === 'done';
          message.textContent = success ? t(state === 'unchanged' ? 'reviewDirectSame' : 'reviewDirectSaved') : detail;
          if (success) {
            const read = element('a', '', t('reviewRead'));
            read.href = item.destination.url;
            read.target = '_blank';
            read.rel = 'noopener noreferrer';
            footer.replaceChildren(action(t('copyArticleLink'), () => options.copy(item.destination.url)), read);
          }
        };
        if (item.preview.unchanged) show('unchanged');
        else {
          message.textContent = t('checkingPublishResult');
          await submitReviews({ ...plan, items: [item] }, site, device, history,
            task => show(task.state, taskText(task, t, error)), current);
        }
        return;
      }
      const back = action(options.resume ? t('cancel') : t('reviewBack'), options.resume ? () => close() : showSelection);
      const confirm = action(options.resume ? t('reviewSubmitResume') : t('reviewConfirm', { count: plan.items.length }),
        () => void submit(), true);
      const update = () => {
        confirm.disabled = !!plan.failures.size || (!options.resume && plan.items.some(i => i.preview.expanded && !i.confirmedScope));
      };
      const finished = new Set<string>();
      const statuses = new Map<string, HTMLElement>();
      const failed = new Set<string>();
      list.replaceChildren();
      const saved = plan.frozen.share.sourceUpdatedAt;
      const toolbar = element('div', 'syp-home-heading syp-review-tools');
      if (saved) toolbar.append(element('span', 'syp-record-meta', t('reviewDate', { time: new Date(saved).toLocaleString() })));
      let narrow = view.clientWidth < 600;
      const fit = () => list.querySelectorAll<HTMLIFrameElement>('.syp-review-frame').forEach(node => fitPreview(node, narrow));
      const phone = toggle(t('topicPhone'), narrow, () => resize(true));
      const wide = toggle(t('topicWide'), !narrow, () => resize(false));
      function resize(small: boolean) {
        narrow = small;
        phone.setAttribute('aria-pressed', String(small));
        wide.setAttribute('aria-pressed', String(!small));
        fit();
      }
      const switches = element('div', 'syp-center-tools');
      switches.append(phone, wide);
      toolbar.append(switches);
      if (plan.items.length) list.append(toolbar);
      sizes = new ResizeObserver(fit);
      for (const [id, failure] of plan.failures) {
        const d = selected.find(entry => entry.publicationId === id)!;
        list.append(element('p', 'syp-home-feedback', d.name + ' · ' + error(failure)));
      }
      for (const item of plan.items) {
        const { destination: d, preview: p, batch } = item;
        const section = element('section', 'syp-review-item');
        const result = element('strong', 'syp-review-result');
        result.setAttribute('role', 'status');
        statuses.set(d.publicationId, result);
        section.append(element('h3', '', d.name + ' · ' + d.access), result);
        if (d.burn || p.burnAfterRead) section.append(element('p', '', t('reviewBurnNotice')));
        const doc = batch.manifest.documents[0]!;
        const source = d.kind === 'post' ? plan.frozen.blog : plan.frozen.share;
        const files = localImages(doc, source, urls);
        const readImage = async (hash: string) => {
          if (!current() || !list.contains(section)) return;
          try {
            const image = await site.reviewImage(device, batch.manifest, p, hash, options.signal);
            if (!current() || !list.contains(section)) return;
            const url = URL.createObjectURL(image);
            urls.push(url);
            files.set(hash, url);
            return url;
          } catch {
            return;
          }
        };
        for (const before of [false, true]) {
          const details = element('details');
          const label = t(before ? 'reviewBefore' : 'reviewAfter');
          details.append(element('summary', '', label + ' · ' + (before ? p.previousTitle : p.title)));
          details.open = !before && plan.items.length === 1;
          const metadata = [before ? p.previousSummary : p.summary, (before ? p.previousTags : p.tags)?.join(' · ')].filter(Boolean).join(' / ');
          if (metadata) details.append(element('p', 'syp-record-meta', metadata));
          const mount = () => {
            if (details.open && !details.querySelector('iframe')) {
              const viewport = element('div', 'syp-topic-viewport syp-review-viewport');
              viewport.append(frame(label, before ? p.previousHtml : p.html, files, t('reviewImageMissing'),
                d.kind === 'post', p.layoutCss, before ? readImage : undefined));
              details.append(viewport);
              sizes?.observe(viewport);
            }
          };
          details.ontoggle = mount;
          section.append(details);
          mount();
        }
        if (!p.bodyChanged) section.append(element('p', 'syp-record-meta', t('reviewBodySame')));
        if (doc.titleImage) section.append(element('p', '', t('reviewTitleImg', { path: doc.titleImage })));
        section.append(element('p', 'syp-record-meta', [t('reviewFiles', { count: doc.assets.length }),
          ...doc.assets.map(file => file.path)].join(' · ')));
        if (doc.dynamicScope?.length) appendDynamicPreview(section, [source], t('dynamicSnapshotReview'));
        if (p.expanded && options.resume) section.append(element('p', '', t('reviewScopeHelp')));
        if (p.expanded && !options.resume) {
          const label = element('label', 'syp-review-option');
          const check = element('input');
          check.type = 'checkbox';
          check.onchange = () => { item.confirmedScope = check.checked; update(); };
          label.append(check, t('reviewScope'));
          section.append(label);
        }
        list.append(section);
      }
      message.textContent = t(plan.failures.size ? options.resume ? 'reviewUnavailable' : 'reviewFailedNote' : 'reviewStatic');
      footer.replaceChildren(back, confirm);
      view.scrollTop = 0;
      update();

      async function submit() {
        back.disabled = confirm.disabled = true;
        list.querySelectorAll('input').forEach(input => { input.disabled = true; });
        message.textContent = t('checkingPublishResult');
        const change = (task: UpdateTask) => {
          if (!current()) return;
          const status = statuses.get(task.publicationId)!;
          status.textContent = taskText(task, t, error);
          if (task.state === 'failed') failed.add(task.publicationId);
          if (task.state === 'done' || task.state === 'unchanged') {
            finished.add(task.publicationId);
            const d = selected.find(entry => entry.publicationId === task.publicationId)!;
            if (d.burn || plan.items.find(i => i.destination.publicationId === d.publicationId)?.preview.burnAfterRead) return;
            const link = element('a', '', t('reviewRead'));
            link.href = d.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            status.append(' · ', link);
          }
        };
        try {
          // 恢复复用新旧稿预览，但只能解除保护，不能发送本次预览的正文。
          if (options.resume) {
            if (!await plan.frozen.unchanged()) throw new SiteError('SOURCE_CHANGED');
            await options.resume();
            return;
          }
          await submitReviews(plan, site, device, history, change, current);
          if (!current()) return;
          footer.replaceChildren(action(t('reviewClosed'), () => close()));
          if (failed.size) footer.append(action(t('reviewRetry'), () => close([...failed]), true));
          message.textContent = t('reviewShowResults', { done: finished.size, failed: failed.size,
            sending: plan.items.length - finished.size - failed.size });
          view.scrollTop = 0;
        } catch (reason) {
          message.textContent = error(reason);
          back.disabled = false;
          footer.replaceChildren(back);
        }
      }
    } catch (reason) {
      if (!current()) return;
      if (direct || options.resume) footer.replaceChildren(action(t('cancel'), () => close()));
      else showSelection();
      message.textContent = error(reason);
    } finally { clearTimeout(slow); }
  }
  if (options.resume || options.selected.length === 1) void preview(options.direct && !options.resume);
  else showSelection();
}

export async function renderTasks(root: HTMLElement, site: PublishSite, device: Device, t: Translate,
  error: (reason: unknown) => string, open: (task: UpdateTask, target: { title: string; notebookId: string }) => void) {
  const history = updateHistory(localStorage, site.origin, device);
  const tasks = history.list();
  root.replaceChildren();
  if (!tasks.length) { root.textContent = t('statusNoJob'); return; }
  const complete = new Set<string>();
  let targets: Awaited<ReturnType<PublishSite['taskTargets']>> = [];
  for (let i = 0; i < tasks.length; i++) {
    let task = tasks[i]!;
    if (i % 100 === 0) {
      try { targets = await site.taskTargets(device, tasks.slice(i, i + 100)); }
      catch (reason) { targets = []; root.append(element('p', 'syp-home-feedback', error(reason))); }
    }
    const target = targets[i % 100];
    const row = element('div', 'syp-record');
    const heading = element('div', 'syp-home-heading');
    const state = element('span');
    const name = task.kind === 'share' ? target?.remark || t('share') : t('reviewPublic');
    heading.append(element('strong', '', [name, target?.title || task.documentId, task.publicationId.slice(-6)].join(' · ')),
      element('time', 'syp-record-meta', new Date(task.createdAt).toLocaleString()));
    row.append(heading, state);
    root.append(row);
    if (task.state === 'sending') {
      state.textContent = t('checkingPublishResult');
      try { task = await lookupUpdate(site, device, task); history.save([task]); }
      catch (reason) {
        state.textContent = error(reason);
        if (!(reason instanceof SiteError && reason.code === 'NOT_FOUND')) continue;
        task = { ...task, state: 'pending' };
      }
    }
    state.textContent = taskText(task, t, error);
    // 同篇同去向的新任务已成功时，保留原失败事实，不再次提示重交这份旧稿。
    const key = task.publicationId + ':' + task.documentId;
    if (task.state === 'done' || task.state === 'unchanged') complete.add(key);
    if (task.state === 'failed' || task.state === 'pending') {
      if (complete.has(key)) row.append(element('span', 'syp-record-meta', t('reviewResolved')));
      else if (target) row.append(action(t('reviewRetry'), () => open(task, target)));
    }
  }
}
