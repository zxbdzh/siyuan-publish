import { escapeHtml } from './article-page.js';

/** 关系图页的节点来源：最近更新的公开文章，用于无 JS 时的文字降级。 */
export type GraphListEntry = { title: string; url: string };

export type GraphSectionOptions = {
  /** 数据端点；缺省是全站首屏。文章页传入只含本篇及其邻居的局部端点。 */
  src?: string;
  /** 紧凑变体：画布更矮，不渲染文字列表和「加载更多」，用于文章页局部图。 */
  compact?: boolean;
  /** 局部图的小标题；紧凑变体必填。 */
  heading?: string;
};

const maxRecent = 50;

/**
 * 全站关系图主体。canvas 舞台默认隐藏，由脚本在能跑起来时打开；
 * 全站变体的文字列表由服务端渲染，脚本失败或禁用时它就是可用的降级内容（AC7）。
 * 文章页的紧凑变体不渲染列表：下方的「引用这篇文章」本身就是降级内容（AC8）。
 */
export function graphSection(entries: readonly GraphListEntry[], nonce: string,
  options: GraphSectionOptions = {}): string {
  const { src, compact = false, heading } = options;
  const list = entries.map(({ title, url }) =>
    `<li><a href="${escapeHtml(url)}">${escapeHtml(title)}</a></li>`).join('');
  const stage = `<div class="graph-stage${compact ? ' graph-stage-compact' : ''}" data-graph-stage${src ? ` data-graph-src="${escapeHtml(src)}"` : ''} hidden>
    <canvas data-graph-canvas aria-label="文章引用关系图"></canvas>
    <p class="graph-hint" data-graph-status role="status">正在加载关系图…</p>${compact ? '' : '\n    <button class="graph-more" type="button" data-graph-more hidden>加载更多文章</button>'}
  </div>`;
  return `<section class="blog-section graph-panel${compact ? ' graph-panel-compact' : ''}" data-graph>
  ${heading ? `<h2 class="graph-heading">${escapeHtml(heading)}</h2>` : ''}${compact ? '' : `
  <p class="graph-lead">节点是文章，连线是文中引用。滚轮或双指缩放，拖动移动节点，点击进入文章。</p>`}
  ${stage}${compact ? `<noscript><style>.graph-panel-compact > .graph-heading { display: none; }</style></noscript>` : `
  <noscript><p class="graph-fallback">关系图需要 JavaScript，下面是最近更新的文章。</p></noscript>
  <ul class="graph-list" data-graph-list>${list || '<li>还没有公开的文章。</li>'}</ul>`}
  <script nonce="${escapeHtml(nonce)}">${graphScript}</script>
</section>`;
}

export const graphStyles = `
.graph-lead { margin: 0 0 1rem; color: var(--b3-theme-on-surface, inherit); font-size: .9rem; }
.graph-stage { position: relative; border: 1px solid var(--b3-border-color, #d0d7de); border-radius: 10px;
  background: var(--b3-theme-background, Canvas); overflow: hidden; }
.graph-stage canvas { display: block; inline-size: 100%; block-size: clamp(22rem, 60vh, 38rem); touch-action: none;
  cursor: grab; }
/* 文章页的局部图只用来看清本篇与谁相连，不需要占满一屏。 */
.graph-stage-compact canvas { block-size: clamp(13rem, 34vh, 20rem); }
/* 标题沿用 .blog-section > h2 的公共样式，这里只负责和上下文拉开距离。 */
.graph-panel-compact { margin-block: 1.75rem; }
.graph-stage canvas:active { cursor: grabbing; }
.graph-hint { position: absolute; inset-block-end: .6rem; inset-inline-start: .7rem; margin: 0;
  font-size: .78rem; color: var(--b3-theme-on-surface, inherit); opacity: .75; pointer-events: none; }
.graph-more { position: absolute; inset-block-start: .6rem; inset-inline-end: .6rem; border: 1px solid var(--b3-border-color, #d0d7de);
  border-radius: 6px; background: var(--b3-theme-surface, #f5f5f5); color: inherit; font: inherit; font-size: .8rem;
  padding: .3rem .6rem; cursor: pointer; }
.graph-more:hover { border-color: var(--b3-theme-primary, #3574f0); }
.graph-tip { position: absolute; z-index: 2; max-inline-size: 16rem; padding: .2rem .5rem; border-radius: 6px;
  border: 1px solid var(--b3-border-color, #d0d7de); background: var(--b3-theme-surface, #f5f5f5);
  font-size: .78rem; line-height: 1.4; pointer-events: none; transform: translate(-50%, -140%); }
.graph-fallback { margin: 0 0 .75rem; color: var(--b3-theme-on-surface, inherit); }
.graph-list { margin: 1rem 0 0; padding: 0; list-style: none; display: grid; gap: .35rem;
  grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); font-size: .9rem; }
/* display:grid 会盖掉 hidden 的默认样式，脚本收起列表时必须显式声明。 */
.graph-list[hidden] { display: none; }
.graph-list li { min-inline-size: 0; overflow-wrap: anywhere; }
`;

