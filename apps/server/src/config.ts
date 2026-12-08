import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATA_DIR: z.string().min(1).default('./data'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SITE_URL: z.string().url().optional(),
  // 普通分享的独立访问域名；不配置时沿用 SITE_URL，博客、作者登录和管理入口始终使用 SITE_URL。
  SHARE_URL: z.string().url().optional(),
  SITE_NAME: z.string().min(1).optional(),
  SITE_DESCRIPTION: z.string().trim().max(2_000).optional(),
  // 文章署名；站点名是给读者看的品牌名，署名另开一项，未配置时回退站点名（R3）。
  AUTHOR_NAME: z.string().trim().min(1).max(200).optional(),
  BLOG_HOME_DOCUMENT_ID: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).optional(),
  BLOG_PUBLIC_TAGS: z.string().default(''),
  THEME: z.string().min(1).default('daylight'),
  DARK_THEME: z.string().min(1).default('midnight'),
  // 代码高亮主题名对应思源内置 highlight.js 的 styles 目录，可带子目录（如 base16/dracula）。
  CODE_THEME: z.string().min(1).default('github'),
  CODE_DARK_THEME: z.string().min(1).default('base16/dracula'),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  // 发布历史保留版本数；空间不足时先清理更早的版本（D33、D66）。
  HISTORY_RETENTION: z.coerce.number().int().min(1).max(1_000).default(20),
  MIN_FREE_SPACE_MB: z.coerce.number().int().min(0).default(256),
  // 评论邮箱加密与通知；未配置时评论照常提交，只是不接收邮箱通知（D43、D126）。
  MASTER_KEY: z.string().min(16).optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false'),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().email().optional(),
  AUTHOR_EMAIL: z.string().email().optional(),
  // 访问统计保留天数（D112）；过期数据按天清理，不保存完整轨迹。
  VISIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).default(90),
  // 整站备份：独立密钥加密，默认保留 7 份（D90、D125、D129）。
  BACKUP_KEY: z.string().min(16).optional(),
  BACKUP_RETENTION: z.coerce.number().int().min(1).max(365).default(7),
  BACKUP_MAX_BYTES: z.coerce.number().int().min(0).optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().min(1).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_PREFIX: z.string().default('siyuan-publish'),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true'),
  // 隔离恢复实例：只监听本机、关闭插件发布和邮件通知，供切换前核对旧数据（M5-5）。
  RESTORE_MODE: z.enum(['true', 'false']).default('false'),
  // 反向代理网段（逗号分隔的 CIDR）；只有来自这些地址的 X-Forwarded-For 才可信。
  // 不配置时 request.ip 始终取直连地址，避免直连客户端伪造来源绕过限流。
  TRUST_PROXY_CIDRS: z.string().default(''),
});

export type Config = {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  dataDir: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  siteUrl: string | undefined;
  /** 普通分享的外部根地址；未配置独立分享域名时等于 siteUrl。 */
  shareUrl?: string | undefined;
  /** 阅读页主题；测试可以省略，app 会回退到默认主题。 */
  theme?: string | undefined;
  darkTheme?: string | undefined;
  /** 代码高亮主题；测试可以省略，页面回退到内置默认值。 */
  codeTheme?: string | undefined;
  codeDarkTheme?: string | undefined;
  siteName?: string | undefined;
  siteDescription?: string | undefined;
  /** 结构化数据里的作者署名；未配置时由调用方回退到站点名。 */
  authorName?: string | undefined;
  homeDocumentId?: string | undefined;
  publicTags?: string[] | undefined;
  githubClientId: string | undefined;
  githubClientSecret: string | undefined;
  /** 每个发布对象保留的版本数；当前版本始终保留。 */
  historyRetention?: number | undefined;
  /** 数据目录最低可用空间（字节）。 */
  minFreeSpace?: number | undefined;
  /** 评论邮箱加密主密钥；缺失时不接收邮箱，也不发通知。 */
  masterKey?: string | undefined;
  smtpHost?: string | undefined;
  smtpPort?: number | undefined;
  smtpSecure?: boolean | undefined;
  smtpUser?: string | undefined;
  smtpPass?: string | undefined;
  smtpFrom?: string | undefined;
  /** 待审核评论的作者收件地址；缺失时只发留言人通知。 */
  authorEmail?: string | undefined;
  /** 访问统计保留天数。 */
  visitRetentionDays?: number | undefined;
  /** 备份包加密密钥；缺失时手动和定时备份都不可用。 */
  backupKey?: string | undefined;
  backupRetention?: number | undefined;
  backupMaxBytes?: number | undefined;
  s3Endpoint?: string | undefined;
  s3Bucket?: string | undefined;
  s3AccessKeyId?: string | undefined;
  s3SecretAccessKey?: string | undefined;
  s3Region?: string | undefined;
  s3Prefix?: string | undefined;
  s3ForcePathStyle?: boolean | undefined;
  /** 临时恢复实例：强制本机监听，关闭设备授权、插件发布和通知。 */
  restoreMode?: boolean | undefined;
  /** 受信任的反向代理网段；用于从 X-Forwarded-For 还原真实来源。 */
  trustProxy?: string[] | undefined;
};

