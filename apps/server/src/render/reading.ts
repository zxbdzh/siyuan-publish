import { shareReaderScript } from './share-reader.js';

export const readingControls = `<button type="button" class="reading-trigger" data-settings hidden>阅读设置</button>`;
export const settingsPanel = `<dialog class="reading-panel" aria-label="阅读设置">
  <header><strong>阅读设置</strong><button type="button" data-close>关闭</button></header>
  <label>外观<select data-appearance><option value="">跟随系统</option><option value="light">亮色</option><option value="dark">暗色</option></select></label>
  <label>正文字号<select data-scale><option value="">默认</option><option value="18">大</option><option value="21">特大</option></select></label>
  <div data-memory hidden><label><span>记住阅读位置</span><input type="checkbox"></label>
    <button type="button" data-forget>清除此处进度</button></div>
  <button type="button" data-copy-section>复制本节链接</button><small role="status"></small>
</dialog>`;

export const readerStyles = `
.reading-trigger,.reading-panel button,.reading-panel select,.reading-shortcuts :is(button,a),.collection-pager button,[data-lookup] button {
  min-block-size: 2.75rem; min-inline-size: 2.75rem; padding: .4rem .7rem; border: 1px solid var(--rule); border-radius: .3rem;
  background: var(--paper); color: var(--text); font: inherit; font-size: .85rem; cursor: pointer; box-shadow: none; }
.reading-trigger { flex: none; white-space: nowrap; }
.reading-trigger:hover,.reading-panel button:hover,.reading-shortcuts :is(button,a):hover { background: var(--tint); }
.reading-panel { color: var(--text); background: var(--paper); inline-size: min(20rem, calc(100% - 3rem));
  box-sizing: border-box; padding: 1rem 1.3rem; border: 1px solid var(--book-line); box-shadow: 3px 3px var(--book-line); }
.reading-panel::backdrop { background: rgb(0 0 0 / .35); }
.reading-panel :is(header,label) { display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-block-size: 3.35rem; }
.reading-panel header { border-block-end: 1px solid var(--rule); margin-block-end: .5rem; padding-block-end: .65rem; }
.reading-panel header button { border: 0; }
.reading-panel :is(select,button) { max-inline-size: 100%; }
.reading-panel select { inline-size: 8.5rem; }
.reading-panel input { inline-size: 1.2rem; block-size: 1.2rem; accent-color: var(--cover); }
.reading-panel :is([data-forget],[data-copy-section]) { margin-block-start: .6rem; inline-size: 100%; }
.reading-panel small { display: block; color: var(--muted); line-height: 1.6; margin-block-start: .75rem; }
.reading-shortcuts { display: flex; align-items: center; gap: .7rem; flex-wrap: wrap; margin-block: .75rem 1rem; }
.reading-shortcuts:empty { display: none; }
.reading-shortcuts :is(a,button) { display: inline-flex; box-sizing: border-box; align-items: center; text-align: start; overflow-wrap: anywhere;
  color: var(--text); font-weight: 600; text-decoration: none; border-inline-start: .2rem solid var(--cover); }
html[data-reader-size] .protyle > .protyle-wysiwyg { font-size: var(--reader-size) !important; line-height: 1.8; }
html[data-reader-size] .protyle-wysiwyg :is(.p, p, .li, .bq) { font-size: inherit; }
@media (max-width: 42rem) { .blog-bar .reading-trigger { grid-area: 1 / 2; } }
`;

