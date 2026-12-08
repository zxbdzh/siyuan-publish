// 灯箱只接收当前阅读正文容器，避免多篇分享把其他文档的图片混进来。
export const articleLightboxScript = `(function(){
  const scope = document.querySelector('[data-lightbox-scope]');
  if (!scope) return;
  const images = Array.from(scope.querySelectorAll('.protyle-wysiwyg img'));
  if (!images.length) return;
  function button(label, path) {
    const el = document.createElement('button');
    el.type = 'button'; el.title = label; el.setAttribute('aria-label', label);
    el.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="' + path + '"/></svg>';
    return el;
  }
  const dialog = document.createElement('div'), stage = document.createElement('div'), preview = document.createElement('img');
  dialog.className = 'blog-lightbox'; dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', '图片预览');
  stage.className = 'blog-lightbox-stage';
  const controls = document.createElement('div'); controls.className = 'blog-lightbox-controls';
  const count = document.createElement('span'); count.className = 'blog-lightbox-count';
  count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
  const prev = button('上一张', 'm10 3-5 5 5 5'), next = button('下一张', 'm6 3 5 5-5 5');
  const close = button('关闭', 'm4 4 8 8m0-8-8 8');
  const zoom = button('放大图片', 'M7 2.5a4.5 4.5 0 1 0 2.7 8.1l2.9 2.9 1-1-2.9-2.9A4.5 4.5 0 0 0 7 2.5ZM5.5 7h3M7 5.5v3');
  zoom.setAttribute('aria-pressed', 'false');
  const thumbs = document.createElement('div'); thumbs.className = 'blog-lightbox-thumbnails';
  thumbs.setAttribute('role', 'group'); thumbs.setAttribute('aria-label', '图片缩略图');
  preview.draggable = false; stage.append(preview); dialog.append(stage, thumbs, controls);
  const pointers = new Map();
  let current = 0, trigger, background = [], scale = 1, panX = 0, panY = 0, gesture = null, lastTap = null;
  let closing = false, dismissTimer;
  function updateView() {
    // 始终以适屏尺寸为基准，只平移超出舞台的轴，放大时不会突然跳到原图尺寸。
    const limitX = Math.max(0, (preview.offsetWidth * scale - stage.clientWidth) / 2);
    const limitY = Math.max(0, (preview.offsetHeight * scale - stage.clientHeight) / 2);
    panX = Math.max(-limitX, Math.min(limitX, panX));
    panY = Math.max(-limitY, Math.min(limitY, panY));
    preview.style.transform = 'translate3d(' + panX + 'px,' + panY + 'px,0) scale(' + scale + ')';
    const enlarged = scale > 1;
    zoom.title = enlarged ? '缩小图片' : '放大图片'; zoom.setAttribute('aria-label', zoom.title);
    zoom.setAttribute('aria-pressed', String(enlarged));
    preview.classList.toggle('is-zoomed', enlarged);
  }
  function zoomTo(value, x, y, origin = { scale, panX, panY, x, y }) {
    if (closing) return;
    // 缩放接管位移前结束切图反馈，避免 CSS translate 与缩放的 transform 叠加。
    preview.classList.remove('is-sliding-next', 'is-sliding-prev');
    scale = Math.max(1, Math.min(4, value));
    if (scale === 1) panX = panY = 0;
    else if (x != null && y != null) {
      // 保持光标或双指中点下的内容不跳动；贴到边缘时再限制位移。
      const bounds = stage.getBoundingClientRect(), ratio = scale / origin.scale;
      panX = x - bounds.x - bounds.width / 2 - (origin.x - bounds.x - bounds.width / 2 - origin.panX) * ratio;
      panY = y - bounds.y - bounds.height / 2 - (origin.y - bounds.y - bounds.height / 2 - origin.panY) * ratio;
    }
    updateView();
  }
  function toggleZoom(x, y) { zoomTo(scale > 1 ? 1 : 2, x, y); }
  function show(index) {
    if (closing) return;
    const target = (index + images.length) % images.length;
    // 按索引差决定切图方向，首尾环绕时仍与按钮和手势的方向一致。
    const step = target === current ? 0 : (index > current ? 1 : -1);
    current = target;
    const image = images[current];
    count.textContent = (current + 1) + ' / ' + images.length;
    preview.alt = image.alt || ('图片 ' + (current + 1));
    preview.src = image.currentSrc || image.src;
    zoomTo(1);
    lastTap = null;
    if (step) {
      // zoomTo 已移除旧 class，强制刷新让连续同向切图也能重播；减少动效时样式不生效。
      void preview.offsetWidth;
      preview.classList.add(step > 0 ? 'is-sliding-next' : 'is-sliding-prev');
    }
    Array.from(thumbs.children).forEach(function(item, i) {
      item.setAttribute('aria-current', String(i === current));
    });
  }
  if (images.length > 1) images.forEach(function(image, index) {
    const item = document.createElement('button'), thumb = document.createElement('img');
    item.type = 'button'; item.setAttribute('aria-label', '查看第 ' + (index + 1) + ' 张图片');
    thumb.src = image.currentSrc || image.src; thumb.alt = ''; thumb.loading = 'lazy'; item.append(thumb);
    item.addEventListener('click', function() { show(index); }); thumbs.append(item);
  });
  function open(index) {
    if (dialog.isConnected) return;
    // 打开时就定位到目标图，避免首帧被当成一次切图而播放方向动画。
    current = index; trigger = images[index]; show(index);
    background = Array.from(document.body.children).filter(function(el) { return el.matches('header, main, footer') && !el.inert; });
    document.body.append(dialog); document.body.classList.add('blog-lightbox-open');
    background.forEach(function(el) { el.inert = true; }); close.focus();
  }
  function finishDismiss() {
    if (!closing) return;
    clearTimeout(dismissTimer);
    dialog.remove(); dialog.classList.remove('is-closing'); dialog.style.removeProperty('opacity');
    document.body.classList.remove('blog-lightbox-open');
    background.forEach(function(el) { el.inert = false; });
    closing = false; trigger.focus({ preventScroll: true });
  }
  function dismiss() {
    if (closing || !dialog.isConnected) return;
    closing = true; pointers.clear(); gesture = lastTap = null;
    // 保留当前透明度，让打开中立即关闭也不会先闪亮；淡出期间仍锁住背景和焦点。
    dialog.style.opacity = getComputedStyle(dialog).opacity;
    preview.classList.remove('is-sliding-next', 'is-sliding-prev');
    dialog.classList.add('is-closing');
    if (getComputedStyle(dialog).animationName !== 'lightbox-out') { finishDismiss(); return; }
    // 动画被禁用或浏览器未送达结束事件时也要解锁；减少动效时上面的分支直接关闭。
    dismissTimer = setTimeout(finishDismiss, 200);
  }
  function onDismissAnimation(event) {
    if (event.target === dialog && event.animationName === 'lightbox-out') finishDismiss();
  }
  dialog.addEventListener('animationend', onDismissAnimation);
  dialog.addEventListener('animationcancel', onDismissAnimation);
  images.forEach(function(image, index) {
    image.tabIndex = 0; image.setAttribute('role', 'button'); image.setAttribute('aria-haspopup', 'dialog');
    image.setAttribute('aria-label', '查看大图：' + (image.alt || ('图片 ' + (index + 1))));
    image.addEventListener('click', function(event) { event.preventDefault(); open(index); });
    image.addEventListener('keydown', function(event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(index); }
    });
  });
  if (images.length > 1) controls.append(prev, count, next);
  controls.append(zoom, close);
  prev.addEventListener('click', function() { show(current - 1); });
  next.addEventListener('click', function() { show(current + 1); });
  zoom.addEventListener('click', function() { toggleZoom(); });
  stage.addEventListener('wheel', function(event) {
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1);
    zoomTo(scale * Math.exp(-delta / 480), event.clientX, event.clientY);
  }, { passive: false });
  close.addEventListener('click', dismiss);
  dialog.addEventListener('click', function(event) { if (event.target === dialog) dismiss(); });
  dialog.addEventListener('keydown', function(event) {
    if (event.key === 'Escape') dismiss();
    else if (event.key === 'ArrowLeft' && images.length > 1) show(current - 1);
    else if (event.key === 'ArrowRight' && images.length > 1) show(current + 1);
    else if (event.key === '+' || event.key === '=') zoomTo(scale + .25);
    else if (event.key === '-') zoomTo(scale - .25);
    else if (event.key === 'Tab') {
      const buttons = Array.from(dialog.querySelectorAll('button'));
      const step = event.shiftKey ? -1 : 1;
      buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
    } else return;
    event.preventDefault();
  });
  function pinch() {
    const [a, b] = pointers.values();
    return { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  stage.addEventListener('pointerdown', function(event) {
    if (closing || event.button !== 0 || pointers.size >= 2) return;
    // 手势起点必须基于静止图片，拖动和双指缩放才不会接着切图的残余位移。
    preview.classList.remove('is-sliding-next', 'is-sliding-prev');
    stage.setPointerCapture(event.pointerId);
    const { clientX: x, clientY: y } = event;
    pointers.set(event.pointerId, { x, y });
    if (pointers.size === 2) {
      lastTap = null;
      gesture = { kind: 'pinch', ...pinch(), scale, panX, panY };
    } else gesture = { kind: scale > 1 ? 'pan' : 'swipe', x, y, moved: false, tap: event.target === preview };
  });
  stage.addEventListener('pointermove', function(event) {
    const previous = pointers.get(event.pointerId);
    if (!previous || !gesture) return;
    const { clientX: x, clientY: y } = event;
    pointers.set(event.pointerId, { x, y });
    if (gesture.kind === 'pinch') {
      const point = pinch();
      zoomTo(gesture.scale * point.distance / Math.max(1, gesture.distance), point.x, point.y, gesture);
    } else {
      gesture.moved ||= Math.hypot(x - gesture.x, y - gesture.y) > 8;
      if (gesture.kind === 'pan') { panX += x - previous.x; panY += y - previous.y; updateView(); }
    }
  });
  function endPointer(event) {
    if (!pointers.delete(event.pointerId) || !gesture) return;
    if (pointers.size) {
      // 捏合松开一指后只允许继续拖动，不把剩下的一指误判为翻图或双击。
      const point = pointers.values().next().value;
      gesture = { kind: 'pan', ...point, moved: true };
      return;
    }
    const { clientX: x, clientY: y } = event;
    const dx = x - gesture.x, dy = y - gesture.y;
    if (event.type === 'pointerup' && gesture.kind === 'swipe' && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (images.length > 1) show(current + (dx < 0 ? 1 : -1));
      lastTap = null;
    } else if (event.type === 'pointerup' && !gesture.moved && Math.hypot(dx, dy) <= 8) {
      if (!gesture.tap && scale === 1) dismiss();
      else if (gesture.tap) {
        const time = performance.now();
        if (lastTap && time - lastTap.time < 320 && Math.hypot(x - lastTap.x, y - lastTap.y) < 28) {
          toggleZoom(x, y); lastTap = null;
        } else lastTap = { x, y, time };
      }
    } else lastTap = null;
    gesture = null;
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);
  stage.addEventListener('lostpointercapture', endPointer);
  preview.addEventListener('load', updateView);
  window.addEventListener('resize', function() { if (dialog.isConnected) updateView(); });
})();`;
