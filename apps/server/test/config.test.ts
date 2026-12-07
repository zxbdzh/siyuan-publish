import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

it('未配置 SHARE_URL 时分享地址沿用站点地址', () => {
  const config = loadConfig({ SITE_URL: 'https://publish.example.test' } as NodeJS.ProcessEnv);
  expect(config.siteUrl).toBe('https://publish.example.test');
  expect(config.shareUrl).toBe('https://publish.example.test');
});

it('配置 SHARE_URL 后分享地址独立，生产环境要求 HTTPS', () => {
  const config = loadConfig({ SITE_URL: 'https://publish.example.test',
    SHARE_URL: 'https://share.example.test' } as NodeJS.ProcessEnv);
  expect(config.shareUrl).toBe('https://share.example.test');
  expect(() => loadConfig({ NODE_ENV: 'production', SITE_URL: 'https://publish.example.test',
    SHARE_URL: 'http://share.example.test' } as NodeJS.ProcessEnv)).toThrow('HTTPS');
});
