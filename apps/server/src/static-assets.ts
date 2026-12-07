import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 主题条目：URL 用于页面加载，modes 决定它负责亮色、暗色还是两者。 */
export type StaticThemeEntry = { url: string; modes: string[] };

/** 值均为 /static 下的相对 URL，页面外壳直接拼接使用。 */
export type StaticManifest = {
  base: string;
  themes: Record<string, StaticThemeEntry>;
  vendor: Record<string, string>;
  /** Neo 新粗野主义等站点附加样式；由导入命令写入，旧清单可缺省。 */
  extraCss?: string | undefined;
};

export type StaticTheme = { name: string; dir: string };

export type ImportStaticOptions = {
  /** 思源安装目录，含 resources/stage 与 resources/appearance。 */
  siyuanDir: string;
  dataDir: string;
  /** 额外主题（如市场安装的 Neo），默认主题从安装目录读取。 */
  themes?: readonly StaticTheme[];
  /** Neo 新粗野主义附加样式目录（theme.css + noise.png）；不传则保持旧清单。 */
  extraCssDir?: string;
};

// 渲染脚本的入口文件；目录内其余文件（字体、样式、语言包）一并复制。
const vendors = [
  ['katex', 'stage/protyle/js/katex', 'katex.min.css'],
  ['highlight', 'stage/protyle/js/highlight.js', 'highlight.min.js'],
  ['mermaid', 'stage/protyle/js/mermaid', 'mermaid.min.js'],
] as const;

// 主题只取样式与它可能引用的资源，README、预览图、.git 不进入站点。
const themeEntries = new Set(['theme.css', 'theme.json', 'assets', 'fonts']);

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(dir, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

/** 用相对路径和内容计算短哈希：同样内容重复导入落在同一目录，升级后自动换新目录。 */
async function digest(dir: string, files: readonly string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const relative of [...files].sort()) {
    hash.update(relative);
    hash.update(await readFile(path.join(dir, relative)));
  }
  return hash.digest('hex').slice(0, 8);
}

async function copyInto(source: string, target: string) {
  // cp 在目标已存在时会合并，先清空避免旧版本残留文件混进新哈希目录。
  await rm(target, { recursive: true, force: true });
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
}

/** 默认主题来自安装目录的 appearance/themes，按目录名区分 daylight、midnight。 */
async function defaultThemes(siyuanDir: string): Promise<StaticTheme[]> {
  const themesDir = path.join(siyuanDir, 'resources/appearance/themes');
  const entries = await readdir(themesDir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => ({
    name: entry.name, dir: path.join(themesDir, entry.name),
  }));
}

async function importTheme(theme: StaticTheme, staticDir: string): Promise<StaticThemeEntry> {
  const entries = (await readdir(theme.dir, { withFileTypes: true }))
    .map((entry) => entry.name)
    .filter((name) => themeEntries.has(name));
  if (!entries.includes('theme.css')) throw new Error(`主题 ${theme.name} 缺少 theme.css：${theme.dir}`);

  const files = (await Promise.all(entries.map((entry) => listFiles(path.join(theme.dir, entry))
    .then((nested) => nested.map((name) => `${entry}/${name}`))
    .catch(() => [entry])))).flat();
  const version = await digest(theme.dir, files);
  for (const entry of entries) {
    await copyInto(path.join(theme.dir, entry), path.join(staticDir, 'themes', theme.name, version, entry));
  }

  // theme.json 的 modes 决定页面该把它当作亮色、暗色还是通用主题。
  let modes: string[] = ['light', 'dark'];
  try {
    const json = JSON.parse(await readFile(path.join(theme.dir, 'theme.json'), 'utf8')) as { modes?: unknown };
    if (Array.isArray(json.modes)) {
      const declared = json.modes.filter((mode) => mode === 'light' || mode === 'dark');
      if (declared.length) modes = declared;
    }
  } catch {
    // 缺少 theme.json 时按通用主题处理。
  }
  return { url: `themes/${theme.name}/${version}/theme.css`, modes };
}

async function importVendor(name: string, source: string, entry: string, staticDir: string): Promise<string> {
  const version = await digest(source, await listFiles(source));
  await copyInto(source, path.join(staticDir, 'vendor', name, version));
  return `vendor/${name}/${version}/${entry}`;
}

/**
 * 启动时读取当前资源清单；尚未导入时返回空清单，页面只用站点样式。
 * 导入命令在服务外执行，重新导入后需要重启服务才能换新版本。
 */
export function readStaticManifest(dataDir: string): StaticManifest {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, 'static/manifest.json'), 'utf8')) as StaticManifest;
  } catch {
    return { base: '', themes: {}, vendor: {} };
  }
}

