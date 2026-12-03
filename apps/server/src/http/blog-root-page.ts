import type { BlogRootSource } from './blog-source.js';

/** 服务端渲染的来源字段一律转义，导航名可能来自思源文档标题。 */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function describeSource(source: BlogRootSource): string {
  return `来自思源文档树：笔记本 ${source.notebookId}` + (source.path === '/' ? ' / 整本笔记本' : ` / 子目录 ${source.path.slice(1)}`);
}

export function blogRootManagementPage(nonce: string, source?: BlogRootSource): string {
  const sourceFields = source ? `
<input id="source-notebook" type="hidden" value="${escapeHtml(source.notebookId)}">
<input id="source-path" type="hidden" value="${escapeHtml(source.path)}">
<input id="source-name" type="hidden" value="${escapeHtml(source.navName ?? '')}">` : '';
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>博客根目录</title>
<style nonce="${nonce}">
:root { --bg: #f7f7f5; --panel: #fff; --line: #e4e4e0; --text: #171717; --muted: #5c5c56; --accent: #2563eb; --ok: #17803d; --warn: #984309; --danger: #b42318; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.45 "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif; }
header { display: flex; align-items: center; min-height: 40px; padding: 0 24px; background: var(--panel); border-bottom: 1px solid var(--line); }
a { color: var(--accent); }
main { max-width: 768px; padding: 20px 24px; margin: auto; }
h1 { font-size: 18px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 0; }
p { margin: 8px 0; }
.muted { color: var(--muted); }
section { border-top: 1px solid var(--line); padding-top: 12px; margin-top: 20px; }
form { margin-top: 8px; }
.field { display: grid; grid-template-columns: 120px minmax(0, 1fr); align-items: center; gap: 8px; margin-bottom: 6px; }
.field input { width: 100%; min-width: 0; }
.field input[name="sortOrder"] { width: 88px; }
input, button { min-height: 32px; border: 1px solid var(--line); border-radius: 6px; padding: 0 10px; font: inherit; background: var(--panel); color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button { cursor: pointer; }
button:disabled { cursor: default; opacity: .6; }
.primary { background: var(--accent); color: var(--panel); border-color: var(--accent); }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
.roots { list-style: none; margin: 8px 0 0; padding: 0; }
.root { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; padding: 12px 0; border-bottom: 1px solid var(--line); align-items: start; overflow-wrap: anywhere; }
.root-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
.root-title strong { font-size: 15px; }
.active { color: var(--ok); }
.source { font-family: ui-monospace, monospace; }
.overlap { color: var(--warn); }
.error { color: var(--danger); }
@media (max-width: 480px) {
  header, main { padding-inline: 16px; }
  .field { grid-template-columns: 76px minmax(0, 1fr); }
  .root { grid-template-columns: minmax(0, 1fr); }
}
</style>
<header><a href="/admin">返回作者管理</a></header>
<main>
<h1>博客根目录</h1>
<p class="muted">同一篇文档可被多个启用的根目录覆盖，仍只算一篇博客文章。</p>
<p id="source-hint" class="muted" hidden>在思源文档树右键笔记本或文档，选择「设为博客根目录」。</p>
${sourceFields}
<section id="form-section" aria-labelledby="form-title" hidden>
<h2 id="form-title">添加根目录</h2>
${source ? `<p id="source-line" class="source muted">${escapeHtml(describeSource(source))}</p>` : ''}<form id="root-form">
  <div class="field"><label for="nav-name">导航名称</label>
    <input id="nav-name" name="navName" maxlength="100" required></div>
  <div class="field"><label for="sort-order">导航顺序</label>
    <input id="sort-order" name="sortOrder" type="number" min="0" max="9999" value="0" required></div>
  <div class="actions"><button id="cancel-edit" type="button" hidden>取消</button>
    <button class="primary" id="save" type="submit">确认添加</button></div>
</form>
</section>
<p id="status" role="status"></p>
<section aria-labelledby="list-title">
<h2 id="list-title">已配置根目录</h2>
<p id="empty" class="muted" hidden>还没有根目录。在思源文档树右键笔记本或文档，选择「设为博客根目录」。</p>
<ul id="roots" class="roots"></ul>
</section>
</main>
<script nonce="${nonce}">
const form = document.querySelector('#root-form');
const field = (name) => form.elements.namedItem(name);
const section = document.querySelector('#form-section');
const sourceLine = document.querySelector('#source-line');
const hint = document.querySelector('#source-hint');
const list = document.querySelector('#roots');
const status = document.querySelector('#status');
const save = document.querySelector('#save');
const cancel = document.querySelector('#cancel-edit');
let editing;
let busy = false;

// 来源由服务端校验后随页面下发；页面只沿用，不接受手工改写。
const notebookField = document.querySelector('#source-notebook');
let source = notebookField ? {
  notebookId: notebookField.value,
  path: document.querySelector('#source-path').value,
  navName: document.querySelector('#source-name').value,
} : undefined;

function say(text, error = false) {
  status.textContent = text;
  status.classList.toggle('error', error);
}

// 编辑既有根目录只陈述来源，不暗示本次由右键带入。
function describe(notebookId, path) {
  return '来源：笔记本 ' + notebookId + (path === '/' ? ' / 整本笔记本' : ' / 子目录 ' + path.slice(1));
}

function showAdd() {
  editing = undefined;
  form.reset();
  document.querySelector('#form-title').textContent = '添加根目录';
  save.textContent = '确认添加';
  cancel.hidden = true;
  section.hidden = !source;
  hint.hidden = !!source;
  if (sourceLine) {
    sourceLine.hidden = !source;
    sourceLine.textContent = source ? describe(source.notebookId, source.path) : '';
  }
  if (source) field('navName').value = source.navName;
}

function edit(root) {
  editing = root.id;
  form.reset();
  section.hidden = false;
  hint.hidden = true;
  document.querySelector('#form-title').textContent = '编辑根目录';
  save.textContent = '保存修改';
  cancel.hidden = false;
  if (sourceLine) {
    sourceLine.hidden = false;
    sourceLine.textContent = describe(root.notebookId, root.path);
  }
  field('navName').value = root.navName;
  field('sortOrder').value = root.sortOrder;
  field('navName').focus();
}

async function api(url, method = 'GET', payload) {
  const response = await fetch(url, payload === undefined ? { method } : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (response.status === 401) throw new Error('登录已过期，请刷新页面重新登录。');
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || '请求未完成，请重试。');
  return result.data;
}

async function run(work) {
  if (busy) return;
  busy = true;
  for (const button of document.querySelectorAll('main button')) button.disabled = true;
  try { await work(); } catch (error) { say(error.message, true); } finally {
    busy = false;
    for (const button of document.querySelectorAll('main button')) button.disabled = false;
  }
}

function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function action(text, name, callback) {
  const button = element('button', text);
  button.type = 'button';
  button.setAttribute('aria-label', text + '「' + name + '」');
  button.addEventListener('click', callback);
  return button;
}

async function refresh() {
  const roots = await api('/api/blog-roots');
  const names = new Map(roots.map((root) => [root.id, root.navName]));
  list.replaceChildren(...roots.map((root) => {
    const row = element('li', '', 'root');
    const detail = element('div', '');
    const title = element('div', '', 'root-title');
    title.append(element('strong', root.navName), element('span', root.enabled ? '已启用' : '已停用', root.enabled ? 'active' : 'muted'),
      element('span', '顺序 ' + root.sortOrder, 'muted'));
    detail.append(title, element('p', root.notebookId + ' / ' + (root.path === '/' ? '整本笔记本' : root.path.slice(1)), 'source muted'));
    if (root.overlapIds.length) detail.append(element('p', '与以下启用根目录重叠：' + root.overlapIds.map((id) => names.get(id)).join('、'), 'overlap'));
    const actions = element('div', '', 'actions');
    actions.append(action('编辑', root.navName, () => edit(root)), action(root.enabled ? '停用' : '启用', root.navName, () => run(async () => {
      await api('/api/blog-roots/' + encodeURIComponent(root.id), 'PATCH', { enabled: !root.enabled });
      await refresh();
      say(root.enabled ? '已停用「' + root.navName + '」。' : '已启用「' + root.navName + '」。');
    })));
    row.append(detail, actions);
    return row;
  }));
  document.querySelector('#empty').hidden = roots.length > 0;
}

cancel.addEventListener('click', showAdd);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    const values = { navName: field('navName').value.trim(), sortOrder: field('sortOrder').valueAsNumber };
    if (!values.navName) { say('请填写导航名称。', true); return; }
    if (!editing && !source) return;
    const wasEditing = !!editing;
    if (wasEditing) await api('/api/blog-roots/' + encodeURIComponent(editing), 'PATCH', values);
    else {
      await api('/api/blog-roots', 'POST', { ...values, notebookId: source.notebookId, path: source.path });
      // 来源是一次确认，提交后从地址栏移除，刷新页面不会重复提交。
      history.replaceState(null, '', '/admin/blog-roots');
      source = undefined;
    }
    await refresh();
    say(wasEditing ? '已保存修改。' : '已添加根目录。');
    showAdd();
  });
});
showAdd();
run(refresh);
</script>
</html>`;
}
