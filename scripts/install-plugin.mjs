#!/usr/bin/env node
// 把插件安装到思源工作区并启用，避免手动复制目录和点选集市。
// 站点地址通过构建期常量预填，每台设备仍需在插件里获取短码并授权。
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const pluginName = 'siyuan-publish';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDist = join(repoRoot, 'apps/plugin/dist');

// pnpm 会把 `--` 原样传给脚本，先剥掉再解析。
const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv[0] === '--' ? argv.slice(1) : argv, options: {
  workspace: { type: 'string' },
  kernel: { type: 'string', default: 'http://127.0.0.1:6806' },
  site: { type: 'string', default: '' },
  'no-build': { type: 'boolean', default: false },
} });

if (!values.workspace) {
  console.error('用法：pnpm plugin:install -- --workspace <思源工作区> [--kernel http://127.0.0.1:6806] [--site <发布站地址>] [--no-build]');
  process.exit(1);
}

const workspace = resolve(values.workspace);
const confPath = join(workspace, 'conf/conf.json');
if (!existsSync(confPath)) {
  console.error(`找不到思源工作区配置：${confPath}`);
  process.exit(1);
}

const conf = JSON.parse(await readFile(confPath, 'utf8'));
const token = conf.api?.token;
if (!token) {
  console.error('工作区 conf.json 里没有 api.token，请先在思源「设置 → 关于」复制 API token。');
  process.exit(1);
}
// 桌面端只有开启集市信任才会加载第三方插件；这里不替用户改安全设置，只提示。
if (!conf.bazaar?.trust) {
  console.warn('警告：bazaar.trust 为 false，思源不会加载第三方插件。请在「设置 → 集市」开启信任后重启思源。');
}

if (!values['no-build']) {
  console.log(`构建插件${values.site ? `（默认站点 ${values.site}）` : ''}…`);
  // Windows 上 Node 不能直接 spawn pnpm.cmd，交给 shell 解析。
  execSync('pnpm --filter @siyuan-publish/plugin build',
    { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, SIYUAN_PUBLISH_SITE: values.site } });
}

const target = join(workspace, 'data/plugins', pluginName);
await cp(pluginDist, target, { recursive: true, force: true });
console.log(`插件已复制到 ${target}`);

const kernel = values.kernel.replace(/\/+$/, '');
const call = async (path, body) => {
  const response = await fetch(kernel + path, {
    method: 'POST',
    headers: {
      authorization: `Token ${token}`,
      'content-type': 'application/json',
      // 思源对写接口做来源校验，安装脚本按本机内核地址补齐。
      origin: kernel,
      referer: `${kernel}/`,
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} → ${response.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};

const enabled = await call('/api/petal/setPetalEnabled', { packageName: pluginName, enabled: true, app: 'desktop' });
if (enabled.code !== 0) throw new Error(`启用插件失败：${enabled.msg}`);

console.log('插件已启用。打开思源顶栏「发布当前文档」，填写或确认站点地址后获取设备短码。');
if (values.site) console.log(`默认站点：${values.site}`);