// 只在实际读者页启用。记录中不含标题、正文、链接、查询、密码或图片 URL。
export function readingScript(share: boolean): string {
  return String.raw`(function(){
  const panel = document.querySelector('.reading-panel'), trigger = document.querySelector('[data-settings]');
  const info = document.querySelector('[data-reading]'), data = info?.dataset || {};
  const home = document.querySelector('.blog-home-page .blog-cover');
  const shortcuts = document.createElement('div'); shortcuts.className = 'reading-shortcuts';
  (info || home)?.after(shortcuts);
  const first = document.querySelector('.article-title');
  const heads = Array.from(document.querySelectorAll('h1.article-title[id], article.protyle :is(h1,h2,h3,h4)[id]'));
  const section = () => heads.filter(h => h.getBoundingClientRect().top <= 115).pop();
  const prefs = panel.querySelector('[data-appearance]'), scale = panel.querySelector('[data-scale]');
  const status = panel.querySelector('small'), remember = panel.querySelector('input');
  const memory = panel.querySelector('[data-memory]'), forget = panel.querySelector('[data-forget]');
  const copy = panel.querySelector('[data-copy-section]');
  const top = document.querySelector('[data-theme-toggle]');
  if (typeof panel.showModal === 'function') {
    trigger.hidden = false; top.hidden = true; top.style.display = 'none';
    trigger.onclick = () => {
      status.textContent = data.mode === 'password' ? '仅在本次解锁期间记住位置。' : '';
      copy.hidden = !info; copy.textContent = section() ? '复制本节链接' : '复制本篇链接';
      panel.showModal();
    };
    panel.querySelector('[data-close]').onclick = () => panel.close();
  }
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  function appearance() {
    const mode = prefs.value || (scheme.matches ? 'dark' : 'light');
    if (document.documentElement.dataset.themeMode !== mode) top.click();
    try { if (prefs.value) localStorage.setItem('siyuan-publish-theme',prefs.value); else localStorage.removeItem('siyuan-publish-theme'); } catch {}
  }
  prefs.onchange = appearance;
  scheme.addEventListener?.('change', () => { if (!prefs.value) appearance(); });
  function fontSize(){
    document.documentElement.toggleAttribute('data-reader-size',!!scale.value);
    document.documentElement.style.setProperty('--reader-size',scale.value+'px');
  }
  scale.onchange = () => { fontSize(); try { localStorage.setItem('siyuan-publish-size', scale.value); } catch {} };
  try { prefs.value = localStorage.getItem('siyuan-publish-theme') || ''; scale.value = localStorage.getItem('siyuan-publish-size') || ''; fontSize(); } catch {}
  copy.onclick = async () => {
    const url = new URL(location.pathname, location.origin);
    if (Number(data.collection)>1) url.searchParams.set('doc', data.doc);
    url.hash = section()?.id || '';
    try { await navigator.clipboard.writeText(url.href); status.textContent='链接已复制'; }
    catch { status.textContent='复制失败，请手动复制'; const field=document.createElement('input'); field.type='text'; field.readOnly=true;
      field.value=url.href; field.style.cssText='width:100%;height:44px'; status.append(field); field.select(); }
  };
  const prefix = 'siyuan-reading:', key = prefix + (home ? 'blog' : data.progress), disabled = 'siyuan-reading-disabled';
  let storage, last, canSave = false;
  if (data.progress || home) try {
    storage = data.mode === 'password' ? sessionStorage : localStorage;
    // 过期记录按键清理，读取用白名单，不扫描正文或保存其他站点数据。
    for (const name of Object.keys(storage)) if (name.startsWith(prefix)) {
      let saved; try { saved = JSON.parse(storage.getItem(name)); } catch {}
      if (!saved || !(saved.until > Date.now())) storage.removeItem(name);
    }
    memory.hidden = false; remember.checked = storage.getItem(disabled) !== '1';
    if (remember.checked) last = JSON.parse(storage.getItem(key));
  } catch { storage = null; memory.hidden = true; }
  function clear(){
    last = null; canSave = false; shortcuts.replaceChildren();
    try { storage?.removeItem(key); } catch {}
  }
  remember.onchange = () => {
    try {
      if (remember.checked) storage.removeItem(disabled);
      else { storage.setItem(disabled, '1'); clear(); for (const name of Object.keys(storage)) if (name.startsWith(prefix)) storage.removeItem(name); }
    } catch { status.textContent='浏览器未允许保存设置'; }
  };
  forget.onclick = () => { clear(); status.textContent = '已清除，再次滚动后重新记录。'; };
  function offer(label, href) {
    const el = document.createElement(href ? 'a' : 'button'); el.textContent = label;
    if (href) el.href = href; else el.type = 'button'; shortcuts.append(el); return el;
  }
  function place() {
    const target = last.anchor ? document.getElementById(last.anchor) : first;
    if (target && (target === first || heads.includes(target))) {
      const offset = last.content === Number(data.contentSeq) ? Number(last.offset) || 0 : 0;
      scrollBy(0, target.getBoundingClientRect().top - 100 + offset);
    } else shortcuts.textContent = '原章节已调整，请从目录重新定位。';
  }
  if (home) {
    if (last?.doc) offer('继续阅读上次的文章', '/read/'+encodeURIComponent(last.doc)+(last.topic ? '?topic='+encodeURIComponent(last.topic) : '')+'#resume');
    return;
  }
  if (!info) return;
  const anchor = location.hash.slice(1);
  if (anchor && anchor !== 'resume' && anchor !== 'documents') {
    let id = anchor; try { id = decodeURIComponent(anchor); } catch {}
    if (!document.getElementById(id)) shortcuts.textContent = '原章节已调整，请从目录重新定位。';
  }
  if (last?.doc === data.doc) {
    if (anchor === 'resume') { history.replaceState(history.state,'',location.pathname+location.search); requestAnimationFrame(place); }
    else if (!anchor && last.offset !== undefined) offer('继续阅读').onclick = place;
    if (data.mode !== 'blog' && last.content < Number(data.contentSeq) && !(Number(data.collection) > 1)) shortcuts.append('上次阅读后本篇有修订');
  }
  let timer;
  function save() {
    if (!storage || !canSave || !remember.checked || !(Number(data.end || Infinity) > Date.now())) return;
    const head = section() || first;
    try {
      if (storage.getItem(disabled) === '1') return;
      storage.setItem(key,JSON.stringify({doc:data.doc, topic:data.topic, seq:Number(data.seq), content:Number(data.contentSeq),
        anchor:head.id || '', offset:Math.round(100-head.getBoundingClientRect().top), until:Math.min(Date.now()+2592000000,Number(data.end || Infinity))}));
    } catch {}
  }
  // 打开根链接看一眼不能冲掉上次读到的子文档。滚动后再记位置。
  if (storage) {
    canSave = !last || !!anchor || new URLSearchParams(location.search).has('doc') || (data.mode === 'blog' && last.doc !== data.doc);
    addEventListener('scroll',()=>{ canSave = true; clearTimeout(timer); timer = setTimeout(save,300); },{passive:true});
    addEventListener('pagehide',save);
    document.addEventListener('visibilitychange',()=>{ if (document.hidden) save(); });
  }
  ${share ? shareReaderScript : ''}
})();`;
}
