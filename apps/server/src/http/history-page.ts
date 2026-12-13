import { adminCss } from './device-page.js';

// publication 已校验为 UUID。文档标题、备注和文件名均通过 textContent 放入页面。
export function historyPage(nonce: string, publication: string) {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>发布历史</title>
<style nonce="${nonce}">${adminCss}
main { overflow-wrap: anywhere; }
nav, .row, .tools { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; }
nav { margin: 14px 0; }
nav a[aria-current] { color: var(--text); font-weight: 600; text-decoration: none; }
.row { padding: 11px 0; border-bottom: 1px solid var(--line); }
.row > div:first-child { flex: 1 1 240px; min-width: 0; }
.row strong { display: block; font-size: 14px; }
.tools { gap: 6px 10px; }
.tools, summary { margin-block: 6px; }
summary { cursor: pointer; font-weight: 600; }
.warn { color: var(--warn); }
@media (max-width: 480px) { .row strong { font-size: 16px; } .tools a, nav a { padding: 10px 0; } }
</style>
<header><a href="/admin">返回作者管理</a></header>
<main>
<h1>发布历史</h1>
<nav><a href="/admin/history">分享与文章</a><a href="/admin/history?batches">博客批次与整体恢复</a></nav>
<p id="status" role="status"></p>
<div id="content"></div>
<noscript>请启用 JavaScript 后核对和恢复历史。</noscript>
</main>
<script nonce="${nonce}">
const id = '${publication}', params = new URLSearchParams(location.search);
const content = document.querySelector('#content'), note = document.querySelector('#status');
const visibility = { password: '密码保护', public: '公开', link: '仅链接可见' };
const labels = { restore: '恢复正文', current: '保持原样', inactive: '跳过，当前未公开或不在可恢复范围', missing: '跳过，历史版本缺失',
  move: '恢复位置', moved: '调整位置', added: '加回', changed: '替换', removed: '移出' };
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function link(label, url, external = false) {
  const anchor = el('a', label);
  anchor.href = url;
  if (external) { anchor.target = '_blank'; anchor.rel = 'noreferrer noopener'; }
  return anchor;
}
function row(parent, title, meta, ...actions) {
  const item = el('div', '', 'row'), info = el('div'), tools = el('div', '', 'tools');
  info.append(el('strong', title), el('span', meta, 'muted'));
  item.append(info);
  if (actions.length) { tools.append(...actions); item.append(tools); }
  parent.append(item);
}
function button(label, run, primary = false) {
  const b = el('button', label, primary ? 'primary' : '');
  b.onclick = () => load(run);
  return b;
}
async function request(path, body) {
  const response = await fetch('/api/history/' + path, body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  } : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.message || '请刷新后重新核对。');
  return result.data;
}
function screen(title, message) {
  const heading = el('h2', title);
  heading.tabIndex = -1;
  content.replaceChildren(heading, el('p', message, 'muted'));
  scrollTo(0, 0);
}
async function load(run) {
  if (content.inert) return;
  content.inert = true;
  note.textContent = '正在核对…';
  try { await run(); note.textContent = ''; }
  catch (error) {
    note.replaceChildren(el('span', error.message, 'danger'), ' ', link('重新核对', location.href));
    scrollTo(0, 0);
  } finally {
    content.inert = false;
    content.querySelector('h2')?.focus({ preventScroll: true });
  }
}
function preview(revision, text, doc) {
  return link(text, '/admin/history/' + revision + '/preview' + (doc ? '?doc=' + encodeURIComponent(doc) : ''), true);
}
function pause(scope, state) {
  if (!state.paused) return;
  const name = scope === 'blog' ? '整个博客' : '此分享';
  const box = el('div', '', 'tools');
  box.append(el('span', name + '已暂停自动更新', 'warn'), button('核对暂停', () => {
    screen('恢复' + name + '的自动更新', '请先在思源中核对源稿。下次自动检查可能发布尚未上线的修改，其他暂停和原来的开关会保留。');
    content.append(link('返回', location.href), ' ', button('确认恢复自动更新', async () => {
      await request(scope + '/resume', { version: state.version });
      screen('已解除' + name + '的暂停', '本次没有发布内容。');
      content.append(link('返回发布历史', location.href));
    }, true));
  }));
  content.append(box);
}
async function recent(offset) {
  const data = await request('recent?offset=' + offset);
  screen('分享与文章', data.items.length ? '暂停中的去向排在前面。也可以在思源的「已发布」中搜索原链接。' : '还没有发布记录。');
  for (const item of data.items) row(content, [item.remark, item.title].filter(Boolean).join(' · '),
    (item.kind === 'share' ? '分享' : '博客') + ' · ' + date(item.createdAt) + (item.paused ? ' · 自动更新已暂停' : ''),
    link('查看版本', '?publication=' + item.publicationId));
  const pager = el('div', '', 'tools');
  if (offset) pager.append(button('上一页', () => recent(offset - 20)));
  if (data.hasMore) pager.append(button('下一页', () => recent(offset + 20)));
  content.append(pager);
}
async function versions() {
  const data = await request(id);
  const current = data.revisions.find(item => item.isCurrent);
  screen([data.remark, current?.title].filter(Boolean).join(' · ') || '发布版本', data.burned ? '这条分享已焚毁，不能预览或恢复。' :
    (data.kind === 'share' ? '分享' : '博客文章') + ' · 保留最近 ' + data.retention + ' 个版本。恢复会生成新版本，思源原稿不变。');
  if (!data.burned) pause(id, data.pause);
  if (data.postPaused) content.append(el('p', '这篇文章已暂停自动更新。请在思源中检查源稿，再从当前文档的博客区恢复。', 'warn'));
  for (const item of data.revisions) {
    const actions = data.burned ? [] : [preview(item.id, '预览')];
    if (item.restorable) actions.push(button('核对恢复', () => review(item.id)));
    row(content, '第 ' + item.seq + ' 版 · ' + item.title, date(item.createdAt) + (item.isCurrent ? ' · 当前版本' : ''), ...actions);
  }
}
async function batches() {
  const data = await request('batches');
  screen('博客发布批次', data.batches.length ? '只有保留完整文章、目录和导航的批次才能整体恢复。' : '还没有博客发布批次。');
  pause('blog', data.pause);
  for (const job of data.batches) {
    const actions = [button('恢复这批文章', () => review('batches/' + job.jobId, 'batch'))];
    if (job.complete) actions.push(button('整体恢复', () => review('batches/' + job.jobId, 'blog')));
    row(content, date(job.createdAt) + ' · 批次 ' + job.jobId.slice(0, 8), job.count + ' 篇 · ' + (job.complete ? '含博客目录与导航' : '仅文章记录'), ...actions);
  }
}
// 大目录分段展开，变化项优先，不在首屏一次创建数万条链接。
function group(title, items, render, open = true) {
  if (!items.length) return;
  const details = el('details');
  details.open = open;
  details.append(el('summary', title + ' · ' + items.length));
  let count = 0;
  const more = el('button', '查看更多');
  function next() {
    more.remove();
    for (const item of items.slice(count, count + 30)) { render(details, item); ++count; }
    if (count < items.length) details.append(more);
  }
  more.onclick = next;
  details.ontoggle = () => { if (details.open && !count) next(); };
  if (open) next();
  content.append(details);
}
const changed = item => item.action !== 'current';
const scopeName = plan => plan.mode === 'blog' ? '整个博客' : plan.mode === 'batch' ? '本批恢复的文章' :
  plan.kind === 'post' ? '这篇文章' : plan.collection ? '整条分享' : '此分享';
