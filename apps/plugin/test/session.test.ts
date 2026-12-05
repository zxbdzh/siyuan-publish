import { expect, it } from 'vitest';
import { DeviceSession } from '../src/session.js';

const site = 'https://share.example.test';
const device = { deviceId: '00000000-0000-4000-8000-000000000001', deviceToken: 'a'.repeat(43) };
const jobId = '00000000-0000-4000-8000-000000000002';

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
