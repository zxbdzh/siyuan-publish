import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 静态资源清单：值均为 /static 下的相对 URL，页面外壳直接拼接使用。 */
export type StaticManifest = {
  base: string;
  themes: Record<string, string>;
  vendor: Record<string, string>;
};

export type StaticTheme = { name: string; dir: string };

export type ImportStaticOptions = {
  /** 思源安装目录，含 resources/stage 与 resources/appearance。 */
  siyuanDir: string;
  dataDir: string;
  /** 额外主题（如市场安装的 Neo），默认主题从安装目录读取。 */
  themes?: readonly StaticTheme[];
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

async function importTheme(theme: StaticTheme, staticDir: string): Promise<string> {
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
  return `themes/${theme.name}/${version}/theme.css`;
}

async function importVendor(name: string, source: string, entry: string, staticDir: string): Promise<string> {
  const version = await digest(source, await listFiles(source));
  await copyInto(source, path.join(staticDir, 'vendor', name, version));
  return `vendor/${name}/${version}/${entry}`;
}

/**
 * 把思源前端资源复制到数据目录，站点本身不保存第三方样式与脚本。
 * 失败时整条导入中断，不留下半套资源。
 */
export async function importStaticAssets(options: ImportStaticOptions): Promise<StaticManifest> {
  const staticDir = path.join(options.dataDir, 'static');
  const baseSource = path.join(options.siyuanDir, 'resources/stage/build/export/base.css');

  let base: string;
  try {
    const version = await digest(path.dirname(baseSource), ['base.css']);
    await copyInto(baseSource, path.join(staticDir, 'base', version, 'base.css'));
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

  // 合并已导入的主题，避免只发布一次新主题时把旧主题从清单里抹掉。
  try {
    const existing = JSON.parse(await readFile(path.join(staticDir, 'manifest.json'), 'utf8')) as StaticManifest;
    manifest.themes = { ...existing.themes, ...manifest.themes };
    manifest.vendor = { ...existing.vendor, ...manifest.vendor };
  } catch {
    // 首次导入没有旧清单。
  }
  await mkdir(staticDir, { recursive: true });
  await writeFile(path.join(staticDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