function blogItem(parent, item, done) {
  const info = [done && item.action === 'restore' ? '已恢复' : labels[item.action]];
  const actions = [];
  if (item.action !== 'missing' && item.action !== 'inactive') {
    if (item.path && (item.order !== item.previousOrder || item.hpath !== item.previousHpath)) {
      info.push((item.previousHpath || '') + '（顺序 ' + (item.previousOrder ?? '默认') + '） → ' + item.hpath + '（顺序 ' + (item.order ?? '默认') + '）');
    }
    if (!done && item.action === 'restore') actions.push(preview(item.currentId, '当前'), preview(item.revisionId, '恢复后'));
    if (done && item.targetBody) actions.push(link('核验原地址', '/blog/' + encodeURIComponent(item.alias), true));
  }
  row(parent, item.title || item.documentId, info.join(' · '), ...actions);
}
async function review(path, mode) {
  const plan = await request(path + '/plan' + (mode ? '?mode=' + mode : ''));
  const scope = scopeName(plan);
  const target = mode ? '批次 ' + path.slice(8, 16) : plan.remark || (plan.kind === 'share' ? '链接尾号 ' + plan.url.slice(-6) : plan.currentTitle);
  screen('核对恢复 · ' + target, '将保留当前访问权限，恢复后暂停' + scope + '的自动更新。');
  if (mode) {
    content.append(el('p', mode === 'blog' ? '同时恢复原来的目录位置与导航顺序。后来新增的内容保留，已停用的目录和已撤下的文章不会重新公开。' : '只恢复文章内容，当前目录与导航不变。'));
    group('目录与导航', plan.navigation, (parent, r) => row(parent, r.name, r.active ? r.previousName + '（' + r.previousOrder + '） → ' + r.name + '（' + r.order + '）' : '已停用或移除，跳过'));
    group('文章与跳过原因', plan.items.filter(changed), (parent, item) => blogItem(parent, item, false));
    group('未变化', plan.items.filter(item => !changed(item)), (parent, item) => blogItem(parent, item, false), false);
  } else {
    row(content, plan.currentTitle + ' · 第 ' + plan.currentSeq + ' 版 → ' + (plan.title !== plan.currentTitle ? plan.title + ' · ' : '') + '第 ' + plan.seq + ' 版',
      (plan.readable ? visibility[plan.visibility] : '仍不可访问') + (plan.burn ? ' · 阅读后即焚' : '') + (plan.expiresAt ? ' · 到期 ' + date(plan.expiresAt) : ''),
      preview(plan.currentId, '当前'), preview(plan.revisionId, '恢复后'));
    const member = (parent, item) => {
      const actions = [];
      if (item.action !== 'added') actions.push(preview(plan.currentId, '当前', item.documentId));
      if (item.action !== 'removed') actions.push(preview(plan.revisionId, '恢复后', item.documentId));
      const from = item.previousPosition;
      const info = [labels[item.action], from != null && from !== item.position ? '第 ' + (from + 1) + ' 篇 → 第 ' + (item.position + 1) + ' 篇' : '第 ' + (item.position + 1) + ' 篇'];
      if (item.discussions && ['removed', 'added'].includes(item.action)) info.push(item.discussions + ' 组讨论仍隐藏，重新展示需确认');
      const title = item.previousTitle && item.title !== item.previousTitle ? item.previousTitle + ' → ' + item.title : item.title;
      row(parent, title, info.join(' · '), ...actions);
    };
    if (plan.collection) {
      group('篇目变化', plan.members.filter(changed), member);
      group('不变篇目', plan.members.filter(item => !changed(item)), member, false);
    }
    const file = (parent, item) => row(parent, item.path, labels[item.action]);
    group('附件变化', plan.assets.filter(changed), file);
    group('不变附件', plan.assets.filter(item => !changed(item)), file, false);
  }
  const actions = el('div', '', 'tools');
  actions.append(link('取消', location.href));
  if (!plan.items || mode === 'blog' || plan.items.some(item => item.action === 'restore')) {
    actions.append(button('确认恢复' + scope, async () => {
      const result = await request(path + '/restore', { mode, confirmation: plan.confirmation });
      screen('已恢复 · ' + target, scope + '的自动更新已暂停，思源原稿和访问权限未改变。');
      if (mode) group('逐篇结果', result.items, (parent, item) => blogItem(parent, item, true));
      else if (result.readable && !plan.burn) content.append(link('核验原地址', result.url, true));
      else content.append(el('p', plan.burn ? '阅读后即焚，请从版本列表预览。' : '原地址仍不可访问。'));
      content.append(el('p'), link('返回发布历史', location.href));
    }, true));
  } else actions.append('本批没有可以恢复的文章。');
  content.append(actions);
}
const batch = params.has('batches');
document.querySelectorAll('nav a')[batch ? 1 : 0].setAttribute('aria-current', 'page');
load(id ? versions : batch ? batches : () => recent(0));
</script>
</html>`;
}