/**
 * 把思源前端资源复制到数据目录，站点本身不保存第三方样式与脚本。
 * 失败时整条导入中断，不留下半套资源。
 */
export async function importStaticAssets(options: ImportStaticOptions): Promise<StaticManifest> {
  const staticDir = path.join(options.dataDir, 'static');
  const exportDir = path.join(options.siyuanDir, 'resources/stage/build/export');
  const baseSource = path.join(exportDir, 'base.css');

  // base.css 用 ../../../appearance 引用等宽字体，站点没有这个目录，导入时改到 /static 下。
  const fontsSource = path.join(options.siyuanDir, 'resources/appearance/fonts');
  let fontPrefix = '';
  try {
    const files = await listFiles(fontsSource);
    const fontVersion = await digest(fontsSource, files);
    await copyInto(fontsSource, path.join(staticDir, 'appearance', fontVersion, 'fonts'));
    fontPrefix = `/static/appearance/${fontVersion}/`;
  } catch {
    // 缺少字体不阻断导入，回落到系统等宽字体。
  }

  let base: string;
  try {
    const css = (await readFile(baseSource, 'utf8'))
      .replace(/\.\.\/\.\.\/\.\.\/appearance\//g, fontPrefix || '../../../appearance/');
    // 哈希基于改写后的内容，保证地址和实际响应一致。
    const version = createHash('sha256').update(css).digest('hex').slice(0, 8);
    const target = path.join(staticDir, 'base', version, 'base.css');
    await rm(path.dirname(target), { recursive: true, force: true });
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, css);
    base = `base/${version}/base.css`;
  } catch {
    throw new Error(`思源安装目录缺少 base.css：${baseSource}`);
  }

  const manifest: StaticManifest = { base, themes: {}, vendor: {} };
  for (const theme of [...await defaultThemes(options.siyuanDir), ...options.themes ?? []]) {
    manifest.themes[theme.name] = await importTheme(theme, staticDir);
  }
  for (const [name, relative, entry] of vendors) {
    const source = path.join(options.siyuanDir, 'resources', relative);
    // 单个渲染脚本缺失不阻断基础样式导入，页面按需降级。
    const installed = await importVendor(name, source, entry, staticDir).catch(() => '');
    if (installed) manifest.vendor[name] = installed;
  }

  // 附加样式按内容哈希落盘；CSS 里的 noise.png 与它同目录，保持相对引用可用。
  if (options.extraCssDir) {
    const cssSource = path.join(options.extraCssDir, 'theme.css');
    const css = await readFile(cssSource, 'utf8');
    const version = createHash('sha256').update(css).digest('hex').slice(0, 8);
    const targetDir = path.join(staticDir, 'extra-css', 'neo-brutalism', version);
    await rm(targetDir, { recursive: true, force: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, 'theme.css'), css);
    // 纹理缺失时页面只少一层质感，不影响阅读，所以不阻断导入。
    const noise = await readFile(path.join(options.extraCssDir, 'noise.png')).catch(() => null);
    if (noise) await writeFile(path.join(targetDir, 'noise.png'), noise);
    // 随样式提供许可及来源；自定义快照未附声明时仍兼容原有导入。
    const notices = (await readdir(options.extraCssDir)).filter((name) => name === 'COPYING' || name === 'NOTICE.md');
    for (const name of notices) await cp(path.join(options.extraCssDir, name), path.join(targetDir, name));
    manifest.extraCss = `extra-css/neo-brutalism/${version}/theme.css`;
  }

  // 合并已导入的主题，避免只发布一次新主题时把旧主题从清单里抹掉。
  try {
    const existing = JSON.parse(await readFile(path.join(staticDir, 'manifest.json'), 'utf8')) as {
      themes?: Record<string, unknown>; vendor?: Record<string, string>; extraCss?: string;
    };
    const merged: Record<string, StaticThemeEntry> = {};
    for (const [name, entry] of Object.entries(existing.themes ?? {})) {
      // 兼容只存路径的旧清单。
      if (typeof entry === 'string') merged[name] = { url: entry, modes: ['light', 'dark'] };
      else if (entry && typeof entry === 'object' && typeof (entry as StaticThemeEntry).url === 'string') {
        const value = entry as StaticThemeEntry;
        merged[name] = { url: value.url, modes: Array.isArray(value.modes) ? value.modes : ['light', 'dark'] };
      }
    }
    manifest.themes = { ...merged, ...manifest.themes };
    manifest.vendor = { ...existing.vendor, ...manifest.vendor };
    if (!manifest.extraCss && existing.extraCss) manifest.extraCss = existing.extraCss;
  } catch {
    // 首次导入没有旧清单。
  }
  await mkdir(staticDir, { recursive: true });
  await writeFile(path.join(staticDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
