import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'cheerio';
import { sha256HexSchema } from '@siyuan-publish/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db.js';
import type { registerAuthorAuthRoutes } from './author-auth.js';

const shortIdPattern = /^[A-Za-z0-9_-]{22}$/;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const shareRevisions = `FROM shares s JOIN publications p ON p.id = s.publication_id
  JOIN revisions r ON r.id = p.current_revision_id AND r.publication_id = p.id`;
const canReadShare = `s.short_id = ? AND p.kind = 'share' AND s.visibility = 'link' AND r.state = 'active'
  AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)`;
const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function privateResponse(reply: FastifyReply) {
  return reply.header('cache-control', 'private, no-store').header('x-robots-tag', 'noindex')
    .header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');
}

function page(title: string, article: string | null, nonce: string) {
  const text = title.replace(/[&<>]/g, (value) => escapes[value]!);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text}</title>
<style nonce="${nonce}">
  :root {
    color-scheme: light dark;
    --paper: #faf8f3;
    --surface: #f0ede5;
    --ink: #292722;
    --muted: #605c54;
    --line: #d8d3c7;
    --accent: #245a63;
    --highlight: #f1e4ba;
    --serif: 'Songti SC', 'Noto Serif CJK SC', 'Noto Serif SC', SimSun, serif;
    font: 100%/1.8 system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #211f1b;
      --surface: #2c2923;
      --ink: #eeeae1;
      --muted: #bfb9ad;
      --line: #484338;
      --accent: #9bcfd2;
      --highlight: #51452b;
    }
  }
  body {
    margin: 0;
    border-block-start: 3px solid var(--accent);
    color: var(--ink);
    background: var(--paper);
  }
  main {
    max-inline-size: 42rem;
    margin-inline: auto;
    padding: clamp(2.75rem, 8vw, 6rem) clamp(1.25rem, 5vw, 2rem) 5rem;
    overflow-wrap: anywhere;
  }
  .page-title {
    margin: 0;
    font: 700 clamp(2rem, 1.65rem + 2vw, 3.25rem)/1.25 var(--serif);
    text-wrap: balance;
  }
  article {
    margin-block-start: clamp(1.5rem, 4vw, 2.25rem);
    border-block-start: 1px solid var(--line);
    padding-block-start: clamp(1.5rem, 4vw, 2.25rem);
    font-size: clamp(1.0625rem, 1rem + .2vw, 1.125rem);
    line-height: 1.9;
  }
  article :where(p, ul, ol, blockquote, pre, .table-scroll, hr) { margin: 0 0 1.2em; }
  article :where(h1, h2, h3, h4, h5, h6) {
    margin: 1.6em 0 .55em;
    line-height: 1.4;
    scroll-margin-block-start: 1.25rem;
  }
  article > :first-child { margin-block-start: 0; }
  article :where(h1, h2) { font: 700 1.5em/1.4 var(--serif); }
  article h3 { font-size: 1.2em; }
  article :where(h4, h5, h6) { font-size: 1em; }
  article :where(ul, ol) { padding-inline-start: 1.55em; }
  article li :where(ul, ol) { margin-block-end: 0; }
  article hr { border: 0; border-block-start: 1px solid var(--line); }
  article blockquote {
    padding: .65em 1em;
    border-inline-start: 3px solid var(--accent);
    background: var(--surface);
  }
  article blockquote > :last-child { margin-block-end: 0; }
  article a[href] { color: var(--accent); text-underline-offset: .2em; }
  article a[href]:hover { text-decoration-thickness: .125em; }
  article :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  article .ref-unavailable { color: var(--muted); text-decoration: underline dotted; text-underline-offset: .2em; }
  article img { max-inline-size: 100%; height: auto; border-radius: .35rem; vertical-align: middle; }
  article a[href^='/assets/'] {
    display: inline-block;
    box-sizing: border-box;
    max-inline-size: 100%;
    min-block-size: 2.75rem;
    padding: .375rem .75rem;
    border: 1px solid var(--line);
    border-radius: .35rem;
    background: var(--surface);
  }
  article code { font: .88em/1.65 ui-monospace, Consolas, monospace; }
  article :not(pre) > code { padding: .1em .3em; border-radius: .2rem; background: var(--surface); }
  article pre, article .table-scroll {
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: .35rem;
  }
  article pre { padding: .9rem 1rem; background: var(--surface); font: .9em/1.65 ui-monospace, Consolas, monospace; }
  article pre code { font: inherit; }
  article table { inline-size: 100%; border-collapse: collapse; table-layout: fixed; font-size: .94em; }
  article th, article td { padding: .6em .85em; vertical-align: top; text-align: start; overflow-wrap: anywhere; }
  article :where(th, td) pre { max-inline-size: 100%; overflow-x: auto; }
  article th { background: var(--surface); }
  article tr + tr, article :is(thead, tbody) + :is(tbody, tfoot) { border-block-start: 1px solid var(--line); }
  article mark { color: var(--ink); background: var(--highlight); }
  .unavailable {
    box-sizing: border-box;
    min-block-size: calc(100svh - 3px);
    display: grid;
    align-content: center;
    text-align: center;
  }
  .unavailable .page-title { font-size: clamp(1.875rem, 1.55rem + 1.4vw, 2.75rem); }
  .unavailable .page-title::before {
    content: '';
    display: block;
    inline-size: 2rem;
    margin: 0 auto 1.5rem;
    border-block-start: 2px solid var(--accent);
  }
  .unavailable p { margin-block: .85rem 0; color: var(--muted); }
