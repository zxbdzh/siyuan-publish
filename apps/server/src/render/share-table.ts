// 分享页宽表横移：样式与脚本都以字符串内联输出，交付方式和 article-scripts.ts 一致。
// 两种阅读页共用，历史预览与站点列表仍使用原生滚动条。
//
// 结构约定：.table-scroll 本身就是滚动宿主（article-body.ts 已给它 role=region / tabindex=0），
// 这里只在它后面追加一条细轨，不新增焦点目标，也不接管触屏、滚轮和方向键。

export const shareTableStyles = `
/* 细轨只在分享页生效：宿主仍负责滚动，只是把系统横条藏起来换成纸墨细轨。 */
:is(.reader-share-page, .blog-article-page) .table-scroll { box-sizing: border-box; max-inline-size: 100%; }
:is(.reader-share-page, .blog-article-page) .table-scroll[data-share-table] { scrollbar-width: none; }
:is(.reader-share-page, .blog-article-page) .table-scroll[data-share-table]::-webkit-scrollbar { width: 0; height: 0; }
/* 思源编辑器把表格的 contenteditable 壳也设成横向滚动（.table>div:first-child）；主题若带入这条规则会出现两层横条，
   这里按真实结构只认壳本身，把滚动权留给 .table-scroll。 */
:is(.reader-share-page, .blog-article-page) :is([data-type="NodeTable"], .table) > [contenteditable] { overflow: visible; }
:is(.reader-share-page, .blog-article-page) .share-table-rail { box-sizing: border-box; display: flex; align-items: center; gap: .45rem;
  inline-size: 100%; max-inline-size: 100%; min-inline-size: 0; margin-block-start: .5rem; }
/* 必须显式声明：上面的 display:flex 会盖掉浏览器给 [hidden] 的 display:none，窄表就会白占一行。 */
:is(.reader-share-page, .blog-article-page) .share-table-rail[hidden] { display: none; }
:is(.reader-share-page, .blog-article-page) .share-table-arrow { box-sizing: border-box; flex: none; display: grid; place-items: center;
  inline-size: 2.75rem; block-size: 2.75rem; padding: 0; border: 1px solid var(--folio-rule, var(--rule));
  appearance: none; border-radius: 5px; box-shadow: none; background: var(--paper); color: var(--text); cursor: pointer; }
/* 箭头由两条边框旋转而成，不依赖图标字体，缩小时也不发糊。 */
:is(.reader-share-page, .blog-article-page) .share-table-arrow::before { content: ''; box-sizing: border-box; inline-size: .42rem; block-size: .42rem;
  border-inline-start: 2px solid currentColor; border-block-start: 2px solid currentColor; transform: rotate(-45deg); }
:is(.reader-share-page, .blog-article-page) .share-table-arrow[data-dir="next"]::before { transform: rotate(135deg); }
:is(.reader-share-page, .blog-article-page) .share-table-arrow:disabled { color: color-mix(in srgb, var(--text) 38%, var(--paper)); cursor: default; }
:is(.reader-share-page, .blog-article-page) .share-table-arrow:not(:disabled):hover { border-color: var(--folio-accent, var(--cover));
  color: var(--folio-accent, var(--cover)); }
:is(.reader-share-page, .blog-article-page) .share-table-arrow:focus-visible { outline: 2px solid var(--folio-accent, var(--cover)); outline-offset: 2px; }
:is(.reader-share-page, .blog-article-page) .share-table-track { position: relative; flex: 1 1 auto; min-inline-size: 0; block-size: 1.75rem; cursor: pointer; }
/* 细轨是纸上一道墨线，滑块是线上的短墨块；颜色取自站点 token，亮暗主题各自成立。 */
:is(.reader-share-page, .blog-article-page) .share-table-track::before { content: ''; position: absolute; inset-inline: 0; inset-block-start: 50%;
  block-size: 2px; margin-block-start: -1px; background: var(--folio-rule, var(--rule)); }
:is(.reader-share-page, .blog-article-page) .share-table-thumb { position: absolute; inset-inline-start: 0; inset-block-start: 50%;
  box-sizing: border-box; width: 2rem; block-size: .5rem; margin-block-start: -.25rem;
  background: var(--folio-accent, var(--cover)); cursor: grab; touch-action: none; }
:is(.reader-share-page, .blog-article-page) .share-table-thumb[data-dragging] { cursor: grabbing; }
`.trim();

