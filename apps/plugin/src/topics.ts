import type { TopicDraft, TopicTarget } from '@siyuan-publish/shared';
import { pager, toggle, type Panel } from './management.js';
import { action, element } from './review-panel.js';
import type { PublishSite } from './site.js';

type Index = Awaited<ReturnType<PublishSite['topics']>>;
type Editor = Awaited<ReturnType<PublishSite['editTopic']>>;
type Article = Editor['articles'][number];
type Share = Awaited<ReturnType<PublishSite['recommendations']>>['shares'][number];

function searchBox(label: string, submit: string, find: (query: string) => void) {
  const form = element('form', 'syp-center-search');
  const field = element('input', 'b3-text-field');
  field.type = 'search'; field.placeholder = label; field.maxLength = 100;
  field.setAttribute('aria-label', label);
  const button = element('button', 'b3-button b3-button--outline', submit);
  button.type = 'submit';
  form.append(field, button);
  form.onsubmit = event => { event.preventDefault(); find(field.value.trim()); };
  return form;
}

function row(name: string, info: string, ...actions: HTMLButtonElement[]) {
  const box = element('div', 'syp-topic-row');
  const label = element('div', 'syp-review-label');
  label.append(element('strong', '', name), element('span', 'syp-record-meta', info));
  const controls = element('div', 'syp-record-actions');
  controls.append(...actions);
  box.append(label, controls);
  return box;
}

// 两处选文都以公开目录为准，批量加入仅在编排时出现，翻页只取当前页。
function candidates(panel: Panel, index: Index, pick: (items: Article[]) => void, selected?: () => Set<string>) {
  const { t, site, token, run, active } = panel;
  const view = element('section', 'syp-center-content');
  const root = element('select', 'b3-select');
  root.setAttribute('aria-label', t('topicSource'));
  root.append(new Option(t('topicAll'), ''));
  for (const entry of index.roots) root.append(new Option(entry.title, entry.id));
  const results = element('div', 'syp-center-list');
  const controls = element('div', 'syp-center-tools');
  let generation = 0, term = '';
  function load(offset = 0) {
    const request = ++generation;
    results.replaceChildren(element('p','',t('centerBusy')));
    controls.replaceChildren();
    run(async () => {
      const { articles, count } = await site.topicArticles(token, root.value, term, offset);
      if (!active() || request !== generation || !view.isConnected) return;
      results.replaceChildren();
      for (const article of articles) {
        const button = action(t('topicSelect'), () => pick([article]));
        button.dataset.candidate = article.id;
        results.append(row(article.title, '/blog/' + article.alias, button));
      }
      if (!articles.length) results.append(element('p','syp-record-meta',t('topicNone')));
      if (selected && count) {
        const all = action(t('topicAddAll',{ count }), () => run(async () => {
          if (count > 10000) { panel.notice(t('topicTooMany')); return; }
          const group = count === articles.length ? articles : (await site.topicArticles(token, root.value, term, 0, true)).articles;
          if (request === generation && group.length !== count) { load(); panel.notice(t('centerStale')); return; }
          if (request === generation && active() && view.isConnected) pick(group);
        }, all));
        controls.append(all);
      }
      controls.append(pager(t,offset,20,offset+articles.length<count,load));
      mark();
    });
  }
  function mark() {
    const chosen = selected?.();
    for (const button of results.querySelectorAll<HTMLButtonElement>('[data-candidate]')) {
      button.disabled = !!chosen?.has(button.dataset.candidate!);
      button.textContent = t(button.disabled ? 'topicIncluded' : 'topicSelect');
    }
  }
  root.onchange = () => load();
  view.append(root, searchBox(t('topicQuery'),t('centerSearch'), query => { term = query; load(); }), controls, results);
  return { view, load, mark };
}

