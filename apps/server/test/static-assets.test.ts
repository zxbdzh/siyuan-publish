import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { importStaticAssets, type StaticManifest } from '../src/static-assets.js';

let root: string;
let dataDir: string;
let siyuanDir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;

async function fixture(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** 最小思源安装目录：只需资源导入实际读取的路径。 */
async function makeSiyuanFixture() {
  await fixture(path.join(siyuanDir, 'resources/stage/build/export/base.css'), 'body{}');
  await fixture(path.join(siyuanDir, 'resources/stage/protyle/js/katex/katex.min.css'), '.katex{}');
  await fixture(path.join(siyuanDir, 'resources/stage/protyle/js/katex/fonts/KaTeX.woff2'), 'font');
  await fixture(path.join(siyuanDir, 'resources/stage/protyle/js/highlight.js/highlight.min.js'), 'hljs');
  await fixture(path.join(siyuanDir, 'resources/stage/protyle/js/highlight.js/styles/github.css'), '.hljs{}');
  await fixture(path.join(siyuanDir, 'resources/stage/protyle/js/mermaid/mermaid.min.js'), 'mermaid');
  await fixture(path.join(siyuanDir, 'resources/appearance/themes/daylight/theme.css'), ':root{}');
  await fixture(path.join(siyuanDir, 'resources/appearance/themes/daylight/theme.json'), '{"name":"daylight","modes":["light"]}');
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'siyuan-static-'));
  dataDir = path.join(root, 'data');
  siyuanDir = path.join(root, 'siyuan');
  await makeSiyuanFixture();
  db = await openDatabase(dataDir);
  app = buildApp({
    db, setupToken: 'fixture-setup', logger: false,
    config: { nodeEnv: 'production', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
      siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret' },
  });
  expect((await app.inject({ method: 'POST', url: '/api/setup',
    payload: { setupToken: 'fixture-setup', githubLogin: 'author' } })).statusCode).toBe(303);
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(root, { recursive: true, force: true });
});

it('把思源的基础样式、默认主题与渲染脚本按内容哈希导入数据目录', async () => {
  const manifest: StaticManifest = await importStaticAssets({ siyuanDir, dataDir });

  expect(manifest.base).toMatch(/^base\/[a-f0-9]{8}\/base\.css$/);
  expect(await readFile(path.join(dataDir, 'static', manifest.base), 'utf8')).toBe('body{}');
  expect(manifest.themes.daylight!.url).toMatch(/^themes\/daylight\/[a-f0-9]{8}\/theme\.css$/);
  expect(manifest.themes.daylight!.modes).toEqual(['light']);
  expect(manifest.vendor.katex).toMatch(/^vendor\/katex\/[a-f0-9]{8}\/katex\.min\.css$/);
  expect(manifest.vendor.highlight).toMatch(/^vendor\/highlight\/[a-f0-9]{8}\/highlight\.min\.js$/);
  expect(manifest.vendor.mermaid).toMatch(/^vendor\/mermaid\/[a-f0-9]{8}\/mermaid\.min\.js$/);

  // 主题引用的字体等相对路径必须整目录保留，脚本类资源同理。
  const katexDir = manifest.vendor.katex!.slice(0, manifest.vendor.katex!.lastIndexOf('/'));
  expect(await readdir(path.join(dataDir, 'static', katexDir))).toEqual(['fonts', 'katex.min.css']);
  const themeDir = manifest.themes.daylight!.url.slice(0, manifest.themes.daylight!.url.lastIndexOf('/'));
  expect(await readdir(path.join(dataDir, 'static', themeDir))).toEqual(['theme.css', 'theme.json']);

  // manifest 落盘，页面外壳与运维可直接读取当前版本。
  expect(JSON.parse(await readFile(path.join(dataDir, 'static/manifest.json'), 'utf8'))).toEqual(manifest);
});

it('把基础样式里的外观字体改到 /static 下', async () => {
  await fixture(path.join(siyuanDir, 'resources/stage/build/export/base.css'),
    '@font-face{src:url("../../../appearance/fonts/JetBrainsMono-2.304/JetBrainsMono-Regular.woff2")}');
  await fixture(path.join(siyuanDir, 'resources/appearance/fonts/JetBrainsMono-2.304/JetBrainsMono-Regular.woff2'), 'font');

  const manifest = await importStaticAssets({ siyuanDir, dataDir });
  const css = await app.inject(`/static/${manifest.base}`);
  expect(css.body).not.toContain('../../../appearance');
  const match = /\/static\/(appearance\/[a-f0-9]{8}\/fonts\/JetBrainsMono-2\.304\/JetBrainsMono-Regular\.woff2)/.exec(css.body);
  expect(match).not.toBeNull();
  expect((await app.inject(`/static/${match![1]}`)).statusCode).toBe(200);
});

