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
  function renderAll() {
    for (var i = 0; i < nodes.length; i++) (function(index) {
      var node = nodes[index];
      var source = sources[index];
      mermaid.render('publish-mermaid-' + index + '-' + Date.now(), source).then(function(result) {
        node.innerHTML = result.svg;
        node.classList.add('mermaid-rendered');
        node.classList.remove('mermaid-error');
      }).catch(function() {
        node.textContent = source;
        node.classList.add('mermaid-error');
      });
    })(i);
  }
  mermaid.initialize({ startOnLoad: false, theme: mode(), securityLevel: 'strict' });
  renderAll();
  var toggle = document.querySelector('[data-theme-toggle]');
  if (toggle) toggle.addEventListener('click', function() {
    setTimeout(function() {
      mermaid.initialize({ startOnLoad: false, theme: mode(), securityLevel: 'strict' });
      renderAll();
    }, 0);
  });
})();`;
