// 订阅与收录文件：只输出标题、摘要和原文链接，不输出完整正文（D131）。
export type FeedPost = { alias: string; title: string; summary: string;
  publishedAt: number | null; updatedAt: number | null };
export type FeedSite = { name: string; url: string; description: string };

const replacements: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = (value: string) => value.replace(/[&<>"']/g, (char) => replacements[char] ?? char);
const postUrl = (site: FeedSite, post: FeedPost) => `${site.url}/blog/${encodeURIComponent(post.alias)}`;
// 上游缺摘要时会用标题兜底，订阅源里不再重复一遍标题。
const summaryOf = (post: FeedPost) => (post.summary && post.summary !== post.title ? post.summary : '');
const dateOf = (post: FeedPost) => post.publishedAt ?? post.updatedAt;

export function renderRss(site: FeedSite, posts: readonly FeedPost[]) {
  const items = posts.map((post) => {
    const link = postUrl(site, post);
    const date = dateOf(post);
    const summary = summaryOf(post);
    return `  <item>
    <title>${xml(post.title)}</title>
    <link>${xml(link)}</link>
    <guid isPermaLink="true">${xml(link)}</guid>${date ? `\n    <pubDate>${new Date(date).toUTCString()}</pubDate>` : ''}${summary ? `\n    <description>${xml(summary)}</description>` : ''}
  </item>`;
  }).join('\n');
  const updated = posts.map(dateOf).filter((value): value is number => value !== null).sort((a, b) => b - a)[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>${xml(site.name)}</title>
  <link>${xml(`${site.url}/`)}</link>
  <description>${xml(site.description)}</description>
  <language>zh-CN</language>${updated ? `\n  <lastBuildDate>${new Date(updated).toUTCString()}</lastBuildDate>` : ''}
  <atom:link href="${xml(`${site.url}/feed.xml`)}" rel="self" type="application/rss+xml"/>
${items}
</channel>
</rss>
`;
}

export function renderAtom(site: FeedSite, posts: readonly FeedPost[]) {
  const entries = posts.map((post) => {
    const link = postUrl(site, post);
    const date = dateOf(post);
    const summary = summaryOf(post);
    return `  <entry>
    <title>${xml(post.title)}</title>
    <id>${xml(link)}</id>
    <link href="${xml(link)}"/>
    <updated>${new Date(date ?? Date.now()).toISOString()}</updated>${summary ? `\n    <summary>${xml(summary)}</summary>` : ''}
  </entry>`;
  }).join('\n');
  const updated = posts.map(dateOf).filter((value): value is number => value !== null).sort((a, b) => b - a)[0];
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${xml(site.name)}</title>
  <id>${xml(`${site.url}/`)}</id>
  <link href="${xml(`${site.url}/atom.xml`)}" rel="self"/>
  <link href="${xml(`${site.url}/`)}"/>
  <updated>${new Date(updated ?? Date.now()).toISOString()}</updated>
${entries}
</feed>
`;
}

export function renderSitemap(site: FeedSite, posts: readonly FeedPost[]) {
  const urls = [`  <url><loc>${xml(`${site.url}/`)}</loc></url>`, ...posts.map((post) => {
    const date = dateOf(post);
    return `  <url><loc>${xml(postUrl(site, post))}</loc>${date ? `<lastmod>${new Date(date).toISOString().slice(0, 10)}</lastmod>` : ''}</url>`;
  })].join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

export function renderRobots(site: FeedSite) {
  return `User-agent: *
Allow: /
Disallow: /admin
Disallow: /api

Sitemap: ${site.url}/sitemap.xml
`;
}
