import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { build } from 'esbuild';
const pluginDir = new URL('./', import.meta.url);
const dist = new URL('./dist/', pluginDir);
await rm(dist, { recursive: true, force: true });
// 思源从插件目录读取 CommonJS 和同名 CSS，并自行提供 siyuan 模块。
// 安装脚本可用 SIYUAN_PUBLISH_SITE 注入默认站点地址，首次打开插件时预填。
const defaultSite = process.env.SIYUAN_PUBLISH_SITE?.trim() ?? '';
// 版本号在构建时注入，更新提示比对的就是包里的真实版本。
const manifest = JSON.parse(await readFile(new URL('./plugin.json', pluginDir), 'utf8'));
await build({ entryPoints: ['src/index.ts'], outfile: 'dist/index.js', bundle: true,
  format: 'cjs', target: 'es2020', platform: 'browser', external: ['siyuan'],
  define: { __DEFAULT_SITE__: JSON.stringify(defaultSite), __PLUGIN_VERSION__: JSON.stringify(manifest.version) } });
await build({ entryPoints: ['src/kernel.ts'], outfile: 'dist/kernel.js', bundle: true,
  format: 'cjs', target: 'es2020', platform: 'browser' });

for (const file of ['plugin.json', 'README.md', 'README_zh_CN.md', 'icon.png', 'preview.png', 'THIRD_PARTY_LICENSES.txt']) {
  await copyFile(new URL(file, pluginDir), new URL(file, dist));
}
await copyFile(new URL('../../LICENSE', pluginDir), new URL('LICENSE', dist));
await copyFile(new URL('./src/index.css', pluginDir), new URL('./index.css', dist));
const i18nSource = new URL('./src/i18n/', pluginDir);
await mkdir(new URL('./i18n/', dist), { recursive: true });
await cp(i18nSource, new URL('./i18n/', dist), { recursive: true });

// 集市包只含运行时文件，使用纯 JavaScript 压缩以兼容 Windows/Linux 构建环境。
const packageManifest = JSON.parse(await readFile(new URL('./package.json', pluginDir), 'utf8'));
if (manifest.version !== packageManifest.version) {
  throw new Error(`插件版本不一致：plugin.json=${manifest.version}，package.json=${packageManifest.version}`);
}

const zipPath = new URL('./package.zip', pluginDir);
const zipFiles = {};
const collectFiles = async (directory, prefix = '') => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const filePath = join(directory, entry.name);
    if (entry.isDirectory()) await collectFiles(filePath, relative);
    else if (entry.isFile()) zipFiles[relative] = await readFile(filePath);
  }
};
await collectFiles(fileURLToPath(dist));
await writeFile(zipPath, zipSync(zipFiles, { level: 9 }));