/** 启动时一次性解析环境变量，错误信息直接指出缺哪项，避免运行到一半才失败。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`环境变量配置无效：${details}`);
  }
  // 分享域名也会进入公开链接；生产环境必须 HTTPS，避免生成明文分享地址。
  if (parsed.data.NODE_ENV === 'production' && parsed.data.SHARE_URL
      && new URL(parsed.data.SHARE_URL).protocol !== 'https:') {
    throw new Error('环境变量配置无效：SHARE_URL 在生产环境必须使用 HTTPS。');
  }

  return {
    nodeEnv: parsed.data.NODE_ENV,
    // 临时恢复实例默认可能带 HOST=0.0.0.0，这里强制回环，避免旧数据暴露到公网。
    host: parsed.data.RESTORE_MODE === 'true' ? '127.0.0.1' : parsed.data.HOST,
    port: parsed.data.PORT,
    dataDir: path.resolve(parsed.data.DATA_DIR),
    logLevel: parsed.data.LOG_LEVEL,
    siteUrl: parsed.data.SITE_URL,
    shareUrl: parsed.data.SHARE_URL ?? parsed.data.SITE_URL,
    theme: parsed.data.THEME,
    darkTheme: parsed.data.DARK_THEME,
    codeTheme: parsed.data.CODE_THEME,
    codeDarkTheme: parsed.data.CODE_DARK_THEME,
    siteName: parsed.data.SITE_NAME,
    siteDescription: parsed.data.SITE_DESCRIPTION,
    authorName: parsed.data.AUTHOR_NAME,
    homeDocumentId: parsed.data.BLOG_HOME_DOCUMENT_ID,
    publicTags: parsed.data.BLOG_PUBLIC_TAGS.split(',').map((tag) => tag.trim()).filter(Boolean),
    githubClientId: parsed.data.GITHUB_CLIENT_ID,
    githubClientSecret: parsed.data.GITHUB_CLIENT_SECRET,
    historyRetention: parsed.data.HISTORY_RETENTION,
    minFreeSpace: parsed.data.MIN_FREE_SPACE_MB * 1024 * 1024,
    masterKey: parsed.data.MASTER_KEY,
    smtpHost: parsed.data.SMTP_HOST,
    smtpPort: parsed.data.SMTP_PORT,
    smtpSecure: parsed.data.SMTP_SECURE === 'true',
    smtpUser: parsed.data.SMTP_USER,
    smtpPass: parsed.data.SMTP_PASS,
    smtpFrom: parsed.data.SMTP_FROM,
    authorEmail: parsed.data.AUTHOR_EMAIL,
    visitRetentionDays: parsed.data.VISIT_RETENTION_DAYS,
    backupKey: parsed.data.BACKUP_KEY,
    backupRetention: parsed.data.BACKUP_RETENTION,
    backupMaxBytes: parsed.data.BACKUP_MAX_BYTES,
    s3Endpoint: parsed.data.S3_ENDPOINT,
    s3Bucket: parsed.data.S3_BUCKET,
    s3AccessKeyId: parsed.data.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: parsed.data.S3_SECRET_ACCESS_KEY,
    s3Region: parsed.data.S3_REGION,
    s3Prefix: parsed.data.S3_PREFIX,
    s3ForcePathStyle: parsed.data.S3_FORCE_PATH_STYLE === 'true',
    restoreMode: parsed.data.RESTORE_MODE === 'true',
    trustProxy: parsed.data.TRUST_PROXY_CIDRS.split(',').map((entry) => entry.trim()).filter(Boolean),
  };
}
