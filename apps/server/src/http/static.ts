import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StaticManifest } from '../static-assets.js';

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

function staticPath(root: string, file: string) {
  // Windows 反斜杠不能绕过根目录检查。资源核对和实际下载必须使用同一条路径。
  const target = path.resolve(root, file.replaceAll('\\', '/'));
  return target.startsWith(root + path.sep) ? target : undefined;
}

export type ReadingStyles = { manifest: StaticManifest; theme: string; darkTheme: string };

export async function readingStylesReady(dataDir: string, page: ReadingStyles) {
  const { base, themes, extraCss } = page.manifest;
  const light = themes?.[page.theme], dark = themes?.[page.darkTheme];
  const both = light?.modes?.includes('light') && light.modes.includes('dark');
  const files = new Set([base, light?.url, both ? light?.url : dark?.url]);
  if (extraCss) files.add(extraCss);
  const root = path.resolve(dataDir, 'static');
  for (const file of files) {
    const target = typeof file === 'string' && file && staticPath(root, file);
    if (!target) return false;
    const info = await stat(target).catch(() => undefined);
    if (!info?.isFile() || !info.size) return false;
  }
  return true;
}
/** 提供导入到 /data/static 的主题、基础样式与渲染脚本。 */
export function registerStaticRoutes(app: FastifyInstance, dataDir: string) {
  const root = path.resolve(dataDir, 'static');
  app.get<{ Params: { '*': string } }>('/static/*', async (request, reply) => {
    const notFound = () => reply.code(404).type('text/plain; charset=utf-8').send('资源不存在');
    const wildcard = request.params['*'] ?? '';
    const target = staticPath(root, wildcard);
    if (!target) return notFound();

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