export const shareTableScript = `(function(){
var hosts=document.querySelectorAll(':is(.reader-share-page, .blog-article-page) .table-scroll');
for(var i=0;i<hosts.length;i++)setup(hosts[i]);
function maxScroll(host){return Math.max(0,host.scrollWidth-host.clientWidth);}
function arrow(dir,label){
  var button=document.createElement('button');
  button.type='button';button.className='share-table-arrow';button.setAttribute('data-dir',dir);
  button.setAttribute('aria-label',label);button.title=label;
  return button;
}
function setup(host){
  if(host.hasAttribute('data-share-table'))return;
  host.setAttribute('data-share-table','');
  var calm=matchMedia('(prefers-reduced-motion: reduce)');
  var rail=document.createElement('div');rail.className='share-table-rail';rail.hidden=true;
  var prev=arrow('prev','向左滚动表格'),next=arrow('next','向右滚动表格');
  var track=document.createElement('div');track.className='share-table-track';
  var thumb=document.createElement('div');thumb.className='share-table-thumb';
  track.appendChild(thumb);rail.appendChild(prev);rail.appendChild(track);rail.appendChild(next);
  host.after(rail);
  function behavior(){return calm.matches?'auto':'smooth';}
  // 老浏览器不认 scrollTo 的行为选项，直接赋值同样到位，只是没有过渡动画。
  function go(left,mode){
    if('scrollBehavior' in document.documentElement.style)host.scrollTo({left:left,behavior:mode});
    else host.scrollLeft=left;
  }
  function sync(){
    var max=maxScroll(host);
    // 没溢出就整条收起，窄表不占位；宽度变化后由下面的观察器重新判断。
    if(max<1){rail.hidden=true;return;}
    rail.hidden=false;
    var span=track.clientWidth;
    var size=Math.max(24,Math.round(span*host.clientWidth/Math.max(1,host.scrollWidth)));
    if(size>span)size=span;
    var room=span-size;
    thumb.style.width=size+'px';
    // 站点正文是 LTR，滑块用物理位移；若以后要支持 RTL，这里需要改成方向感知的偏移。
    thumb.style.transform='translateX('+Math.round(room>0?(host.scrollLeft/max)*room:0)+'px)';
    prev.disabled=host.scrollLeft<=0;next.disabled=host.scrollLeft>=max-1;
  }
  function step(dir){
    var span=Math.max(120,Math.round(host.clientWidth*0.8));
    var left=host.scrollLeft+dir*span;
    go(Math.max(0,Math.min(maxScroll(host),left)),behavior());
  }
  prev.addEventListener('click',function(){step(-1);});
  next.addEventListener('click',function(){step(1);});
  // 点按细轨：把滑块中心移到手指或光标所在处；拖动结束带回的 click 不再当成点按。
  track.addEventListener('click',function(event){
    if(event.target===thumb)return;
    var box=track.getBoundingClientRect(),size=thumb.offsetWidth,room=box.width-size;
    if(room<=0)return;
    var ratio=(event.clientX-box.left-size/2)/room;
    ratio=Math.max(0,Math.min(1,ratio));
    go(Math.round(ratio*maxScroll(host)),behavior());
  });
  var drag=null;
  thumb.addEventListener('pointerdown',function(event){
    if(event.button)return; // 只响应主键和单指触摸，右键拖动不接管
    drag={x:event.clientX,left:host.scrollLeft};
    thumb.setAttribute('data-dragging','');
    if(thumb.setPointerCapture)thumb.setPointerCapture(event.pointerId);
    event.preventDefault(); // 拖动时不要顺带选中表格文字
  });
  thumb.addEventListener('pointermove',function(event){
    if(!drag)return;
    var room=track.clientWidth-thumb.offsetWidth;
    if(room<=0)return;
    // 拖动必须跟手，这里不走平滑滚动。
    go(drag.left+(event.clientX-drag.x)*maxScroll(host)/room,'auto');
  });
  function stop(){
    if(!drag)return;
    drag=null;thumb.removeAttribute('data-dragging');
  }
  thumb.addEventListener('pointerup',stop);
  thumb.addEventListener('pointercancel',stop);
  thumb.addEventListener('lostpointercapture',stop);
  host.addEventListener('scroll',sync,{passive:true});
  // 表格宽度会随列内容、字体加载和数据库筛选变化；宿主和表格一起观察，窄下来时能及时收起细轨。
  if(window.ResizeObserver){
    var view=new ResizeObserver(sync),table=host.querySelector('table');
    view.observe(host);if(table)view.observe(table);
  }else addEventListener('resize',sync);
  sync();
}
})();`;
