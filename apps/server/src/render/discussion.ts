export type Discussion = { publicationId: string; seq: number; documentId?: string; email: boolean };

// 不把留言、邮箱或访问凭据写进首屏。表单只在脚本可用时显示，避免无脚本时误把内容提交到地址栏。
export function discussionPanel(options: Discussion) {
  return `<details class="discussion" id="discussion" hidden data-publication="${options.publicationId}" data-version="${options.seq}"
    ${options.documentId ? `data-member="${options.documentId}"` : ''}>
    <summary>本篇留言</summary>
    <div data-thread></div><button type="button" data-more hidden>更多留言</button>
    <details data-legacy hidden><summary>资料集留言</summary><div data-thread></div>
      <button type="button" data-more hidden>更多资料集留言</button></details>
    <form method="post" autocomplete="off">
      <div class="identity"><label>昵称<input name="nickname" required maxlength="50"></label>
        ${options.email ? '<label>通知邮箱（选填）<input name="email" type="email" maxlength="254"></label>' : ''}</div>
      ${options.email ? '<small>填写邮箱即同意接收审核和回复通知，可随时退订。</small>' : ''}
      <input hidden tabindex="-1" name="website" autocomplete="off">
      <label>留言<textarea name="body" rows="4" required maxlength="2000" placeholder="写下你的问题或想法"></textarea></label>
      <div class="submit-comment"><button type="submit">提交留言</button><span role="status">审核通过后，本篇读者可见。</span></div>
    </form>
  </details>`;
}

export const discussionStyles = `
.discussion { scroll-margin-block-start: 6rem; margin-block: 2rem; padding-block-start: 1rem; font-size: .95rem;
  color: var(--text); max-inline-size: 47rem; min-inline-size: 0; grid-column: 1; overflow-wrap: anywhere; }
.discussion summary { font-size: 1.1rem; font-weight: 600; min-block-size: 2.75rem; cursor: pointer; line-height: 2.75rem; }
.discussion [data-legacy] summary { color: var(--muted); font-size: .95rem; }
.discussion form, .discussion section { display: grid; gap: .8rem; padding-block: 1.1rem; border-block-start: 1px solid var(--rule); }
.discussion [data-thread]:empty { display: none; }
.discussion [data-thread] { margin-block: .5rem 1rem; }
.discussion p { white-space: pre-wrap; margin: 0; line-height: 1.75; }
.discussion .response { margin-inline-start: 1.25rem; border: 0; border-inline-start: 2px solid var(--rule); padding: .65rem 1rem; margin-block-end: .9rem; }
.discussion .identity { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(14rem,100%), 1fr)); gap: 1rem; }
.discussion label { display: grid; gap: .4rem; min-inline-size: 0; }
.discussion :is(input,textarea,button) { box-sizing: border-box; color: inherit; border: 1px solid var(--rule); font: inherit;
  min-inline-size: 0; min-block-size: 2.75rem; border-radius: .25rem; padding: .55rem .7rem; background: var(--paper); }
.discussion :is(input,textarea) { inline-size: 100%; font-size: 1rem; resize: vertical; }
.discussion button { padding-inline: 1rem; cursor: pointer; }
.discussion button[type=submit] { color: var(--paper); background: var(--text); border-color: var(--text); }
.discussion button:disabled { opacity: .65; cursor: wait; }
.discussion :is(small,[role=status]) { color: var(--muted); line-height: 1.6; font-size: .85rem; }
.discussion .submit-comment { display:flex; flex-wrap: wrap; align-items:center; gap: .7rem; }
.discussion .author { color: var(--cover); margin-inline-end: .45rem; }
`;

export const discussionScript = String.raw`(function(){
  const box = document.querySelector('details.discussion[data-publication]');
  if (!box) return;
  const {publication:publicationId, member:documentId, version} = box.dataset;
  const endpoint = documentId ? location.pathname + '/comments' : '/api/comments';
  const source = documentId ? {publicationId, documentId} : {publicationId};
  const form = box.querySelector('form'), status = form.querySelector('[role=status]');
  const legacy = box.querySelector('[data-legacy]');
  function node(tag, text, style){
    const el = document.createElement(tag); el.textContent = text;
    if (style) el.className = style;
    return el;
  }
  async function request(url, init) {
    const response = await fetch(url, {cache:'no-store',referrerPolicy:'no-referrer',...init});
    if ([401,403,404,410].includes(response.status)) {
      if (documentId) dispatchEvent(new Event('reading-denied'));
      else { document.body.replaceChildren(); location.reload(); }
      throw Error('unavailable');
    }
    if (!response.ok) throw Error(String(response.status));
    return (await response.json()).data;
  }
  function thread(container) {
    const list = container.querySelector('[data-thread]'), more = container.querySelector('[data-more]');
    const roots = new Map();
    let offset = 0, generation = 0;
    async function load() {
      const id = ++generation;
      more.disabled = true;
      if (!offset) list.textContent = '正在读取留言…';
      try {
        const args = new URLSearchParams({...source, reader:'1',offset:String(offset)});
        if (container === legacy) args.set('legacy','1');
        const data = await request(endpoint + '?' + args);
        if (id !== generation) return;
        if (!offset) list.replaceChildren();
        if (container === box) legacy.hidden = !data.hasLegacy;
        for (const row of data.comments) {
          const item = document.createElement('section'), head = document.createElement('div');
          if (row.isAuthor) head.append(node('strong','作者','author'));
          else head.append(node('small','访客 · '));
          head.append(node('b',row.nickname), node('small','　' + new Date(row.createdAt).toLocaleDateString() + (row.seq ? ' · 第 ' + row.seq + ' 版' : '')));
          item.append(head,node('p',row.body));
          if (row.parentId) item.className = 'response'; else roots.set(row.id,item);
          (roots.get(row.parentId) || list).append(item);
        }
        offset += data.comments.length;
        if (!offset) list.textContent = '还没有公开留言。';
        more.hidden = !data.hasMore; more.textContent = '更多留言';
      } catch {
        if (id !== generation) return;
        if (!offset) list.textContent = '暂时无法读取留言。';
        more.hidden = false; more.textContent = '重试读取';
      } finally { if (id === generation) more.disabled = false; }
    }
    more.onclick = load;
    function reset() {
      generation++; roots.clear(); offset = 0; list.replaceChildren(); more.hidden = true;
      if (container.open && !document.hidden) load();
    }
    container.ontoggle = reset;
    document.addEventListener('visibilitychange',reset);
    addEventListener('pageshow',e=>{if(e.persisted)reset()});
  }
  thread(box); thread(legacy);
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button'); if (button.disabled) return;
    const fields = Object.fromEntries(new FormData(form));
    if (!fields.email) delete fields.email;
    if (!fields.nickname.trim() || !fields.body.trim()) {status.textContent='请填写昵称和留言内容。'; return;}
    button.disabled = true; status.textContent = '正在提交…';
    try {
      await request(endpoint, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...source,...fields,seq:Number(version)})});
      if (form.elements.body.value === fields.body) form.elements.body.value = '';
      status.textContent = '已提交，等待审核。';
    } catch (error) {
      status.textContent = error.message === '409' ? '原文已变化，请先复制输入，再刷新核对。' : error.message === '429' ? '提交太频繁，请稍后再试。' : '提交未确认，已保留输入，请检查后重试。';
    } finally {button.disabled=false;}
  };
  box.hidden = false;
  if (location.hash === '#discussion') { box.open = true; box.scrollIntoView(); }
})();`;
