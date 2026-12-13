// 阅读页脚本以字符串形式内联输出，CSP 用 nonce 放行。

/** 代码块高亮：思源导出只保留纯文本，语言名在 protyle-action 的语言标签里。 */
export const highlightScript = `(function(){
  if (!window.hljs) return;
  var blocks = document.querySelectorAll('[data-type="NodeCodeBlock"] .hljs');
  for (var i = 0; i < blocks.length; i++) {
    var block = blocks[i];
    var code = block.lastElementChild;
    if (!code) continue;
    var wrapper = block.closest('[data-type="NodeCodeBlock"]');
    var label = wrapper ? wrapper.querySelector('.protyle-action__language') : null;
    var language = label ? label.textContent.trim().toLowerCase() : '';
    if (!language || !hljs.getLanguage(language)) continue;
    try {
      code.innerHTML = hljs.highlight(code.textContent, { language: language, ignoreIllegals: true }).value;
      code.classList.add('hljs');
    } catch (error) {}
  }
})();`;

/** Mermaid：按需渲染，切换亮暗后重新渲染，失败保留源码。 */
export const mermaidScript = `(function(){
  if (!window.mermaid) return;
  var nodes = document.querySelectorAll('[data-subtype="mermaid"]');
  if (!nodes.length) return;
  var sources = [];
  for (var i = 0; i < nodes.length; i++) sources.push(nodes[i].getAttribute('data-content') || '');
  function mode() { return document.documentElement.dataset.themeMode === 'dark' ? 'dark' : 'default'; }
  const visible = new Set();
  let generation = 0;
  async function render(index) {
    const node = nodes[index], version = generation;
    try {
      const result = await mermaid.render('publish-mermaid-' + index + '-' + version, sources[index]);
      if (generation !== version) return;
      node.innerHTML = result.svg;
      node.classList.add('mermaid-rendered'); node.classList.remove('mermaid-error');
    } catch {
      if (generation !== version) return;
      node.textContent = sources[index]; node.classList.add('mermaid-error');
    }
  }
  mermaid.initialize({ startOnLoad: false, theme: mode(), securityLevel: 'strict' });
  // 长文只处理靠近视口的图，切换外观时也不提前画远处的图。
  const watch = window.IntersectionObserver && new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      watch.unobserve(entry.target);
      const index = Array.prototype.indexOf.call(nodes, entry.target);
      visible.add(index); render(index);
    }
  },{rootMargin:'400px'});
  nodes.forEach((node,index)=>{ if (watch) watch.observe(node); else { visible.add(index); render(index); } });
  var toggle = document.querySelector('[data-theme-toggle]');
  if (toggle) toggle.addEventListener('click', function() {
    setTimeout(function() {
      mermaid.initialize({ startOnLoad: false, theme: mode(), securityLevel: 'strict' });
      generation++; visible.forEach(render);
    }, 0);
  });
})();`;
