import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

// 只列出站点实际会用到的类型；其余一律按二进制下载，避免浏览器误解析。
const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

/** 提供导入到 /data/static 的主题、基础样式与渲染脚本。 */
export function registerStaticRoutes(app: FastifyInstance, dataDir: string) {
  const root = path.resolve(dataDir, 'static');
  app.get<{ Params: { '*': string } }>('/static/*', async (request, reply) => {
    const notFound = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不存在');
    const wildcard = request.params['*'] ?? '';
    // 统一分隔符后再解析，防止 Windows 上反斜杠拼出的路径绕过前缀检查。
    const target = path.resolve(root, wildcard.replaceAll('\\', '/'));
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) return notFound();

    let info;
    try {
      info = await stat(target);
    } catch {
      return notFound();
    }
    if (!info.isFile()) return notFound();

    const name = path.basename(target);
    reply.header('x-content-type-options', 'nosniff')
      // 目录名带内容哈希，可以长期缓存；清单会随导入变化，只能协商缓存。
      .header('cache-control', name === 'manifest.json' ? 'no-cache' : 'public, max-age=31536000, immutable')
      .type(contentTypes[path.extname(name).toLowerCase()] ?? 'application/octet-stream');
    return reply.send(createReadStream(target));
  });
}
