// 分享阅读器沿用作者主题的纸、墨、强调色，只重绘页边控件，不改变正文块语义。
export const shareReaderStyles = `
.reader-share-page { --folio-accent: var(--cover); --folio-rule: color-mix(in srgb, var(--text) 16%, var(--paper));
  --folio-wash: color-mix(in srgb, var(--folio-accent) 6%, var(--paper)); --measure: 70rem; }
.reader-share-page .site-bar { min-block-size: 4.5rem; border-block-end: 1px solid var(--folio-rule); background: var(--paper); }
.reader-share-page .site-name { gap: .75rem; min-block-size: 2.75rem; font-weight: 600; }
.reader-share-page .site-name::before { inline-size: .7rem; block-size: 1rem; align-self: center;
  background: var(--folio-accent); clip-path: polygon(0 0,100% 0,100% 100%,50% 76%,0 100%); }
.reader-share-page .site-bar .theme-toggle { appearance: none; display: inline-flex; align-items: center; justify-content: center;
  gap: .55rem; min-block-size: 2.75rem; min-inline-size: 5.5rem; padding: .5rem .8rem; border: 1px solid var(--folio-rule);
  border-radius: 999px; box-shadow: none; background: transparent; color: var(--text); font: inherit; font-size: .8rem; }
.reader-share-page .site-bar .theme-toggle::before { margin: 0; inline-size: .85rem; block-size: .85rem;
  background: linear-gradient(90deg, currentColor 50%, transparent 50%); }
[data-theme-mode="dark"] .reader-share-page .theme-toggle::before { transform: rotate(180deg); }
.reader-share-page .site-bar .theme-toggle:hover { background: var(--folio-wash); border-color: var(--folio-accent); }
.reader-share-page .site-bar .theme-toggle:active { transform: scale(.97); }
.reader-share-page .article-wrap { padding-block: clamp(2rem, 5vw, 3.5rem) 5rem; }
.reader-share-page .share-reading { grid-template-columns: minmax(0, 1fr) 14rem; column-gap: clamp(2rem, 5vw, 5rem); }
.reader-share-page .article-wrap:not(.share-reading) { max-inline-size: 48rem; }
.reader-share-page .article-title { font: 750 clamp(1.8rem, 3.2vw, 2.65rem)/1.45 var(--display);
  margin: 0 0 1.8rem; letter-spacing: -.025em; text-wrap: pretty; }
/* 导出基础样式的顶部 padding 会与独立标题叠出大段空白；仅去掉最外层正文的这段留白。 */
.reader-share-page .protyle > .protyle-wysiwyg { padding-block-start: 0; }
.reader-share-page .share-reading > .share-side { top: 6rem; gap: 1.75rem; max-block-size: calc(100svh - 7rem);
  overflow: auto; scrollbar-width: thin; scrollbar-color: var(--folio-rule) transparent; padding-inline: .25rem; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) { margin: 0; padding: 0; border: 0; border-radius: 0;
  background: transparent; box-shadow: none; color: var(--text); font-size: .8rem; }
.reader-share-page .share-side details { margin: 0; padding: 0; border: 0; background: none; box-shadow: none; }
.reader-share-page .share-side .blog-toc details > summary,
.reader-share-page .share-side .share-directory details > summary { box-sizing: border-box; display: flex; align-items: center; gap: .5rem;
  min-block-size: 44px; padding: .5rem .65rem; border: 0; border-radius: 0; background: none; box-shadow: none;
  font: 600 .8rem/1.5 var(--b3-font-family, 'Microsoft YaHei', sans-serif); letter-spacing: .04em;
  color: var(--muted); list-style: none; cursor: pointer; }
.reader-share-page .share-side summary::-webkit-details-marker { display: none; }
.reader-share-page .share-side summary::marker { content: ''; }
.reader-share-page .share-side summary::before { content: none; }
.reader-share-page .share-side summary::after { content: ''; inline-size: .35rem; block-size: .35rem; flex: none;
  border-inline-end: 1.5px solid currentColor; border-block-end: 1.5px solid currentColor;
  margin-inline: auto .15rem; transform: rotate(45deg); }
.reader-share-page .share-side details:not([open]) > summary::after { transform: rotate(-45deg); }
.reader-share-page .share-side summary span { padding: .05rem .4rem; background: var(--folio-wash); color: var(--folio-accent);
  border-radius: 4px; font-size: .7rem; font-variant-numeric: tabular-nums; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) :is(ol, ul) { max-block-size: none; margin: .4rem 0 0 .65rem; padding: 0;
  border: 0; border-inline-start: 1px solid var(--folio-rule); list-style: none; overflow: visible; }
.reader-share-page .share-side li { margin: 0; padding: 0; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a { position: relative; display: block; box-sizing: border-box; min-block-size: 44px;
  padding: .7rem .65rem .7rem calc(.85rem + var(--share-depth, 0) * .5rem); border-radius: 0 5px 5px 0;
  color: var(--muted); font-size: .8rem; font-weight: 400; line-height: 1.6; text-decoration: none; overflow-wrap: anywhere; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a::before { content: ''; position: absolute; inset: .65rem auto .65rem -1px;
  inline-size: 2px; background: transparent; }
.reader-share-page .share-side a:hover { background: color-mix(in srgb, var(--tint) 55%, transparent); color: var(--text); }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a[aria-current] { background: var(--folio-wash); color: var(--folio-accent); box-shadow: none; font-weight: 650; }
.reader-share-page .share-side :is(.blog-toc, .share-directory) a[aria-current]::before { background: var(--folio-accent); }
.reader-share-page .share-side .toc-l2 a { padding-inline-start: 1.35rem; }
.reader-share-page .share-side .toc-l3 a { padding-inline-start: 1.85rem; }
.reader-share-page .share-side .toc-l4 a { padding-inline-start: 2.35rem; }
.reader-share-page :is(a, button, summary, input, .table-scroll):focus-visible { outline: 2px solid var(--folio-accent); outline-offset: 3px; }
/* 吸顶栏占据跳转位置，正文锚点须预留同样高度。 */
.reader-share-page :is(.article-title[id], .protyle-wysiwyg :is(h1, h2, h3, h4)) { scroll-margin-block-start: 6rem; }
.reader-share-page .av-tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem;
  margin-block-end: .5rem; padding: .4rem .55rem; border: 1px solid var(--folio-rule); border-radius: 6px; background: var(--folio-wash); }
.reader-share-page .av-search, .reader-share-page .av-pager { display: flex; align-items: center; gap: .5rem; min-inline-size: 0; }
.reader-share-page .av-filter { appearance: none; min-inline-size: 0; inline-size: 10rem; min-block-size: 44px; border: 0;
  border-radius: 4px; padding: .5rem; color: var(--text); background: transparent; font: inherit; font-size: .8rem; }
.reader-share-page .av-filter::-webkit-search-cancel-button { appearance: none; }
.reader-share-page .av-tools svg { inline-size: 16px; block-size: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; }
.reader-share-page .av-pager button { appearance: none; display: grid; place-items: center; min-inline-size: 44px; min-block-size: 44px;
  border: 1px solid var(--folio-rule); border-radius: 4px; box-shadow: none; background: var(--paper); color: var(--text); cursor: pointer; }
.reader-share-page .av-pager button:disabled { opacity: .4; cursor: default; }
.reader-share-page .av-info { display: grid; color: var(--muted); font-size: .7rem; font-variant-numeric: tabular-nums; }
/* 一次淡入和响应操作的短反馈；长正文不随滚动出现，不打断阅读。 */
@media (prefers-reduced-motion: no-preference) {
  .reader-share-page .article-title { animation: share-title-enter .4s ease-out; }
  .reader-share-page .share-side details[open] > :is(ol, ul) { animation: share-index-enter .18s ease-out; }
  .reader-share-page .theme-toggle, .reader-share-page .share-side a { transition: background .18s, color .18s, border-color .18s; }
  .reader-share-page .theme-toggle::before, .reader-share-page .share-side summary::after { transition: transform .22s ease; }
}
@keyframes share-title-enter { from { opacity: .25; } }
@keyframes share-index-enter { from { opacity: .35; transform: translateX(-3px); } }
@media (max-width: 760px) {
  .reader-share-page .share-reading { grid-template-columns: minmax(0, 1fr); gap: 1.4rem; padding-block-start: 1rem; }
  /* 无脚本翻页会定位到 #documents，给吸顶栏留出标题和折叠按钮。 */
  .reader-share-page #documents { scroll-margin-block-start: 4.5rem; }
  .reader-share-page .share-reading > .share-side { position: static; grid-row: 1; max-block-size: none; overflow: visible; gap: .25rem;
    border-block-end: 1px solid var(--folio-rule); padding-block-end: .5rem; }
  .reader-share-page .share-side > :is(.blog-toc, .share-directory) :is(ul, ol) { max-block-size: 35svh; overflow: auto; }
  .reader-share-page .share-side .toc-jump:not([hidden]) { border: 1px solid var(--folio-rule); border-radius: 999px;
    box-shadow: 0 2px 12px color-mix(in srgb, var(--text) 12%, transparent); }
}
@media (prefers-reduced-motion: reduce) {
  .reader-share-page .theme-toggle, .reader-share-page .theme-toggle::before,
  .reader-share-page .share-side a, .reader-share-page .share-side summary::after { transition: none; }
}
.reader-share-page .article-title:has(+ .reading-info) { margin-block-end: .45rem; }
.reading-info,.collection-path { margin-block-end: 1.25rem; font-size: .84rem; color: var(--muted); overflow-wrap: anywhere; line-height: 1.75; }
.collection-path { margin-block-end: .6rem; font-variant-numeric: tabular-nums; }
.collection-path a,.reader-share-page .blog-neighbors a { color: inherit; text-underline-offset: .2em; }
.reader-share-page .blog-neighbors { margin-block-start: 2rem; }
.reader-share-page .blog-neighbors a { text-decoration: none; background: var(--folio-wash); box-shadow: none; overflow-wrap: anywhere; }
.reader-share-page .site-name { margin-inline-end: auto; }
.reader-share-page .share-side [hidden], .reader-share-page [data-open-index][hidden] { display: none; }
[data-lookup] { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; padding: .2rem .45rem; }
[data-lookup] input[type=search] { inline-size: 100%; min-inline-size: 0; box-sizing: border-box; min-block-size: 44px;
  background: var(--paper); border: 1px solid var(--rule); padding: .4rem .55rem; color: var(--text); font: inherit; font-size: .9rem; }
[data-lookup] label { display: flex; align-items: center; min-block-size: 44px; gap: .35em; }
[data-lookup] button,.collection-pager button { border: none; color: var(--text); background: none; text-decoration: underline; text-underline-offset: .25em; }
.collection-pager { display: flex; align-items: center; justify-content: space-evenly; gap: .15rem; }
[data-results] small { display: block; font-weight: 400; margin-block-start: .3em; }
[data-results] strong { font-size: .8rem; padding: .45rem .65rem; display: block; }
.reader-share-page .share-side .toc-jump { display: none; }
.reader-share-page .share-side dialog { margin: auto; padding: 0; inline-size: min(29rem, 94vw); max-block-size: 85dvh;
  color: var(--text); background: var(--paper); border: 1px solid var(--rule); }
.reader-share-page .share-side dialog::backdrop { background: rgb(0 0 0 / .38); }
.share-side dialog header { position: sticky; inset-block-start: 0; display: flex; background: var(--paper); z-index: 2;
  align-items: center; gap: .25rem; border-block-end: 1px solid var(--rule); padding: .35rem; }
.share-side header button { background: none; font: inherit; min-block-size: 44px; padding-inline: .65rem; border: 0; color: inherit; }
.share-side header button[aria-pressed=true] { font-weight: 700; text-decoration: underline; text-underline-offset: .4em; }
.share-side header button:last-child { margin-inline-start: auto; }
.reader-share-page .share-side dialog nav:is(.share-directory, .blog-toc) details > summary { display: none; }
.reader-share-page .share-side dialog nav { padding: .6rem; }
.reader-share-page .share-side dialog nav :is(ul,ol) { max-block-size: none; }
body:has(.share-side dialog[open]) { overflow: hidden; }
@media (min-width: 75rem) {
  .reader-share-page:has(.share-directory) { --measure: 84rem; }
  .reader-share-page .share-reading:has(.share-directory) { grid-template-columns: 16rem minmax(0, 46rem) 13rem; justify-content: center; gap: 2.3rem; }
  .reader-share-page .share-reading:has(.share-directory) > article { grid-area: 1 / 2; }
  .reader-share-page .share-reading > .share-side:has(.share-directory) { display: contents; }
  .reader-share-page .share-side:has(.share-directory) > nav { grid-area: 1 / 1; position: sticky; inset-block-start: 5.5rem;
    max-block-size: calc(100svh - 6rem); overflow: auto; scrollbar-width: thin; }
  .reader-share-page .share-side:has(.share-directory) > .blog-toc { grid-column: 3; }
}
@media (max-width: 760px) {
  .reader-share-page .site-bar { gap: .4rem; min-block-size: 3.6rem; }
  .reader-share-page .share-reading > .share-side:has(dialog) { display: contents; }
  .reader-share-page .article-wrap { padding-block-start: 1.3rem; }
}
`.trim();

