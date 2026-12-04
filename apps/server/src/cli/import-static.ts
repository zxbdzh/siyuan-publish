import path from 'node:path';
import { importStaticAssets, type StaticTheme } from '../static-assets.js';

// 部署时执行一次，把思源安装目录里的样式与渲染脚本复制到数据目录。
// 用法：import-static --siyuan <思源安装目录> [--theme name=path]... [--data <数据目录>] [--neo-brutalism <附加样式目录>]

function value(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function values(args: readonly string[], flag: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1]) result.push(args[++index]!);
  }
  return result;
}

const args = process.argv.slice(2);
const siyuanDir = value(args, '--siyuan');
if (!siyuanDir) {
  console.error('用法：import-static --siyuan <思源安装目录> [--theme name=path]... [--data <数据目录>] [--neo-brutalism <附加样式目录>]');
  process.exit(1);
}

const dataDir = path.resolve(value(args, '--data') ?? process.env.DATA_DIR ?? './data');
const themes: StaticTheme[] = values(args, '--theme').map((entry) => {
  const [name, dir] = entry.split('=');
  if (!name || !dir) {
    console.error(`主题参数应为 name=path：${entry}`);
    process.exit(1);
  }
  return { name, dir: path.resolve(dir) };
});

const extraCssDir = value(args, '--neo-brutalism');
const manifest = await importStaticAssets({
  siyuanDir: path.resolve(siyuanDir), dataDir, themes,
  // 源码运行位于 src/cli，构建后位于 dist/cli；两者都向上两级到包根取 assets。
  extraCssDir: extraCssDir ? path.resolve(extraCssDir) : path.resolve(import.meta.dirname, '..', '..', 'assets', 'neo-brutalism'),
});
console.log(JSON.stringify(manifest, null, 2));
