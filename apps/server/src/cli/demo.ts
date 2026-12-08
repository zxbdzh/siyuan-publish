import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { buildApp } from '../app.js';
import type { Config } from '../config.js';
import { openDatabase } from '../db.js';
import { hashToken, randomToken } from '../http/auth-tokens.js';
import { importStaticAssets } from '../static-assets.js';

// 用法：tsx src/cli/demo.ts [--data <目录>] [--port 5178] [--siyuan <思源安装目录>] [--site-url <公网地址>]
// 造一个能直接点开的演示站：带题头图与引用的文章、公开分享、关系图数据，只监听本机。
// 数据目录已有内容时不会重复生成，可以反复启动。

function value(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
const dataDir = resolve(value(args, '--data') ?? join(tmpdir(), 'siyuan-publish-demo'));
const port = Number(value(args, '--port') ?? 5178);
const siyuanDir = value(args, '--siyuan');
const origin = `http://127.0.0.1:${port}`;
// 分享卡的 og:image / og:url 必须是公开可访问的绝对地址，做外链预览时要换成公网地址。
const siteUrl = (value(args, '--site-url') ?? origin).replace(/\/$/, '');
const notebookId = '20261208000000-demo001';

const db = await openDatabase(dataDir);
// 演示站也需要一套主题样式；没有导入过时要求给出思源安装目录。
if (!existsSync(join(dataDir, 'static', 'manifest.json'))) {
  if (!siyuanDir) {
    console.error('缺少演示样式，请先导入：\n'
      + '  pnpm --filter @siyuan-publish/server demo --siyuan <思源安装目录>\n'
      + '思源安装目录通常形如 D:/software/SiYuan。');
    process.exit(1);
  }
  await importStaticAssets({ siyuanDir: resolve(siyuanDir), dataDir,
    extraCssDir: resolve(import.meta.dirname, '../../assets/neo-brutalism') });
  console.log('已导入思源样式。');
}

const config: Config = {
  nodeEnv: 'development', host: '127.0.0.1', port, dataDir, logLevel: 'warn',
  siteUrl, siteName: '山间笔记', authorName: '林深',
  siteDescription: '记录代码、山路与一些想不清楚的问题',
  githubClientId: 'demo', githubClientSecret: 'demo',
};
const app = buildApp({ config, db, setupToken: 'demo-token', logger: false });
const setup = await app.inject({ method: 'POST', url: '/api/setup',
  payload: { setupToken: 'demo-token', githubLogin: 'author' } });
// 数据目录已经初始化过时 setup 返回 409，重复启动按正常情况处理。
if (setup.statusCode !== 303 && setup.statusCode !== 409) {
  throw new Error(`初始化失败 ${setup.statusCode} ${setup.body}`);
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const html = (text: string) => Buffer.from(text);

/** 题头图：一张渐变的雪山图，模拟作者在思源里设置的题头图。 */
function titleImage(): Buffer {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1d3b5c"/><stop offset="0.55" stop-color="#2f6f8f"/><stop offset="1" stop-color="#8fbf9f"/>
    </linearGradient></defs>
    <rect width="1200" height="630" fill="url(#g)"/>
    <circle cx="940" cy="150" r="90" fill="#ffffff" opacity="0.16"/>
    <path d="M0 470 L300 330 L560 470 L820 300 L1200 500 L1200 630 L0 630 Z" fill="#0e1c28" opacity="0.55"/>
    <path d="M0 520 L260 420 L520 530 L780 400 L1200 560 L1200 630 L0 630 Z" fill="#0a131b" opacity="0.7"/>
  </svg>`;
  const fonts = ['C:/Windows/Fonts/msyh.ttc', '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/System/Library/Fonts/PingFang.ttc'];
  const file = fonts.find((path) => existsSync(path));
  return new Resvg(svg, { font: file ? { fontFiles: [file], loadSystemFonts: false } : {} }).render().asPng();
}

const deviceId = randomUUID();
const token = randomToken();
db.prepare('INSERT OR IGNORE INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
  .run(deviceId, '演示设备', 'desktop', hashToken(token), Date.now());
const authorization = `Bearer ${token}`;

async function upload(manifest: Record<string, unknown>, files: readonly { path: string; bytes: Buffer; type: string }[]) {
  const form = new FormData();
  form.set('manifest', JSON.stringify(manifest));
  for (const file of files) form.append('file', new Blob([file.bytes], { type: file.type }), file.path);
  const response = await fetch(`${origin}/api/publish/jobs`, { method: 'POST', headers: { authorization }, body: form });
  if (response.status !== 202) throw new Error(`上传失败 ${response.status} ${await response.text()}`);
  return (await response.json() as { data: { jobId: string } }).data.jobId;
}

async function finished(jobId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(`${origin}/api/publish/jobs/${jobId}`, { headers: { authorization } });
    const data = (await response.json() as { data: { state: string; shareUrl?: string; errorCode?: string } }).data;
    if (data.state === 'failed') throw new Error(`任务失败 ${data.errorCode}`);
    if (data.state === 'done') return data;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('任务超时');
}

await app.listen({ host: '127.0.0.1', port });

// 已生成过就跳过，避免每次启动都发一遍。
if (!db.prepare('SELECT 1 FROM posts LIMIT 1').pluck().get()) {
  db.prepare(`INSERT INTO blog_roots (id, notebook_id, path, nav_name, sort_order, enabled, created_at, updated_at)
    VALUES (?, ?, '/', '全部文章', 0, 1, 0, 0)`).run(randomUUID(), notebookId);

  // 三段正文互相引用，关系图才有边可看；被引用的段落带 data-node-id。
  const blockOfB = '20261208090001-blockb1';
  const blockOfC = '20261208090002-blockc1';
  const ridge = titleImage();
  const posts = [
    { documentId: '20261208090000-aaaaa01', title: '雾里的石阶', alias: '雾里的石阶',
      image: { path: 'assets/ridge.png', bytes: ridge },
      body: `<p>山里的雾在早上七点最厚。站在半山腰往下看，能见度不到十米，前面的石阶像被吞掉一样。</p>
<h2 id="why-walk-in-fog">为什么要在雾里走</h2>
<p>因为雾散之后的路，和雾里的路不是同一条。你按记忆走，会错；按脚下的石头走，才对。</p>
<blockquote><p>先走一段，再看地图。地图不会告诉你石阶是松的。</p></blockquote>
<p>这一点在<a data-type="block-ref" data-ref-id="${blockOfB}">工具应该沉默</a>里也提过：反馈刚好够用就好。</p>
<h2 id="three-practices">三个具体的做法</h2>
<ol><li>每走二十分钟停下来，回头确认走过的路还看得见。</li><li>不在地标不明显的地方休息。</li><li>带一块干布，雾里的石头会滑。</li></ol>` },
    { documentId: '20261208090010-aaaaa02', title: '工具应该沉默', alias: '工具应该沉默',
      body: `<p>有些工具不该被注意到。它们应该像水龙头——打开就有水，关上就不滴水。</p>
<h2 id="the-moment-noticed">被注意到的那一刻</h2>
<div data-node-id="${blockOfB}"><p>当一个工具开始让你分心，说明它在某个地方失败了：要么太慢，要么太吵。</p></div>
<p>我把这个标准也用在<a data-type="block-ref" data-ref-id="${blockOfC}">山与雾之间</a>的写法上。</p>
<h2 id="cost-of-silence">沉默的成本</h2>
<p>没有反馈，用户会怀疑它是不是没工作。所以要做的不是"没有反馈"，而是"反馈刚好够用"。</p>` },
    { documentId: '20261208090020-aaaaa03', title: '山与雾之间', alias: '山与雾之间',
      body: `<p>雾不是障碍，是另一种分辨率。它让你只能看见下一步，而不是整条路。</p>
<div data-node-id="${blockOfC}"><p>把注意力放在下一步，是走路和写代码共用的一条经验。</p></div>
<h2 id="after-fog">雾散之后</h2>
<p>九点半，雾从山脊开始退。走过的路比想象的短，但坡度比想象的陡。</p>` },
  ];

  const files: { path: string; bytes: Buffer; type: string }[] = [];
  const documents = posts.map((post, index) => {
    const bytes = html(post.body);
    files.push({ path: `docs/${post.documentId}.html`, bytes, type: 'text/html' });
    if (post.image) files.push({ path: post.image.path, bytes: post.image.bytes, type: 'image/png' });
    return {
      documentId: post.documentId, title: post.title, hpath: `/${post.title}`,
      treePath: `/${post.documentId}`, siblingOrder: index, alias: post.alias,
      htmlPath: `docs/${post.documentId}.html`, digest: digest(bytes),
      assets: post.image ? [{ path: post.image.path, hash: digest(post.image.bytes),
        size: post.image.bytes.length, mime: 'image/png' }] : [],
      summary: post.body.replace(/<[^>]+>/g, '').slice(0, 80),
      ...(post.image ? { titleImage: post.image.path } : {}),
      sourceUpdatedAt: Date.now(),
    };
  });
  // 整本范围的发布会撤下不在批次里的文章，三篇必须一次提交。
  await finished(await upload({
    protocol: 1, jobId: randomUUID(), deviceId, deviceEpoch: 0, kind: 'post',
    target: { documentId: posts[0]!.documentId, notebookId, scope: 'notebook', rootPath: '/', treePath: '/' },
    baseRevisionId: null, sourceUpdatedAt: Date.now(), documents,
  }, files));

  const shareBody = `<p>这是只发给项目组的初稿，附件里是本周的进度和两个待定的技术选择。</p>
<h2>本周完成</h2>
<ul><li>登录链路改造，去掉了一次多余的跳转。</li><li>导出任务改成后台队列，页面不再卡住。</li></ul>
<h2>待定</h2>
<p>缓存放在网关还是放在服务内部，下周定。</p>`;
  for (const [index, visibility] of (['public', 'link'] as const).entries()) {
    const documentId = `2026120809200${index}-bbbbb0${index}`;
    const bytes = html(shareBody);
    await finished(await upload({
      protocol: 2, jobId: randomUUID(), deviceId, deviceEpoch: 0, kind: 'share',
      target: { documentId, notebookId, scope: 'doc', rootPath: '/' },
      baseRevisionId: null, sourceUpdatedAt: Date.now(), access: { visibility },
      documents: [{ documentId, title: `项目周报 · 第 ${12 + index} 周`, hpath: '/项目周报',
        htmlPath: `docs/${documentId}.html`, digest: digest(bytes), assets: [],
        summary: '本周进度与两个待定的技术选择。', sourceUpdatedAt: Date.now() }],
    }, [{ path: `docs/${documentId}.html`, bytes, type: 'text/html' }]));
  }
}

const articles = db.prepare(`SELECT po.alias, po.status, r.title, r.title_image AS titleImage
  FROM posts po JOIN publications p ON p.id = po.publication_id
  JOIN revisions r ON r.id = p.current_revision_id ORDER BY po.sibling_order`).all() as
  Array<{ alias: string; status: string; title: string; titleImage: string | null }>;
const shares = db.prepare('SELECT short_id AS id, visibility FROM shares ORDER BY created_at').all() as
  Array<{ id: string; visibility: string }>;
console.log(JSON.stringify({
  首页: origin,
  // 外链预览工具要抓的就是这个域的页面，与本机地址分开列出。
  公开地址: siteUrl === origin ? '（未设置 --site-url，仅本机可访问）' : siteUrl,
  文章: articles.map(({ alias, title, titleImage }) => ({ title,
    封面: titleImage ? '题头图' : '生成的标题卡', url: `${origin}/blog/${encodeURIComponent(alias)}` })),
  分享: shares.map(({ id, visibility }) => ({ visibility, url: `${origin}/p/${id}` })),
  关系图数据: `${origin}/api/graph`,
  数据目录: dataDir,
}, null, 2));
