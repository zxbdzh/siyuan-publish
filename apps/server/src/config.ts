import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATA_DIR: z.string().min(1).default('./data'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SITE_URL: z.string().url().optional(),
  SITE_NAME: z.string().min(1).optional(),
  SITE_DESCRIPTION: z.string().trim().max(2_000).optional(),
  BLOG_HOME_DOCUMENT_ID: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).optional(),
  BLOG_PUBLIC_TAGS: z.string().default(''),
  THEME: z.string().min(1).default('daylight'),
  DARK_THEME: z.string().min(1).default('midnight'),
  // 代码高亮主题名对应思源内置 highlight.js 的 styles 目录，可带子目录（如 base16/dracula）。
  CODE_THEME: z.string().min(1).default('github'),
  CODE_DARK_THEME: z.string().min(1).default('base16/dracula'),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
});

export type Config = {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  dataDir: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  siteUrl: string | undefined;
  /** 阅读页主题；测试可以省略，app 会回退到默认主题。 */
  theme?: string | undefined;
  darkTheme?: string | undefined;
  /** 代码高亮主题；测试可以省略，页面回退到内置默认值。 */
  codeTheme?: string | undefined;
  codeDarkTheme?: string | undefined;
  siteName?: string | undefined;
  siteDescription?: string | undefined;
  homeDocumentId?: string | undefined;
  publicTags?: string[] | undefined;
  githubClientId: string | undefined;
  githubClientSecret: string | undefined;
};

/** 启动时一次性解析环境变量，错误信息直接指出缺哪项，避免运行到一半才失败。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`环境变量配置无效：${details}`);
  }

  return {
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    dataDir: path.resolve(parsed.data.DATA_DIR),
    logLevel: parsed.data.LOG_LEVEL,
    siteUrl: parsed.data.SITE_URL,
    theme: parsed.data.THEME,
    darkTheme: parsed.data.DARK_THEME,
    codeTheme: parsed.data.CODE_THEME,
    codeDarkTheme: parsed.data.CODE_DARK_THEME,
    siteName: parsed.data.SITE_NAME,
    siteDescription: parsed.data.SITE_DESCRIPTION,
    homeDocumentId: parsed.data.BLOG_HOME_DOCUMENT_ID,
    publicTags: parsed.data.BLOG_PUBLIC_TAGS.split(',').map((tag) => tag.trim()).filter(Boolean),
    githubClientId: parsed.data.GITHUB_CLIENT_ID,
    githubClientSecret: parsed.data.GITHUB_CLIENT_SECRET,
  };
}
