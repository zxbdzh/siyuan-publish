import { expect, it } from 'vitest';
import { renderShareImage, shareImageSvg } from '../src/render/share-image.js';

it('分享卡转义标题里的 XML 特殊字符', () => {
  const svg = shareImageSvg({ title: '标题 & <测试>', siteName: '站点', siteUrl: 'https://example.com' });
  expect(svg).toContain('&amp;');
  expect(svg).toContain('&lt;测试&gt;');
  expect(svg).toContain('https://example.com');
  // 未配置站点地址时不出页脚，避免留一行空白。
  expect(shareImageSvg({ title: '标题', siteName: '站点' })).not.toContain('<text x="96" y="556"');
});

it('长标题最多三行并加省略号', () => {
  const svg = shareImageSvg({ title: '很长的标题'.repeat(20), siteName: '站点' });
  expect(svg.match(/font-size="76"/g)!.length).toBe(3);
  expect(svg).toContain('…');
});

it('短标题不折行也不加省略号', () => {
  const svg = shareImageSvg({ title: '短标题', siteName: '站点' });
  expect(svg.match(/font-size="76"/g)!.length).toBe(1);
  expect(svg).not.toContain('…');
});

it('渲染成 PNG 位图', () => {
  const png = renderShareImage({ title: '测试标题', siteName: '站点' });
  // PNG 魔数：89 50 4E 47；og:image 只接受位图，SVG 会被平台忽略。
  expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
  expect(png.length).toBeGreaterThan(1_000);
});
