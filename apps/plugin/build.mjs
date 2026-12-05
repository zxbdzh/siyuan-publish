import { copyFile, rm } from 'node:fs/promises';
import { build } from 'esbuild';

const dist = new URL('./dist/', import.meta.url);
await rm(dist, { recursive: true, force: true });
// 思源从插件目录读取 CommonJS 和同名 CSS，并自行提供 siyuan 模块。
// 安装脚本可用 SIYUAN_PUBLISH_SITE 注入默认站点地址，首次打开插件时预填。
const defaultSite = process.env.SIYUAN_PUBLISH_SITE?.trim() ?? '';
await build({ entryPoints: ['src/index.ts'], outfile: 'dist/index.js', bundle: true,
  format: 'cjs', target: 'es2020', platform: 'browser', external: ['siyuan'],
  define: { __DEFAULT_SITE__: JSON.stringify(defaultSite) } });
for (const file of ['plugin.json', 'README.md']) {
  await copyFile(new URL(file, import.meta.url), new URL(file, dist));
}