</style>
</head>
<body>${article === null ? `<main class="unavailable">
  <h1 class="page-title">${text}</h1>
  <p>请向分享者获取有效链接。</p>
</main>` : `<main>
  <header><h1 class="page-title">${text}</h1></header>
  <article>${article}</article>
</main>`}</body>
</html>`;
}

function shareBody(html: string, shortId: string) {
  const $ = load(html, {}, false);
  // 附件地址必须携带当前分享凭据，内容哈希本身不代表访问权限。
  for (const [tag, attr] of [['img', 'src'], ['a', 'href']] as const) {
    $(`${tag}[${attr}^="/assets/"]`).each((_, element) => {
      const node = $(element);
      node.attr(attr, `${node.attr(attr)}?share=${shortId}`);
    });
  }
  // 滚动容器单独接受键盘焦点，表格本身保留原生表头与单元格语义。
  $('table').wrap('<div class="table-scroll" role="region" aria-label="表格" tabindex="0"></div>');
  $('pre').attr('tabindex', '0');
  return $.html();
}

export function registerShareRoutes(app: FastifyInstance, db: AppDatabase, dataDir: string,
  authorAuth: ReturnType<typeof registerAuthorAuthRoutes>) {
  const findPage = db.prepare(`SELECT r.title, r.html ${shareRevisions} WHERE ${canReadShare}`);
  const findAsset = db.prepare(`SELECT a.mime, a.storage_key AS storageKey, a.size ${shareRevisions}
    JOIN revision_assets ra ON ra.revision_id = r.id
    JOIN assets a ON a.hash = ra.asset_hash
    WHERE ${canReadShare} AND a.hash = ? LIMIT 1`);
  const revoke = db.prepare('UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE publication_id = ?');

  app.get<{ Params: { shortId: string } }>('/p/:shortId', async (request, reply) => {
    const { shortId } = request.params;
    const share = shortIdPattern.test(shortId) ? findPage.get(shortId, Date.now()) as { title: string; html: string } | undefined : undefined;
    const nonce = randomBytes(16).toString('base64');
    privateResponse(reply).type('text/html; charset=utf-8').header('content-security-policy',
      `default-src 'none'; img-src 'self' https: http:; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    if (!share) return reply.code(404).send(page('分享不可用', null, nonce));
    return reply.send(page(share.title, shareBody(share.html, shortId), nonce));
  });

  app.get<{ Params: { hash: string; filename: string }; Querystring: { share?: unknown } }>(
    '/assets/:hash/:filename', async (request, reply) => {
      const { hash, filename } = request.params;
      const { share } = request.query;
      privateResponse(reply).header('content-security-policy', "default-src 'none'; sandbox");
      const missing = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不可用');
      if (typeof share !== 'string' || !shortIdPattern.test(share) || !sha256HexSchema.safeParse(hash).success) return missing();
      const asset = findAsset.get(share, Date.now(), hash) as { mime: string; storageKey: string; size: number } | undefined;
      if (!asset) return missing();
      let file;
      try {
        file = await open(join(dataDir, asset.storageKey), 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing();
        throw error;
      }
      // 用户上传的 HTML、SVG 等主动内容只能下载，文件名只用于下载提示。
      const inline = inlineImages.has(asset.mime);
      const encoded = encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
      return reply.type(inline ? asset.mime : 'application/octet-stream').header('content-length', asset.size)
        .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`)
        .send(file.createReadStream());
    });

  app.patch<{ Params: { id: string } }>('/api/shares/:id', { bodyLimit: 4096 }, async (request, reply) => {
    privateResponse(reply);
    const fail = (status: number, code: string, message: string) =>
      reply.code(status).send({ code, message, data: null, requestId: request.id });
    if (!authorAuth.getAuthor(request)) return fail(401, 'AUTH_REQUIRED', '请使用 GitHub 登录。');
    if (!authorAuth.isSiteJsonWrite(request)) return fail(403, 'CSRF_CHECK_FAILED', '请从本站提交。');
    if (!z.object({ revoked: z.literal(true) }).strict().safeParse(request.body).success) {
      return fail(400, 'BAD_REQUEST', '请提供有效的撤销请求。');
    }
    if (!revoke.run(Date.now(), request.params.id).changes) return fail(404, 'NOT_FOUND', '找不到该分享。');
    return { code: 0, message: '', data: null, requestId: request.id };
  });
}
