import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { AppDatabase } from '../db.js';
import { createBlogDiscovery, type BlogEntry } from '../publish/blog-discovery.js';
import { blogUrl } from '../render/blog-page.js';
import { hashToken } from './auth-tokens.js';
import { createRateLimit } from './rate-limit.js';

// 首屏只画最近这些文章及其一跳邻居，其余节点由后续请求补全（R7）。
const defaultRecent = 20;
const maxRecent = 50;
// 单次响应的节点上限：手机端渲染和响应体积都要有界，超出时丢弃较旧的邻居。
const maxNodes = 120;
const aliasPattern = /^[\p{L}\p{N}_-]{1,128}$/u;

export type GraphNode = { id: string; title: string; url: string };
export type GraphLink = { source: string; target: string };
export type GraphData = { nodes: GraphNode[]; links: GraphLink[] };

type Edge = { source: string; target: string };

export function registerGraphRoutes(app: FastifyInstance, db: AppDatabase,
  config: Pick<Config, 'publicTags'>) {
  const discovery = createBlogDiscovery(db, config.publicTags ?? []);
  // 关系图是匿名端点，前端会按需多次请求，限流比搜索宽松一些。
  const limit = createRateLimit(120, 60 * 1000);
  // 出边与入边分开查，各自只走一个索引；合成一条 OR 条件会让一万篇时退化成扫描。
  // 引用目标按「块所属文章」和「文档本身」两种归属分别匹配 post_blocks 与 publications。
  const outgoingBlocks = db.prepare(`SELECT DISTINCT pr.source_publication_id AS source, pb.publication_id AS target
    FROM post_refs pr JOIN post_blocks pb ON pb.node_id = pr.ref_id
    WHERE pr.source_publication_id IN (SELECT value FROM json_each(?))`);
  const incomingBlocks = db.prepare(`SELECT DISTINCT pr.source_publication_id AS source, pb.publication_id AS target
    FROM post_blocks pb JOIN post_refs pr ON pr.ref_id = pb.node_id
    WHERE pb.publication_id IN (SELECT value FROM json_each(?))`);
  const outgoingDocuments = db.prepare(`SELECT DISTINCT pr.source_publication_id AS source, p2.id AS target
    FROM post_refs pr JOIN publications p2 ON p2.document_id = pr.ref_id AND p2.kind = 'post'
    WHERE pr.source_publication_id IN (SELECT value FROM json_each(?))`);
  const incomingDocuments = db.prepare(`SELECT DISTINCT pr.source_publication_id AS source, p2.id AS target
    FROM post_refs pr JOIN publications p2 ON p2.document_id = pr.ref_id AND p2.kind = 'post'
    WHERE p2.id IN (SELECT value FROM json_each(?))`);

  const roots = () => discovery.roots();
  const covered = (entry: BlogEntry, scope = roots()) => scope.some((root) => discovery.coveredBy(entry, root));
  // 可见性逐篇按主键回查：图端点不能为了过滤而加载全部文章，否则响应时间随总量线性增长。
  const visible = (id: string, scope = roots()): BlogEntry | undefined => {
    const entry = discovery.entryByPublication(id);
    return entry && entry.hasBody === 1 && covered(entry, scope) ? entry : undefined;
  };

  /** 与这批文章相连的全部边；两端任一是种子即收录，可见性由调用方过滤。 */
  function edgesAround(ids: readonly string[]): Edge[] {
    const json = JSON.stringify(ids);
    const rows = [
      ...outgoingBlocks.all(json), ...incomingBlocks.all(json),
      ...outgoingDocuments.all(json), ...incomingDocuments.all(json),
    ] as Edge[];
    const seen = new Set<string>();
    return rows.filter(({ source, target }) => {
      // 自己引用自己不算关系，否则图上会出现自环。
      if (source === target) return false;
      const key = `${source}\u0000${target}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * 以 seeds 为中心组一张图：先保留种子，再按更新时间补邻居，直到节点上限。
   * 未公开的一端直接丢边，不占用节点名额也不出现在响应任何字段里（AC5）。
   */
  function graphOf(seeds: readonly BlogEntry[], scope = roots()): GraphData {
    const nodes = new Map<string, BlogEntry>(seeds.map((entry) => [entry.publicationId, entry]));
    const edges = edgesAround([...nodes.keys()]);
    const neighbours = new Set<string>();
    for (const { source, target } of edges) {
      for (const id of [source, target]) if (!nodes.has(id)) neighbours.add(id);
    }
    // 邻居按更新时间排序后再截断，超限时留下的是较新的文章。
    const candidates = [...neighbours].map((id) => visible(id, scope))
      .filter((entry): entry is BlogEntry => entry !== undefined)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const entry of candidates) {
      if (nodes.size >= maxNodes) break;
      nodes.set(entry.publicationId, entry);
    }
    return {
      nodes: [...nodes.values()].map(({ publicationId, title, alias }) =>
        ({ id: publicationId, title, url: blogUrl(alias) })),
      // 两端都在最终节点集里才画这条边，避免出现指向被截断节点的悬空边。
      links: edges.filter(({ source, target }) => nodes.has(source) && nodes.has(target)),
    };
  }

  /** 图数据只含公开文章，可以短缓存；发布后最多滞后一分钟。 */
  function respond(reply: FastifyReply, data: GraphData) {
    return reply.header('cache-control', 'public, max-age=60')
      .header('x-content-type-options', 'nosniff').send(data);
  }

  const denied = (reply: FastifyReply) => {
    if (limit.allow(hashToken(reply.request.ip))) return false;
    void reply.code(429).header('x-content-type-options', 'nosniff')
      .send({ code: 429, message: '请求过于频繁。', data: null });
    return true;
  };

  app.get<{ Querystring: { recent?: unknown } }>('/api/graph', async (request, reply) => {
    if (denied(reply)) return reply;
    const raw = Number(request.query.recent ?? defaultRecent);
    const recent = Number.isInteger(raw) ? Math.min(Math.max(raw, 1), maxRecent) : defaultRecent;
    const scope = roots();
    // recent() 已按首次发布时间倒序并只取有正文的文章，这里再按根目录过滤。
    const seeds = discovery.recent(recent).filter((entry) => covered(entry, scope));
    return respond(reply, graphOf(seeds, scope));
  });

  app.get<{ Params: { alias: string } }>('/api/graph/:alias', async (request, reply) => {
    if (denied(reply)) return reply;
    const { alias } = request.params;
    const missing = () => reply.code(404).header('x-content-type-options', 'nosniff')
      .send({ code: 404, message: '文章不可用。', data: null });
    if (!aliasPattern.test(alias)) return missing();
    const scope = roots();
    const entry = discovery.entryByAlias(alias);
    const found = entry && entry.hasBody === 1 && covered(entry, scope) ? entry : undefined;
    if (!found) return missing();
    return respond(reply, graphOf([found], scope));
  });
}
