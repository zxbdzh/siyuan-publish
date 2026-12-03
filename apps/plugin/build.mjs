import { copyFile, rm } from 'node:fs/promises';
import { build } from 'esbuild';

const dist = new URL('./dist/', import.meta.url);
await rm(dist, { recursive: true, force: true });
// 思源从插件目录读取 CommonJS 和同名 CSS，并自行提供 siyuan 模块。
await build({ entryPoints: ['src/index.ts'], outfile: 'dist/index.js', bundle: true,
  format: 'cjs', target: 'es2020', platform: 'browser', external: ['siyuan'] });
for (const file of ['plugin.json', 'README.md']) {
  await copyFile(new URL(file, import.meta.url), new URL(file, dist));
}