// 在 readingScript 的闭包中执行，共用位置记录与清除动作，不把解锁凭据暴露给脚本。
export const shareReaderScript = String.raw`
  const side = document.querySelector('.share-side'), tree = side?.querySelector('.share-directory');
  const toc = side?.querySelector('.blog-toc'), narrow = matchMedia('(max-width: 760px)');
  const docLink = id => location.pathname + '?doc=' + encodeURIComponent(id);
  let stale = false;
  function invalidate() {
    if (stale) return;
    stale = true; clear(); document.body.replaceChildren(); location.reload();
  }
  async function lookup(filter, signal) {
    const response = await fetch(location.pathname + '/contents', {method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({documentId:data.doc,...filter}), signal, cache:'no-store'});
    if ([401,403,404,410].includes(response.status)) return invalidate();
    if (!response.ok) throw Error('lookup');
    const result = await response.json();
    if (result.seq !== Number(data.seq) || result.mode && result.mode !== data.mode) {
      canSave = false; document.body.replaceChildren(); location.reload(); return;
    }
    return result;
  }
  // 后退缓存与后台恢复须重新验证。断网时隐藏旧内容，保留重新加载的入口。
  async function check(){
    document.body.style.visibility='hidden';
    try { if (await lookup({check:true})) document.body.style.visibility=''; }
    catch { document.body.replaceChildren(); document.body.style.visibility='';
      offerReload(); }
  }
  function offerReload() {
    const retry=document.createElement('button'); retry.className='reading-trigger'; retry.textContent='无法核实阅读权限，重新打开';
    retry.onclick=()=>location.reload(); document.body.append(retry);
  }
  addEventListener('pagehide',()=>{ document.body.style.visibility='hidden'; });
  addEventListener('pageshow',event=>{ if(event.persisted) check(); });
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden) check(); });
  addEventListener('online',check);
  addEventListener('reading-denied',invalidate);
  if (data.end) {
    const end = Number(data.end);
    function expire(){ const ms = end - Date.now(); if(ms <= 0) invalidate(); else setTimeout(expire,Math.min(ms,2147483647)); }
    expire();
  }
  if (!side) return;
  const open = document.createElement('button'); open.type='button'; open.className='reading-trigger';
  open.dataset.openIndex=''; open.textContent='目录'; trigger.before(open);
  const dialog = document.createElement('dialog'); dialog.setAttribute('aria-label','阅读目录');
  const tabs = document.createElement('header'); dialog.append(tabs);
  const panels = [tree,toc].filter(Boolean);
  function button(label,action) { const el=document.createElement('button'); el.type='button'; el.textContent=label; el.onclick=action; return el; }
  function show(nav){
    panels.forEach((panel,index)=>{
      panel.hidden = panel !== nav; tabs.children[index].setAttribute('aria-pressed',String(!panel.hidden));
      if(!panel.hidden) panel.querySelector('details').open=true;
    });
    dialog.scrollTop=0;
  }
  for (const nav of panels) tabs.append(button(nav===tree?'全部文档 · '+data.collection:'本文目录',()=>show(nav)));
  tabs.append(button('关闭',()=>dialog.close()));
  dialog.onclose=()=>open.focus({preventScroll:true});
  function reveal(nav) {
    nav.querySelector('details').open=true;
    if (dialog.isConnected) { show(nav); dialog.showModal(); }
    else nav.scrollIntoView({block:'nearest'});
  }
  open.onclick=()=>reveal(tree || toc);
  toc?.addEventListener('click',event=>{ if(dialog.open && event.target.closest('a')) dialog.close(); },true);
  function layout() {
    const mobile=narrow.matches && typeof dialog.showModal==='function';
    open.hidden=!mobile;
    if (dialog.open) dialog.close();
    if (mobile) side.append(dialog); else dialog.remove();
    for(const nav of panels) { (mobile ? dialog : side).append(nav); nav.hidden=false; nav.querySelector('details').open=true; }
  }
  layout(); narrow.addEventListener?.('change',layout);
  if (!tree) return;
  const tools=tree.querySelector('[data-lookup]'), results=tree.querySelector('[data-results]');
  const search=tools.querySelector('[type=search]'), titles=tools.querySelector('[type=checkbox]');
  tools.hidden=false; results.setAttribute('aria-live','polite');
  let changes=false, request, delay;
  function render(page,offset){
    const list=document.createElement('ul'), pager=document.createElement('div');
    pager.className='collection-pager';
    let group='';
    for (const item of page.items) {
      const li=document.createElement('li'), link=document.createElement('a');
      if (group!==item.change && item.change) {
        group=item.change; const label=document.createElement('strong'); label.textContent=group==='added'?'新增':'已修订'; li.append(label);
      }
      link.textContent=item.title; link.href=docLink(item.documentId)+(item.anchor?'#'+encodeURIComponent(item.anchor):'');
      if (!changes && !search.value.trim()) link.className='share-depth-'+item.depth;
      if(item.documentId===data.doc) link.setAttribute('aria-current','page');
      if(item.snippet){
        const s=document.createElement('small'), q=search.value.trim(), at=item.snippet.toLowerCase().indexOf(q.toLowerCase());
        if(at<0 || !q) s.textContent=item.snippet;
        else { const match=document.createElement('mark'); match.textContent=item.snippet.slice(at,at+q.length);
          s.append(item.snippet.slice(0,at),match,item.snippet.slice(at+q.length)); }
        link.append(s);
      }
      li.append(link); list.append(li);
    }
    if(offset>0) pager.append(button('上一页',()=>load(Math.max(0,offset-20))));
    if(page.more || offset) pager.append('第 '+(Math.floor(offset/20)+1)+' 页');
    if(page.more) pager.append(button('下一页',()=>load(offset+20)));
    results.replaceChildren(page.items.length?list:'没有找到文档',pager);
    if(dialog.open) dialog.scrollTop=0; else { tree.scrollTop=0; side.scrollTop=0; }
  }
  async function load(offset=0) {
    request?.abort(); clearTimeout(delay);
    const controller = request = new AbortController();
    results.textContent='正在查找…';
    try {
      const page=await lookup(changes ? {since:last?.seq,offset} : {query:search.value.trim(),titlesOnly:titles.checked,offset},controller.signal);
      if (page && !controller.signal.aborted) render(page,offset);
    } catch { if (!controller.signal.aborted) results.replaceChildren('查找失败，请稍后重试。',button('重试',()=>load(offset))); }
  }
  search.oninput=()=>{ changes=false; request?.abort(); clearTimeout(delay); delay=setTimeout(()=>load(),200); };
  search.onkeydown=e=>{ if(e.key==='Enter' && !e.isComposing) load(); };
  titles.onchange=()=>{ changes=false; load(); };
  tools.querySelector('[data-clear]').onclick=()=>{ changes=false; search.value=''; titles.checked=false; load(Number(tree.dataset.currentOffset)); search.focus(); };
  results.onclick=event=>{ const link=event.target.closest('[data-offset]'); if(link){event.preventDefault();load(Number(link.dataset.offset));} };
  if (last && !anchor && (last.seq<Number(data.seq) || last.doc!==data.doc && !location.search)) {
    lookup({since:last.seq,resume:last.doc}).then(page=>{
      if (!page || !last) return;
      if (page.resume && last.doc!==data.doc && !location.search) offer('继续阅读 · '+page.resume.title,docLink(last.doc)+'#resume');
      if (page.items.length) offer('上次之后有 '+page.items.length+(page.more?'+':'')+' 篇变动').onclick=()=>{
        search.value=''; changes=true; request?.abort(); clearTimeout(delay); render(page,0); reveal(tree);
      };
    }).catch(()=>{});
  }
`;
