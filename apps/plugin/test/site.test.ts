import { expect, it, vi } from 'vitest';
import { PublishSite } from '../src/site.js';

const deviceToken = 'a'.repeat(43);
const deviceId = '00000000-0000-4000-8000-000000000001';

it('短码确认后才获得设备凭据，撤销后的请求提示重新绑定', async () => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: {
      userCode: 'ABCD-2345', deviceCode: 'b'.repeat(43), expiresAt: Date.now() + 60_000,
      verificationUrl: 'https://share.example.test/admin/devices',
    } }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ code: 'AUTHORIZATION_PENDING' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { deviceId, deviceToken } }))
    .mockResolvedValueOnce(Response.json({ code: 'DEVICE_REVOKED' }, { status: 401 }));
  const site = new PublishSite('https://share.example.test/', transport);
  const pairing = await site.startPairing('合成设备', 'desktop');
  expect(pairing.userCode).toBe('ABCD-2345');
  expect(pairing.verificationUrl).toBe('https://share.example.test/admin/devices');
  expect(await site.claimPairing(pairing.deviceCode)).toBeNull();
  const device = await site.claimPairing(pairing.deviceCode);
  expect(device).toEqual({ deviceId, deviceToken });
  await expect(site.checkDevice(device!)).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  expect(new Headers(transport.mock.calls[3]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
  expect(transport.mock.calls.every(([, options]) => options?.credentials === 'omit' && options.redirect === 'error')).toBe(true);
});

it('拒绝把设备授权引导到另一站点', async () => {
  const site = new PublishSite('https://share.example.test', async () => Response.json({ code: 0, data: {
    userCode: 'ABCD-2345', deviceCode: 'b'.repeat(43), expiresAt: Date.now() + 60_000,
    verificationUrl: 'https://another.example.test/admin/devices',
  } }));
  await expect(site.startPairing('合成设备', 'desktop')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  expect(() => new PublishSite('http://share.example.test')).toThrow('HTTPS');
});

it('读取文章自动更新状态，文档不是文章时返回 null，并可手动恢复', async () => {
  const payload = { documentId: '20261204120000-doc0001', alias: 'post', status: 'active', autoUpdatePaused: true };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 0, data: payload }))
    .mockResolvedValueOnce(Response.json({ code: 'NOT_FOUND' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ...payload, autoUpdatePaused: false } }));
  const site = new PublishSite('https://share.example.test', transport);
  const device = { deviceId, deviceToken };
  expect(await site.getPostState(device, '20261204120000-doc0001')).toEqual(payload);
  expect(await site.getPostState(device, '20261204120000-doc0002')).toBeNull();
  expect(await site.resumeAutoUpdate(device, '20261204120000-doc0001')).toMatchObject({ autoUpdatePaused: false });
  expect(transport.mock.calls[2]?.[1]?.method).toBe('POST');
  expect(new Headers(transport.mock.calls[2]?.[1]?.headers).get('authorization')).toBe(`Bearer ${deviceToken}`);
});