it('重复导入同一份资源得到相同目录，避免缓存失效', async () => {
  const first = await importStaticAssets({ siyuanDir, dataDir });
  const second = await importStaticAssets({ siyuanDir, dataDir });
  expect(second).toEqual(first);
});

it('额外主题只复制样式相关文件，不带上 README 和预览图', async () => {
  const themeDir = path.join(root, 'neo');
  await fixture(path.join(themeDir, 'theme.css'), ':root{--neo:1}');
  await fixture(path.join(themeDir, 'theme.json'), '{"name":"neo"}');
  await fixture(path.join(themeDir, 'assets/logo.png'), 'png');
  await fixture(path.join(themeDir, 'README.md'), 'readme');
  await fixture(path.join(themeDir, 'preview.png'), 'png');

  const manifest = await importStaticAssets({ siyuanDir, dataDir, themes: [{ name: 'neo', dir: themeDir }] });
  const relative = manifest.themes.neo!.url.slice(0, manifest.themes.neo!.url.lastIndexOf('/'));
  expect(await readdir(path.join(dataDir, 'static', relative))).toEqual(['assets', 'theme.css', 'theme.json']);
});

it('导入 Neo 新粗野主义附加样式与纹理，写入清单', async () => {
  const extraDir = path.join(root, 'neo-brutalism');
  await fixture(path.join(extraDir, 'theme.css'), '[data-theme-mode="light"]{--_brutalism-ink: #4e4e4e}');
  await fixture(path.join(extraDir, 'noise.png'), 'png');
  await fixture(path.join(extraDir, 'COPYING'), 'fixture GPL license');
  await fixture(path.join(extraDir, 'NOTICE.md'), 'fixture source notice');
  const manifest = await importStaticAssets({ siyuanDir, dataDir, extraCssDir: extraDir });

  expect(manifest.extraCss).toMatch(/^extra-css\/neo-brutalism\/[a-f0-9]{8}\/theme\.css$/);
  expect(await readFile(path.join(dataDir, 'static', manifest.extraCss!), 'utf8')).toContain('--_brutalism-ink');
  const noise = manifest.extraCss!.replace('theme.css', 'noise.png');
  expect((await app.inject(`/static/${noise}`)).statusCode).toBe(200);
  // 读者获取样式时也应能获取随附许可，不能只在源码仓库留下声明。
  for (const [file, content] of [['COPYING', 'fixture GPL license'], ['NOTICE.md', 'fixture source notice']] as const) {
    const response = await app.inject(`/static/${manifest.extraCss!.replace('theme.css', file)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(content);
  }
});

it('未指定 Neo 附加样式时清单保持旧格式，不产生空字段', async () => {
  const manifest = await importStaticAssets({ siyuanDir, dataDir });
  expect(manifest.extraCss).toBeUndefined();
  expect(JSON.parse(await readFile(path.join(dataDir, 'static/manifest.json'), 'utf8'))).not.toHaveProperty('extraCss');
});

it('通过 /static 读取导入的样式与字体，并对带哈希路径使用不可变缓存', async () => {
  const manifest = await importStaticAssets({ siyuanDir, dataDir });

  const css = await app.inject(`/static/${manifest.base}`);
  expect(css.statusCode).toBe(200);
  expect(css.headers['content-type']).toContain('text/css');
  expect(css.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  expect(css.body).toBe('body{}');

  const fontPath = manifest.vendor.katex!.replace('katex.min.css', 'fonts/KaTeX.woff2');
  const font = await app.inject(`/static/${fontPath}`);
  expect(font.statusCode).toBe(200);
  expect(font.headers['content-type']).toBe('font/woff2');

  // 清单会随重新导入变化，不能长期缓存。
  const listed = await app.inject('/static/manifest.json');
  expect(listed.statusCode).toBe(200);
  expect(listed.headers['cache-control']).toBe('no-cache');
});

it('拒绝越出静态目录的路径', async () => {
  await importStaticAssets({ siyuanDir, dataDir });
  for (const url of ['/static/../db.sqlite', '/static/%2e%2e/db.sqlite', '/static/base/../../db.sqlite']) {
    expect((await app.inject(url)).statusCode).toBe(404);
  }
});

it('未导入资源时返回 404 而不是 500', async () => {
  expect((await app.inject('/static/base/missing/base.css')).statusCode).toBe(404);
});

it('安装目录缺少前端资源时给出明确错误', async () => {
  await rm(path.join(siyuanDir, 'resources/stage/build/export/base.css'));
  await expect(importStaticAssets({ siyuanDir, dataDir })).rejects.toThrow(/base\.css/);
});