/**
 * 力导向渲染脚本。数据只从 /api/graph 取，节点上限由端点保证；
 * 首屏画最近 20 篇及其一跳邻居，更早的文章由「加载更多」再次请求（R7）。
 */
export const graphScript = `(function(){
  var stage=document.querySelector('[data-graph-stage]');
  if(!stage||!window.fetch||!window.requestAnimationFrame) return;
  // 文章页给的是局部端点（本篇及其一跳邻居），只有这一张图，没有分页。
  var src=stage.getAttribute('data-graph-src');
  var panel=stage.closest('[data-graph]');
  var canvas=stage.querySelector('canvas'), ctx=canvas.getContext('2d');
  var list=document.querySelector('[data-graph-list]');
  var statusEl=stage.querySelector('[data-graph-status]');
  var more=stage.querySelector('[data-graph-more]');
  var nodes=[],links=[],index={},W=0,H=0,scale=1,ox=0,oy=0;
  var hover=null,drag=null,pan=null,pinch=0,moved=false,tip=null,colors=null,frame=0,recent=20;
  // 图能跑起来才隐藏文字列表；脚本不执行时列表就是降级内容。
  stage.hidden=false;
  if(list) list.hidden=true;

  function palette(){
    var s=getComputedStyle(document.body);
    var read=function(n,f){var v=s.getPropertyValue(n).trim();return v||f;};
    colors={line:read('--b3-border-color','#d0d7de'),dot:read('--b3-theme-primary','#3574f0'),
      text:read('--b3-theme-on-background','#1f2328'),bg:read('--b3-theme-background','#fff'),
      font:s.fontFamily||'sans-serif'};
  }
  function resize(){
    var dpr=Math.min(window.devicePixelRatio||1,2);
    var prevW=W,prevH=H;
    W=canvas.clientWidth||stage.clientWidth||320; H=canvas.clientHeight||360;
    canvas.width=Math.round(W*dpr); canvas.height=Math.round(H*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0);
    if(prevW&&prevH&&nodes.length){
      // 手机地址栏收放会让高度小幅变化，这时只按比例挪动，重新布局会让图当场抖一下。
      var sx=W/prevW,sy=H/prevH;
      if(Math.abs(sx-1)<0.25&&Math.abs(sy-1)<0.25){
        for(var i=0;i<nodes.length;i++){ nodes[i].x*=sx; nodes[i].y*=sy; }
      }else{
        reheat(Math.min(W,H)*0.06);
      }
    }
    draw();
  }
  function screen(e){
    var r=canvas.getBoundingClientRect();
    return {x:(e.clientX-r.left-ox)/scale, y:(e.clientY-r.top-oy)/scale};
  }
  function hit(p){
    var best=null,bestD=1e9,r;
    for(var i=0;i<nodes.length;i++){
      var n=nodes[i],r=radius(n),dx=n.x-p.x,dy=n.y-p.y,d=dx*dx+dy*dy;
      // 命中区比可视圆稍大，手指也点得中。
      if(d<Math.max(r*r,144)&&d<bestD){bestD=d;best=n;}
    }
    return best;
  }
  function radius(n){return 5+Math.min(n.deg,10)*0.9;}
  function label(n){return n.title.length>12?n.title.slice(0,12)+'…':n.title;}
  // 节点少时标题直接画在节点旁，悬停提示就让位，避免同一个标题显示两遍。
  function showLabels(){return nodes.length<=40;}

  function add(data){
    var added=0;
    (data.nodes||[]).forEach(function(n){
      if(index[n.id]) return;
      // 黄金角散布初始位置：纯随机角度容易让三五个节点收敛成一条直线。
      var a=nodes.length*2.399963,r=Math.min(W,H)*0.3*(0.6+Math.random()*0.4);
      var node={id:n.id,title:n.title,url:n.url,idx:nodes.length,x:W/2+Math.cos(a)*r,y:H/2+Math.sin(a)*r,vx:0,vy:0,deg:0};
      index[n.id]=node; nodes.push(node); added++;
    });
    (data.links||[]).forEach(function(l){
      var s=index[l.source],t=index[l.target];
      if(s&&t&&s!==t) links.push({s:s,t:t});
    });
    if(added){ nodes.forEach(function(n){n.deg=0}); links.forEach(function(l){l.s.deg++;l.t.deg++}); reheat(); }
  }
  function load(n,label){
    if(label&&statusEl) statusEl.textContent=label;
    fetch(src||('/api/graph?recent='+n)).then(function(r){return r.json();}).then(function(data){
      add(data||{});
      // 局部图只有一个节点时没有关系可画，整块收起，不留一个空标题。
      if(src&&nodes.length<2){ if(panel) panel.hidden=true; return; }
      if(statusEl) statusEl.textContent=nodes.length
        ?(src?'点击节点进入文章':nodes.length+' 篇文章，'+links.length+' 条引用'):'还没有公开的文章';
      // 返回的节点数少于请求数，说明已经到最早一篇，按钮没有意义了。
      if(more) more.hidden=(data&&data.nodes?data.nodes.length:0)<n;
    })['catch'](function(){ if(statusEl) statusEl.textContent=src?'关系图加载失败。':'关系图加载失败，下面是文章列表。'; });
  }

  // Fruchterman-Reingold：每轮算位移再限幅，最后按温度收敛。
  // 用速度积分会在节点少时被向心力压在中间，节点多时又抖，位移法两头都稳。
  var temp=0;
  function reheat(t){ temp=Math.max(temp,t||Math.min(W,H)*0.08); kick(); }
  function tick(){
    var i,j,a,b,dx,dy,d,f,n=nodes.length;
    if(!n) return 0;
    // k 是理想边长：按面积开方，但不超过画布短边的 0.4，否则三五个节点会被推到边角。
    var k=Math.min(Math.sqrt((W*H)/n),Math.min(W,H)*0.4), disp=[];
    for(i=0;i<n;i++) disp.push({x:0,y:0});
    for(i=0;i<n;i++){
      a=nodes[i];
      for(j=i+1;j<n;j++){
        b=nodes[j]; dx=a.x-b.x; dy=a.y-b.y; d=Math.sqrt(dx*dx+dy*dy)||0.01;
        if(d>k*2.4) continue;
        f=k*k/d; dx/=d; dy/=d;
        disp[i].x+=dx*f; disp[i].y+=dy*f; disp[j].x-=dx*f; disp[j].y-=dy*f;
      }
    }
    for(i=0;i<links.length;i++){
      a=links[i].s; b=links[i].t; dx=a.x-b.x; dy=a.y-b.y; d=Math.sqrt(dx*dx+dy*dy)||0.01;
      f=d*d/k; dx/=d; dy/=d;
      disp[a.idx].x-=dx*f; disp[a.idx].y-=dy*f; disp[b.idx].x+=dx*f; disp[b.idx].y+=dy*f;
    }
    var pad=36;
    for(i=0;i<n;i++){
      a=nodes[i];
      // 轻微向心，避免整张图漂到画布一角。
      disp[i].x+=(W/2-a.x)*0.03; disp[i].y+=(H/2-a.y)*0.03;
      if(a===drag) continue;
      var m=Math.sqrt(disp[i].x*disp[i].x+disp[i].y*disp[i].y)||0.01;
      var step=Math.min(m,temp);
      a.x+=disp[i].x/m*step; a.y+=disp[i].y/m*step;
      // 留出标签位置，别让标题贴着画布边被裁掉。
      a.x=Math.min(Math.max(a.x,pad+30),W-pad-30);
      a.y=Math.min(Math.max(a.y,pad),H-pad-18);
    }
    temp*=0.94;
    return temp;
  }
  function draw(){
    if(!colors) palette();
    ctx.clearRect(0,0,W,H);
    ctx.save(); ctx.translate(ox,oy); ctx.scale(scale,scale);
    ctx.strokeStyle=colors.line; ctx.lineWidth=1.6/scale; ctx.globalAlpha=.85;
    for(var i=0;i<links.length;i++){
      var l=links[i]; ctx.beginPath(); ctx.moveTo(l.s.x,l.s.y); ctx.lineTo(l.t.x,l.t.y); ctx.stroke();
    }
    ctx.globalAlpha=1;
    for(i=0;i<nodes.length;i++){
      var n=nodes[i],r=radius(n);
      ctx.beginPath(); ctx.arc(n.x,n.y,r,0,Math.PI*2);
      ctx.fillStyle=colors.dot; ctx.globalAlpha=n===hover?1:.78; ctx.fill();
      if(n===hover){ ctx.globalAlpha=1; ctx.lineWidth=2/scale; ctx.strokeStyle=colors.dot; ctx.stroke(); }
    }
    ctx.globalAlpha=1;
    // 节点少时常显标题，多了就让位给连线，只留悬停提示。
    var showAll=showLabels();
    if(showAll||hover){
      ctx.textAlign='center'; ctx.textBaseline='top';
      ctx.font=(12/scale)+'px '+colors.font;
      for(i=0;i<nodes.length;i++){
        var node=nodes[i];
        if(!showAll&&node!==hover) continue;
        ctx.fillStyle=colors.text; ctx.globalAlpha=node===hover?1:.78;
        ctx.fillText(label(node),node.x,node.y+radius(node)+4/scale);
      }
      ctx.globalAlpha=1;
    }
    ctx.restore();
  }
  function frameStep(){
    frame=0;
    var t=nodes.length?tick():0;
    draw();
    // 温度降下来就自然停帧；拖拽和缩放期间保持重绘。
    if(t>0.5||drag||pan) kick();
  }
  function kick(){ if(!frame) frame=requestAnimationFrame(frameStep); }

  function tipAt(n,clientX,clientY){
    if(!n){ if(tip){tip.remove();tip=null;} return; }
    if(!tip){ tip=document.createElement('div'); tip.className='graph-tip'; stage.appendChild(tip); }
    tip.textContent=n.title;
    var r=stage.getBoundingClientRect();
    tip.style.left=(clientX-r.left)+'px'; tip.style.top=(clientY-r.top)+'px';
  }

  canvas.addEventListener('mousemove',function(e){
    if(drag){ var p=screen(e); drag.x=p.x; drag.y=p.y; drag.vx=0; drag.vy=0; moved=true; kick(); return; }
    if(pan){ ox=e.clientX-pan.x; oy=e.clientY-pan.y; moved=true; draw(); return; }
    var n=hit(screen(e));
    if(n!==hover){ hover=n; canvas.style.cursor=n?'pointer':'grab'; draw(); }
    tipAt(showLabels()?null:n,e.clientX,e.clientY);
  });
  canvas.addEventListener('mousedown',function(e){
    var p=screen(e);
    drag=hit(p); moved=false;
    if(!drag) pan={x:e.clientX-ox,y:e.clientY-oy};
    e.preventDefault();
  });
  window.addEventListener('mouseup',function(e){
    if(drag&&!moved){ location.href=drag.url; }
    drag=null; pan=null; tipAt(null); kick();
  });
  canvas.addEventListener('mouseleave',function(){ hover=null; tipAt(null); draw(); });
  canvas.addEventListener('wheel',function(e){
    e.preventDefault();
    var r=canvas.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top;
    var next=Math.min(Math.max(scale*(e.deltaY<0?1.12:1/1.12),0.35),3);
    // 围绕光标缩放：光标下的世界坐标保持不动。
    ox=mx-(mx-ox)*(next/scale); oy=my-(my-oy)*(next/scale);
    scale=next; draw();
  },{passive:false});
  canvas.addEventListener('touchstart',function(e){
    if(e.touches.length===2){
      var dx=e.touches[0].clientX-e.touches[1].clientX,dy=e.touches[0].clientY-e.touches[1].clientY;
      pinch=Math.sqrt(dx*dx+dy*dy); drag=null; pan=null;
    }else if(e.touches.length===1){
      var t=e.touches[0],p=screen(t);
      drag=hit(p); moved=false;
      if(!drag) pan={x:t.clientX-ox,y:t.clientY-oy};
    }
  },{passive:true});
  canvas.addEventListener('touchmove',function(e){
    if(e.touches.length===2&&pinch){
      e.preventDefault();
      var dx=e.touches[0].clientX-e.touches[1].clientX,dy=e.touches[0].clientY-e.touches[1].clientY;
      var d=Math.sqrt(dx*dx+dy*dy)||1;
      scale=Math.min(Math.max(scale*(d/pinch),0.35),3); pinch=d; draw();
    }else if(drag&&e.touches.length===1){
      e.preventDefault();
      var p=screen(e.touches[0]); drag.x=p.x; drag.y=p.y; drag.vx=0; drag.vy=0; moved=true; kick();
    }else if(pan&&e.touches.length===1){
      e.preventDefault();
      ox=e.touches[0].clientX-pan.x; oy=e.touches[0].clientY-pan.y; moved=true; draw();
    }
  },{passive:false});
  canvas.addEventListener('touchend',function(e){
    if(drag&&!moved&&e.changedTouches.length===1) location.href=drag.url;
    drag=null; pan=null; pinch=0; kick();
  });

  if(more) more.addEventListener('click',function(){ recent=Math.min(recent+30,${maxRecent}); load(recent,'正在加载更多…'); });
  window.addEventListener('resize',resize);
  // 主题切换后重新取色，否则切到暗色时节点仍是亮色。
  new MutationObserver(function(){ palette(); draw(); })
    .observe(document.documentElement,{attributes:true,attributeFilter:['data-theme-mode']});

  function start(){palette(); resize(); load(recent,'正在加载关系图…');}
  // 文章底部的局部图等接近视口再请求，全文阅读不依赖画布。
  if(src && 'IntersectionObserver' in window){
    var observer=new IntersectionObserver(function(entries){
      if(entries.some(function(entry){return entry.isIntersecting;})){observer.disconnect(); start();}
    },{rootMargin:'300px'});
    observer.observe(stage);
  }else start();
})();`;
