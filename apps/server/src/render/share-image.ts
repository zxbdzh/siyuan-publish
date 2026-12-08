import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';

/** 1200×630 是各平台通用的大图卡片比例，缩放后仍是 1.91:1。 */
const imageWidth = 1200;
const imageHeight = 630;
// 容器里装 文泉驿正黑（体积比 Noto CJK 小），桌面系统回退到自带中文字体。
const fontFamily = '"Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Zen Hei", "Microsoft YaHei", "PingFang SC", sans-serif';

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeXml = (value: string) => value.replace(/[&<>"']/g, (char) => escapes[char]!);

// 中文字符按一个全角宽、ASCII 按 0.55 个估算，避免为折行引入字体度量依赖。
const charWeight = (char: string) => (char.codePointAt(0)! < 0x2e80 ? 0.55 : 1);

/**
 * 按视觉宽度折行，最多保留 maxLines 行；放不下时截断并加省略号。
 * 分享卡只求可读，不追求排版精确，估算误差由卡片留白吸收。
 */
function wrap(text: string, maxWidth: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = '';
  let used = 0;
  for (const char of [...text]) {
    const weight = charWeight(char);
    if (current && used + weight > maxWidth) {
      lines.push(current);
      if (lines.length === maxLines) return [...lines.slice(0, -1), `${lines.at(-1)!.slice(0, -1)}…`];
      current = '';
      used = 0;
    }
    current += char;
    used += weight;
  }
  if (current) lines.push(current);
  return lines;
}

export type ShareImageInput = {
  title: string;
  siteName: string;
  /** 卡片页脚的站点地址；未配置 SITE_URL 时省略。 */
  siteUrl?: string | undefined;
};

/** 固定版式的分享卡：深色底、站点名、标题和页脚域名。 */
export function shareImageSvg({ title, siteName, siteUrl }: ShareImageInput): string {
  const lines = wrap(title.trim() || siteName, 16, 3);
  const lineHeight = 92;
  // 标题整体垂直居中，行数少时不会都挤在顶部。
  const firstY = 340 - ((lines.length - 1) * lineHeight) / 2;
  const titleText = lines.map((line, index) =>
    `<text x="96" y="${firstY + index * lineHeight}" font-family='${fontFamily}' font-size="76" font-weight="700" fill="#f2f5f9">${escapeXml(line)}</text>`,
  ).join('\n  ');
  const footer = siteUrl
    ? `<text x="96" y="556" font-family='${fontFamily}' font-size="28" fill="#7b8798">${escapeXml(siteUrl)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}" viewBox="0 0 ${imageWidth} ${imageHeight}">
  <rect width="${imageWidth}" height="${imageHeight}" fill="#12161d"/>
  <rect width="${imageWidth}" height="10" fill="#4a9eff"/>
  <text x="96" y="150" font-family='${fontFamily}' font-size="34" fill="#8b96a8">${escapeXml(siteName)}</text>
  ${titleText}
  ${footer}
</svg>`;
}

/** 渲染成 PNG；og:image 不接受 SVG，微信和 Twitter 都只认位图。 */
export function renderShareImage(input: ShareImageInput): Buffer {
  return new Resvg(shareImageSvg(input), { font: fontOptions() }).render().asPng();
}

/**
 * 没有可用插图时生成标题分享卡。地址按「标题 + 站点 + 版本」取哈希，
 * 同一版本只渲染一次，内容更新后地址变化而旧图继续可访问（R4、R5）。
 */
export async function generatedCover(dataDir: string, input: ShareImageInput & { version: string }):
  Promise<string | undefined> {
  const key = createHash('sha256')
    .update([input.title, input.siteName, input.siteUrl ?? '', input.version].join('\u0000'))
    .digest('hex').slice(0, 16);
  const relative = `og/${key}.png`;
  const target = join(dataDir, 'static', relative);
  try {
    await stat(target);
    return relative;
  } catch {
    // 首次生成；并发请求写出的内容相同，直接覆盖不会产生不一致。
  }
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, renderShareImage(input));
    return relative;
  } catch {
    // 缺少中文字体或渲染失败时宁可不出图，也不让整页 500。
    return undefined;
  }
}

// 只加载一个字体文件比扫描整个字体目录快二十多倍，文章页首次请求不能等两秒。
const fontFiles = [
  // 容器镜像安装的文泉驿正黑
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  // Windows 微软雅黑、macOS 苹方
  'C:/Windows/Fonts/msyh.ttc',
  '/System/Library/Fonts/PingFang.ttc',
];

function fontOptions() {
  const file = fontFiles.find((path) => existsSync(path));
  if (file) return { fontFiles: [file], loadSystemFonts: false };
  // 找不到已知字体时退回扫描目录：能出图，但明显更慢。
  return { fontDirs: fontDirs(), loadSystemFonts: true };
}

function fontDirs(): string[] {
  if (process.platform === 'win32') return ['C:/Windows/Fonts'];
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts'];
  return ['/usr/share/fonts', '/usr/local/share/fonts'];
}
