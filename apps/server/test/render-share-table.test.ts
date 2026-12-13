import { expect, it } from 'vitest';
import { shareTableScript, shareTableStyles } from '../src/render/share-table.js';

// 这是一段按字符串内联的样式与脚本，无法在 nodom 环境里跑布局；
// 测试锁住几条会被静默破坏的约定：作用域、配色 token、隐藏不占位、溢出才出现。

it('宽表样式只作用于分享和博客文章', () => {
  expect(shareTableStyles).toContain(':is(.reader-share-page, .blog-article-page) .table-scroll');
  // 不影响其他页面中的表格。
  expect(shareTableStyles).not.toMatch(/(?:^|\})\s*\.(?:table-scroll|share-table)/);
  expect(shareTableStyles).not.toContain('100vw');
});

it('细轨只用站点 token 着色，不写死颜色', () => {
  expect(shareTableStyles).toContain('var(--folio-accent');
  expect(shareTableStyles).toContain('var(--folio-rule');
  // 写死颜色会在亮暗主题和 Neo 预设下偏离纸墨配色。
  expect(shareTableStyles).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});

it('隐藏状态不占位，且收支成对', () => {
  // display:flex 会盖掉 [hidden] 的浏览器默认值，必须自己再声明一次。
  expect(shareTableStyles).toMatch(/\.share-table-rail\[hidden\]\s*\{[^}]*display:\s*none/);
  expect(shareTableStyles.match(/\{/g)?.length).toBe(shareTableStyles.match(/\}/g)?.length);
  expect(shareTableScript).toContain('rail.hidden=true');
});

it('溢出才出现，并保留宿主滚动与触屏手势', () => {
  expect(shareTableScript).toContain('host.scrollWidth-host.clientWidth');
  expect(shareTableStyles).toContain('scrollbar-width: none');
  // 滑块上的 touch-action:none 只挡滑块自身，宿主仍能横向滑动。
  expect(shareTableStyles).toMatch(/\.share-table-thumb\s*\{[^}]*touch-action:\s*none/);
  expect(shareTableScript).toContain("host.addEventListener('scroll',sync,{passive:true})");
});

it('脚本可直接内联执行，尊重 reduced-motion，不新增焦点目标', () => {
  expect(() => new Function(shareTableScript)).not.toThrow();
  expect(shareTableScript).toContain("prefers-reduced-motion: reduce");
  // 键盘滚动继续由 .table-scroll 的 role=region / tabindex 承担。
  expect(shareTableScript).not.toContain('tabindex');
  expect(shareTableScript).toContain("button.type='button'");
});

it('箭头保持 44px 触控目标，避免手机点不中', () => {
  expect(shareTableStyles).toMatch(/\.share-table-arrow\s*\{[^}]*inline-size:\s*2\.75rem;\s*block-size:\s*2\.75rem/);
});
