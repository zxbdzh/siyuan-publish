import { expect, it } from 'vitest';
import { DeviceSession } from '../src/session.js';

const site = 'https://share.example.test';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const jobId = '00000000-0000-4000-8000-000000000002';

it('管理权限仅在原站前台按设备、能力和申请编号取用，切换设备或解绑时清除', () => {
  let saved = '', cookie = '';
  const storage = { getItem: () => saved || null, setItem: (_key: string, value: string) => { saved = value; } };
  const fallback = { getItem: () => cookie || null, setItem: (_key: string, value: string) => { cookie = value; } };
  const open = () => new DeviceSession(storage, undefined, site, fallback);
  const session = open();
  session.bind(site, device);
  const secret = 'g'.repeat(43);
  session.rememberPermission(device, 'stats', jobId, secret);
  session.track(jobId);
  const reopened = open();
  expect(cookie).not.toContain(secret);
  expect(JSON.stringify(reopened.current)).not.toContain(secret);
  const bound = reopened.current.device!;
  expect(reopened.permission(bound, 'stats', jobId)).toBe(secret);
  expect(reopened.permission(bound, 'comments', jobId)).toBeUndefined();
  expect(reopened.permission(bound, 'stats', device.deviceId)).toBeUndefined();
  reopened.forgetDevice();
  expect(saved).not.toContain(secret);
  expect(() => reopened.rememberPermission(bound, 'comments', jobId, secret)).toThrow();
  reopened.bind(site, device);
  reopened.rememberPermission(device, 'comments', jobId, secret);
  reopened.setOrigin('https://new.example.test');
  expect(saved).not.toContain(secret);
});

it('首次打开时用安装脚本注入的默认站点预填，已有设置不被覆盖', () => {
  let saved: string | null = null;
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  const fresh = new DeviceSession(storage, undefined, `${site}/`);
  expect(fresh.current).toEqual({ origin: site });
  fresh.setOrigin('https://other.example.test');
  const reopened = new DeviceSession(storage, undefined, site);
  expect(reopened.current).toEqual({ origin: 'https://other.example.test' });
});

it('重新打开插件后可恢复原任务，切换站点时不复用设备和任务', () => {
  let saved: string | null = null;
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  const session = new DeviceSession(storage);
  session.setOrigin(site);
  session.bind(site, device);
  session.track(jobId);
  const reopened = new DeviceSession(storage);
  expect(reopened.current).toEqual({ origin: site, device, jobId });
  reopened.setOrigin(`${site}/`);
  expect(reopened.current.jobId).toBe(jobId);
  reopened.setOrigin('https://other.example.test');
  expect(new DeviceSession(storage).current).toEqual({ origin: 'https://other.example.test' });
  expect(() => reopened.bind(site, device)).toThrow();
  expect(reopened.current.device).toBeUndefined();
});

it('桌面端换端口后从兜底存储恢复设备，不必重新绑定', () => {
  // 模拟思源换本地端口：主存储（localStorage）清空，只剩 Cookie 兜底。
  let cookie: string | null = null;
  const fallback = { getItem: () => cookie, setItem: (_key: string, value: string) => { cookie = value; } };
  let saved: string | null = null;
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  const session = new DeviceSession(storage, undefined, '', fallback);
  session.setOrigin(site);
  session.bind(site, device);
  expect(JSON.parse(cookie!).device).toEqual(device);

  saved = null;
  const reopened = new DeviceSession(storage, undefined, '', fallback);
  expect(reopened.current).toEqual({ origin: site, device });
});

it('主存储已有旧会话时补写兜底，兜底失败不影响主存储', () => {
  let saved = JSON.stringify({ origin: site, device });
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  let cookie: string | null = null;
  const fallback = { getItem: () => cookie, setItem: (_key: string, value: string) => { cookie = value; } };
  expect(new DeviceSession(storage, undefined, '', fallback).current).toEqual({ origin: site, device });
  expect(JSON.parse(cookie!).device).toEqual(device);

  const broken = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  const session = new DeviceSession(storage, undefined, '', broken);
  expect(() => session.bind(site, device)).not.toThrow();
  expect(JSON.parse(saved).device).toEqual(device);
});