export function showTopics(panel: Panel, mobile: boolean) {
  const { t, root, site, token, active, run, notice } = panel;
  let index: Index;
  function overview(message = '') {
    run(async () => {
      const data = await site.topics(token);
      if (!active()) return;
      index = data;
      const tools = element('div','syp-center-tools');
      if (!mobile) tools.append(action(t('topicNew'), () => edit(), true));
      tools.append(action(t('topicLink'), () => links(false)), action(t('refreshRecords'), () => overview()));
      if (data.invalidLinks) tools.append(action(t('topicRepair',{ count: data.invalidLinks }), () => links(true)));
      const list = element('div','syp-center-list');
      for (const item of data.topics) {
        const buttons: HTMLButtonElement[] = [];
        if (!mobile) {
          const open = action(t('topicEdit'), () => run(async () => {
            const state = await site.editTopic(token,item.id);
            if (active() && list.isConnected) edit(state);
          },open));
          buttons.push(open);
          const hide = action(t('topicHide'), () => run(async () => {
            if (!await panel.confirm(t('topicHideConfirm',{ name: item.published! })) || !active()) return;
            await site.publishTopic(token,item.id,item.version,null);
            overview();
          },hide));
          if (item.published) buttons.push(hide);
        }
        const status = [item.published ? t('topicOnline',{ count: item.count }) : t('topicHidden'),
          item.published && item.changed && t('topicPending'), item.missing > 0 && t('topicMissing',{ count: item.missing })];
        list.append(row(item.title,status.filter(Boolean).join(' · '),...buttons));
      }
      if (!data.topics.length) list.append(element('p','syp-record-meta',t('topicEmpty')));
      root.replaceChildren(tools, list);
      if (mobile) root.append(element('p','syp-record-meta',t('topicDesktopOnly')));
      notice(message);
    });
  }

  function edit(state?: Editor) {
    notice('');
    const draft: TopicDraft = state ? structuredClone(state.draft) : { title: '', order: index.topics.length, members: [], start: null };
    const articles = new Map(state?.articles.map(entry => [entry.id,entry]));
    const title = element('input','b3-text-field');
    title.placeholder = t('topicTitle'); title.value = draft.title; title.maxLength = 100;
    title.setAttribute('aria-label', title.placeholder);
    const order = element('input','b3-text-field');
    order.type = 'number'; order.min = '0'; order.max = '9999'; order.value = String(draft.order);
    const rank = element('label','syp-topic-rank',t('topicOrder'));
    rank.append(order);
    const header = element('div','syp-center-search');
    header.append(title,rank);
    const selected = element('div','syp-center-list');
    const count = element('strong');
    const chosen = element('section','syp-center-detail');
    let offset = 0;
    const pages = element('div');
    chosen.append(count,pages,selected);
    const picker = candidates(panel,index, items => {
      const ids = new Set(draft.members);
      for (const item of items) ids.add(item.id);
      if (ids.size > 10000) { notice(t('topicTooMany')); return; }
      for (const item of items) articles.set(item.id,item);
      draft.members = [...ids];
      render();
    }, () => new Set(draft.members));
    const columns = element('div','syp-center-columns syp-topic-editor');
    columns.append(picker.view,chosen);
    const read = () => { draft.title = title.value.trim(); draft.order = order.valueAsNumber; };
    const original = JSON.stringify(draft);
    const back = action(t('topicBack'), async () => {
      read();
      if (original === JSON.stringify(draft) || await panel.confirm(t('topicUnsaved'))) overview();
    });
    function persist(preview: boolean) {
      read();
      if (!draft.title || !order.value || !order.checkValidity()) { notice(t('topicInvalid')); return; }
      if (preview && !draft.members.some(id => articles.has(id))) { notice(t('topicNoPreview')); return; }
      run(async () => {
        // 保存期间不能继续改动本地顺序，否则新响应会悄悄覆盖后续操作。
        root.inert = true;
        try {
          const saved = await site.editTopic(token,state?.id ?? null,{ version: state?.version ?? 0, draft });
          if (!active()) return;
          state = saved;
          if (preview) await previewTopic(saved);
          else { edit(saved); notice(t('topicSaved')); }
        } finally { root.inert = false; }
      });
    }
    const bottom = element('div','syp-center-tools');
    bottom.append(back,action(t('topicSave'), () => persist(false)),action(t('topicPreview'), () => persist(true),true));
    root.replaceChildren(header,element('span','syp-record-meta',t('topicOrderHint')),columns,bottom);
    function render(focus?: number, slot = 0) {
      count.textContent = t('topicSelected',{ count: draft.members.length });
      picker.mark();
      const visible = draft.members.find(id => articles.has(id));
      if (!draft.start || !draft.members.includes(draft.start)) draft.start = visible ?? null;
      selected.replaceChildren();
      if (!draft.members.length) selected.append(element('p','syp-record-meta',t('topicPick')));
      // 万篇目录也只创建一页按钮。跨页移动后焦点跟着原文章走。
      offset = Math.floor(Math.max(0, focus ?? Math.min(offset,draft.members.length-1))/20)*20;
      pages.replaceChildren(pager(t,offset,20,offset+20<draft.members.length, next => { offset = next; selected.scrollTop = 0; render(); }));
      pages.hidden = draft.members.length <= 20;
      for (let i = offset; i < Math.min(offset+20,draft.members.length); i++) {
        const id = draft.members[i]!;
        const item = articles.get(id);
        const move = (step: number) => {
          draft.members.splice(i,1); draft.members.splice(i+step,0,id);
          render(i+step, step<0 ? 1 : 2);
        };
        const first = toggle(t(id === draft.start ? 'topicFirst' : 'topicStart'), id === draft.start, () => { draft.start = id; render(i); });
        first.disabled = !item;
        const up = action('↑', () => move(-1)), down = action('↓', () => move(1));
        up.title = t('topicEarlier'); down.title = t('topicLater');
        up.setAttribute('aria-label',up.title); down.setAttribute('aria-label',down.title);
        up.disabled = i === 0; down.disabled = i === draft.members.length-1;
        const remove = action(t('topicRemove'), () => { draft.members.splice(i,1); render(Math.min(i,draft.members.length-1),3); });
        selected.append(row((i+1) + '. ' + (item?.title ?? t('centerUnavailable')),item ? '/blog/'+item.alias : '',first,up,down,remove));
      }
      if (focus !== undefined && focus >= 0) {
        const buttons = selected.children[focus-offset]?.querySelectorAll('button');
        (buttons?.[slot]?.disabled ? buttons[0] : buttons?.[slot])?.focus({ preventScroll: true });
        selected.children[focus-offset]?.scrollIntoView({ block: 'nearest' });
      }
    }
    render(); picker.load();
    if (!state) title.focus();
  }

  async function previewTopic(state: Editor) {
    const result = await site.previewTopic(token,state.id);
    if (!active()) return;
    const frame = element('iframe','syp-topic-preview');
    frame.setAttribute('sandbox',''); frame.referrerPolicy = 'no-referrer';
    const controls = element('div','syp-center-tools');
    const container = element('div','syp-topic-viewport');
    container.append(frame);
    let home = false, narrow = true;
    function display() {
      controls.replaceChildren(toggle(t('topicPage'),!home, () => { home=false; display(); }),
        toggle(t('topicHome'),home, () => { home=true; display(); }),
        toggle(t('topicPhone'),narrow, () => { narrow=true; display(); }),
        toggle(t('topicWide'),!narrow, () => { narrow=false; display(); }));
      frame.title = t(home ? 'topicHome' : 'topicPage');
      const width = narrow ? 390 : 1100;
      const zoom = Math.min(1, container.clientWidth / width);
      frame.style.width = width + 'px';
      frame.style.zoom = String(zoom);
      frame.style.height = Math.floor(container.clientHeight / zoom) + 'px';
      // 使用同一份站点布局，禁止脚本、外部资源、跳转和统计。解析模板不会主动请求其中的图片。
      const template = element('template');
      template.innerHTML = home ? result.home : result.page;
      template.content.querySelectorAll('script,meta,link,base,iframe,object,embed').forEach(el => el.remove());
      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <body inert class="blog-page blog-${home ? 'home' : 'topics'}-page">${template.innerHTML}<style>* { animation: none !important }</style></body>`;
    }
    const publish = action(t('topicPublish'), () => run(async () => {
      await site.publishTopic(token,state.id,state.version,result.proof);
      if (active()) overview(t('topicDone',{ name: state.draft.title }));
    },publish),true);
    const actions = element('div','syp-center-tools');
    actions.append(action(t('topicBackEdit'), () => edit(state)),publish);
    root.replaceChildren(controls,container,element('span','syp-record-meta',t('reviewStatic')),actions);
    display();
  }

  function links(invalid: boolean) {
    const tools = element('div','syp-center-tools');
    const list = element('div','syp-center-list');
    const pages = element('div');
    const chooser = element('section','syp-center-detail');
    const columns = element('div','syp-center-columns');
    columns.append(list,chooser);
    let term = '', generation = 0;
    function load(offset = 0, focus?: string, message = '') {
      const request = ++generation;
      chooser.replaceChildren();
      tools.replaceChildren(action(t('topicBack'), () => overview()),
        toggle(t('topicLinkAll'),!invalid, () => { invalid=false; load(); }),
        toggle(t('topicLinkBroken'),invalid, () => { invalid=true; load(); }));
      run(async () => {
        const { shares, hasMore } = await site.recommendations(token,term,offset,invalid);
        if (request !== generation || !active() || !list.isConnected) return;
        const scroll = focus ? list.scrollTop : 0;
        list.replaceChildren();
        pages.replaceChildren(pager(t,offset,20,hasMore,load));
        if (!shares.length) list.append(element('p','syp-record-meta',t('centerNoResults')));
        const select = (share: Share, selected: HTMLElement) => {
          for (const entry of list.children) entry.setAttribute('aria-pressed',String(entry === selected));
          const name = share.remark || share.title;
          const heading = element('strong','',t('topicChoose',{ name }));
          const targets = element('div','syp-center-list');
          const tabs = element('div','syp-center-tools');
          const change = (target: TopicTarget, label: string) => run(async () => {
            if (!await panel.confirm(t('topicLinkConfirm',{ name, target: label })) || !active() || !heading.isConnected) return;
            await site.recommend(token,share.id,share.target,target);
            if (heading.isConnected) load(offset,share.id,t('topicLinkDone'));
          });
          function targetList(posts: boolean) {
            tabs.replaceChildren(toggle(t('centerTopics'),!posts, () => targetList(false)),toggle(t('topicPosts'),posts, () => targetList(true)));
            if (share.target) tabs.append(action(t('topicLinkRemove'), () => change(null,t('topicLinkOff'))));
            targets.replaceChildren();
            if (posts) {
              const picker = candidates(panel,index, ([item]) => { if (item) change({ kind: 'post', id: item.id }, item.title); });
              targets.append(picker.view); picker.load();
            } else {
              for (const item of index.topics) if (item.published && item.count) {
                const name = item.published;
                targets.append(row(name,t('topicOnline',{ count: item.count }),action(t('topicSelect'), () => change({ kind: 'topic', id: item.id },name))));
              }
              if (!targets.childElementCount) targets.append(element('span','syp-record-meta',t('topicNoLive')));
            }
          }
          chooser.replaceChildren(heading,tabs,targets);
          targetList(share.target?.kind === 'post');
        };
        for (const share of shares) {
          const button = element('button','syp-center-entry');
          const access = t(({ password: 'centerProtected', link: 'centerLink', public: 'centerPublic' } as const)[share.visibility]);
          button.append(element('strong','',[share.remark,share.title].filter(Boolean).join(' · ')),
            element('span','syp-record-meta',access+' · '+t('topicIdSuffix',{ id: share.id.slice(-8) })),
            element('span','syp-record-meta',share.name ?? t(share.target ? 'topicUnavailable' : 'topicLinkOff')));
          button.onclick = () => select(share,button);
          list.append(button);
          if (share.id === focus) select(share,button);
        }
        list.scrollTop = scroll;
        notice(message);
      });
    }
    root.replaceChildren(tools,element('span','syp-record-meta',t('topicLinkNote')),
      searchBox(t('centerFindPage'),t('centerSearch'), value => { term = value; load(); }),columns,pages);
    load();
  }
  overview();
}
