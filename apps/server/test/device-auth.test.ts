import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';

const siteUrl = 'https://publish.example.test';
const config: Config = {
  nodeEnv: 'production', host: '127.0.0.1', port: 8080, dataDir: '', logLevel: 'silent',
  siteUrl, githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
};
const device = { name: '工作电脑', platform: 'Windows' };
let dataDir: string;
let db: AppDatabase;
let app: ReturnType<typeof buildApp>;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-device-'));
  db = await openDatabase(dataDir);
  // 焚毁会话密钥和静态资源都写 dataDir，测试 app 必须指到本次临时目录。
  config.dataDir = dataDir;
  const githubFetch = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'fixture-access' }))
    .mockResolvedValueOnce(Response.json({ id: 42, login: 'author' }));
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false, githubFetch });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: { setupToken: 'fixture-setup', githubLogin: 'author' } })).statusCode).toBe(303);
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

function requestPairing(payload = device, remoteAddress = '127.0.0.1') {
  return app.inject({ method: 'POST', url: '/api/auth/device/start', payload, remoteAddress });
}

it('插件可以申请设备授权，并得到用途分离的短码和领取凭据', async () => {
  const response = await requestPairing();
  expect(response.statusCode).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toMatchObject({ code: 0, data: {
    userCode: expect.stringMatching(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/),
    deviceCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    verificationUrl: 'https://publish.example.test/admin/devices',
    expiresIn: 600,
  } });
  expect(response.json().data.deviceToken).toBeUndefined();
});

async function authorCookie(loginUrl = '/auth/github', destination = '/admin') {
  const start = await app.inject(loginUrl);
  const state = new URL(start.headers.location!).searchParams.get('state');
  const verifier = String(start.headers['set-cookie']).split(';')[0]!;
  const callback = await app.inject({
    url: `/auth/github/callback?state=${state}&code=fixture-code`, headers: { cookie: verifier },
  });
  expect(callback.statusCode).toBe(303);
  expect(callback.headers.location).toBe(destination);
  const session = [callback.headers['set-cookie']].flat().find((cookie) => cookie?.startsWith('__Host-siyuan-session='));
  return session!.split(';')[0]!;
}

async function pairing() {
  const response = await requestPairing();
  expect(response.statusCode).toBe(201);
  return response.json().data as { userCode: string; deviceCode: string; expiresAt: number };
}

function manage(action: 'preview' | 'approve', userCode: string, cookie?: string, origin = siteUrl) {
  return app.inject({ method: 'POST', url: `/api/auth/device/${action}`, payload: { userCode },
    headers: { ...(cookie ? { cookie } : {}), origin },
  });
}

function claim(deviceCode: string) {
  return app.inject({ method: 'POST', url: '/api/auth/device/token', payload: { deviceCode } });
}

it('独立管理权限只可由网页作者批准一次，设备和自动发布凭据都不能代替管理凭据', async () => {
  const pending = await pairing(), cookie = await authorCookie();
  await manage('approve', pending.userCode, cookie);
  const { deviceId, deviceToken } = (await claim(pending.deviceCode)).json().data;
  const deviceHeaders = { authorization: 'Bearer ' + deviceToken };
  const author = { cookie, origin: siteUrl };
  const request = (scope: string) => app.inject({ url: '/api/device/management', method: 'POST', headers: deviceHeaders, payload: { scope } });
  const action = (id: string, decision: string, headers: Record<string,string> = author) =>
    app.inject({ url: '/api/devices/' + deviceId + '/management', method: 'POST', headers, payload: { id, decision } });
  const stats = (token: string) => app.inject({ url: '/api/stats', headers: { authorization: 'Bearer ' + token } });
  const list = () => app.inject({ url: '/api/device/management', headers: deviceHeaders });
  expect((await list()).json().data).toEqual({ permissions: [] });
  expect((await request('admin')).statusCode).toBe(400);
  const { id, token } = (await request('stats')).json().data;
  expect((await stats(token)).statusCode).toBe(401);
  expect((await action(id,'approve',deviceHeaders)).statusCode).toBe(401);
  expect((await action(id,'approve',{cookie, origin:'https://wrong.test'})).statusCode).toBe(403);
  expect((await action(id,'approve')).statusCode).toBe(200);
  expect((await action(id,'approve')).statusCode).toBe(409);
  expect((await stats(deviceToken)).statusCode).toBe(401);
  expect((await stats(token)).statusCode).toBe(200);
  expect((await list()).body).not.toContain(token);
  expect((await list()).json().data.permissions).toMatchObject([{ id, scope: 'stats', approved: true }]);
  const page = await app.inject({ url: '/api/devices', headers: {cookie} });
  expect(page.body).not.toContain(token);
  expect(page.json().data[0]).toMatchObject({ autoPublish: false, permissions: [{ id, scope: 'stats' }] });
  const other = (await request('comments')).json().data;
  db.prepare('UPDATE device_permissions SET expires_at = 0 WHERE id = ?').run(other.id);
  expect((await action(other.id,'approve')).statusCode).toBe(409);
  const comments = (await request('comments')).json().data;
  expect((await action(comments.id,'approve')).statusCode).toBe(200);
  expect((await stats(comments.token)).statusCode).toBe(401);
  expect((await action(comments.id,'revoke')).statusCode).toBe(200);
  expect((await stats(token)).statusCode).toBe(200);
  expect((await action(id,'revoke')).statusCode).toBe(200);
  expect((await stats(token)).statusCode).toBe(401);
  expect((await action(id,'approve')).statusCode).toBe(409);
  const next = (await request('stats')).json().data;
  expect((await action(next.id,'approve')).statusCode).toBe(200);
  expect((await stats(token)).statusCode).toBe(401);
  await app.inject({ url: '/api/devices/' + deviceId + '/revoke', method: 'POST', headers: author, payload: {} });
  expect((await stats(next.token)).statusCode).toBe(401);
  expect((await list()).statusCode).toBe(401);
});

it('移动端绑定可申请管理权限，但不能指定为自动发布设备', async () => {
  const cookie = await authorCookie();
  const pending = (await requestPairing({ name: '手机', platform: 'mobile' })).json().data;
  await manage('approve', pending.userCode, cookie);
  const { deviceId, deviceToken } = (await claim(pending.deviceCode)).json().data;
  expect((await app.inject({ method: 'POST', url: '/api/devices/' + deviceId + '/auto-publish',
    headers: { cookie, origin: siteUrl }, payload: {} })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/api/device/management',
    headers: { authorization: 'Bearer ' + deviceToken }, payload: { scope: 'topics' } })).statusCode).toBe(201);
});
it('连接检测只返回站点标识与绑定能力，不创建授权请求', async () => {
  const response = await app.inject('/api/auth/device/info');
  expect(response.statusCode).toBe(200);
  expect(response.json().data).toEqual({ service: 'siyuan-publish', origin: siteUrl, pairingReady: true });
  expect(db.prepare('SELECT count(*) FROM device_authorizations').pluck().get()).toBe(0);
});

it('站点状态只供有效设备，备份失败仍标出上次成功的快照且不泄露路径或错误', async () => {
  const pending = await pairing(), cookie = await authorCookie();
  await manage('approve', pending.userCode, cookie);
  const { deviceId, deviceToken } = (await claim(pending.deviceCode)).json().data;
  const url = '/api/device/status';
  const read = () => app.inject({ url, headers: { authorization: 'Bearer ' + deviceToken } });
  expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(401);
  const empty = await read();
  expect(empty.headers['cache-control']).toBe('no-store');
  expect(empty.json().data).toMatchObject({ deviceId, shareOrigin: siteUrl, autoDevice: null,
    backups: [], readingStyles: false, freeBytes: expect.any(Number), checkedAt: expect.any(Number) });
  expect((await app.inject({ method: 'POST', url: '/api/devices/' + deviceId + '/auto-publish',
    headers: { cookie, origin: siteUrl }, payload: {} })).statusCode).toBe(200);
  await app.close();
  const dir = path.join(dataDir, 'static');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'base.css'), 'body{}');
  await writeFile(path.join(dir, 'theme.css'), 'body{}');
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ base: 'base.css', vendor: {},
    themes: { both: { modes: ['light', 'dark'], url: 'theme.css' } } }));
  app = buildApp({ config: { ...config, theme: 'both', shareUrl: 'https://share.example.test',
    backupKey: 'fixture-backup', minFreeSpace: Number.MAX_SAFE_INTEGER }, db, setupToken: 'fixture-setup', logger: false });
  expect((await read()).json().data.backups).toEqual([{ target: 'local', state: 'none', lastSuccessAt: null }]);
  db.prepare(`INSERT INTO backup_snapshots (id, created_at, manifest_key, size, state, error_message)
    VALUES ('ok', 1000, 'private-key', 1, 'complete', NULL), ('bad', 2000, 'private-key2', 0, 'failed', 'private-path')`).run();
  const status = await read();
  expect(status.json().data).toMatchObject({ shareOrigin: 'https://share.example.test',
    autoDevice: { name: device.name, current: true }, readingStyles: true, minFreeBytes: Number.MAX_SAFE_INTEGER,
    backups: [{ target: 'local', state: 'failed', lastSuccessAt: 1000 }] });
  for (const hidden of [deviceToken, 'private-', 'fixture-backup', 'manifest_key', 'error_message', 'dataDir']) {
    expect(status.body).not.toContain(hidden);
  }
  await writeFile(path.join(dir, 'theme.css'), '');
  expect((await read()).json().data.readingStyles).toBe(false);
  db.prepare('UPDATE devices SET revoked_at = 1 WHERE id = ?').run(deviceId);
  expect((await read()).json()).toMatchObject({ code: 'DEVICE_REVOKED', data: null });
});
it('设备领取状态区分网页授权和插件领取，并能定位到对应设备', async () => {
  const pending = await pairing();
  const cookie = await authorCookie();
  const status = () => app.inject({ method: 'POST', url: '/api/auth/device/status',
    payload: { deviceCode: pending.deviceCode } });
  const authorStatus = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/auth/device/status',
    headers, payload: { userCode: pending.userCode } });
  expect((await status()).json().data).toEqual({ state: 'awaitingApproval' });
  expect((await authorStatus({ origin: siteUrl })).statusCode).toBe(401);
  expect((await authorStatus({ origin: 'https://other.example.test', cookie })).statusCode).toBe(403);
  expect((await manage('approve', pending.userCode, cookie)).statusCode).toBe(200);
  expect((await status()).json().data).toEqual({ state: 'awaitingClaim' });
  expect((await authorStatus({ origin: siteUrl, cookie })).json().data).toEqual({ state: 'awaitingClaim' });
  const { deviceId, deviceToken } = (await claim(pending.deviceCode)).json().data;
  const result = await authorStatus({ origin: siteUrl, cookie });
  expect(result.json().data).toEqual({ state: 'claimed', deviceId });
  expect(result.body).not.toContain(deviceToken);
  expect(result.body).not.toContain(pending.deviceCode);
  expect((await claim(pending.deviceCode)).statusCode).toBe(404);
  expect(db.prepare('SELECT count(*) FROM devices').pluck().get()).toBe(1);
});

it('作者核对设备后批准，只有原插件可以领取一次令牌', async () => {
  const pending = await pairing();
  const waiting = await claim(pending.deviceCode);
  expect(waiting.statusCode).toBe(409);
  expect(waiting.json().code).toBe('AUTHORIZATION_PENDING');
  expect(await claim(pending.userCode)).toMatchObject({ statusCode: 400 });
  expect((await manage('approve', pending.userCode)).statusCode).toBe(401);
  const cookie = await authorCookie();
  expect((await manage('approve', pending.userCode, cookie, 'https://other.example.test')).statusCode).toBe(403);
  const preview = await manage('preview', pending.userCode.toLowerCase().replace('-', ''), cookie);
  expect(preview.json()).toMatchObject({ code: 0, data: { ...device, expiresAt: pending.expiresAt } });
  expect(preview.body).not.toContain(pending.deviceCode);
  expect((await manage('approve', pending.userCode, cookie)).json()).toMatchObject({ code: 0, data: null });
  const other = await pairing();
  expect((await claim(other.deviceCode)).json().code).toBe('AUTHORIZATION_PENDING');
  const results = await Promise.all([claim(pending.deviceCode), claim(pending.deviceCode)]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 404]);
  const issued = results.find((result) => result.statusCode === 200)!;
  expect(issued.headers['cache-control']).toBe('no-store');
  expect(issued.json()).toMatchObject({ code: 0, data: {
    deviceId: expect.any(String), deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  } });
  expect(issued.json().data.deviceToken).not.toBe(pending.deviceCode);
});

it('作者可查看并撤销设备，撤销立即阻止该设备调用接口', async () => {
  const cookie = await authorCookie();
  const pending = await pairing();
  await manage('approve', pending.userCode, cookie);
  const { deviceId, deviceToken } = (await claim(pending.deviceCode)).json().data;
  const bearer = `Bearer ${deviceToken}`;
  const direct = (headers: Record<string, string>) => app.inject({ url: '/api/device/me', headers });
  const list = (headers: Record<string, string>) => app.inject({ url: '/api/devices', headers });
  expect((await list({ authorization: bearer })).statusCode).toBe(401);
  expect((await direct({ cookie })).statusCode).toBe(401);
  expect((await direct({ authorization: bearer })).json()).toMatchObject({ code: 0, data: {
    id: deviceId, ...device, autoPublish: false,
  } });
  expect((await list({ cookie })).json()).toMatchObject({ code: 0, data: [
    { id: deviceId, ...device, revokedAt: null },
  ] });
  expect((await list({ cookie })).body).not.toContain(deviceToken);

  const other = await pairing({ ...device, name: '备用设备' });
  await manage('approve', other.userCode, cookie);
  const otherToken = (await claim(other.deviceCode)).json().data.deviceToken;
  const revoke = (headers: Record<string, string>) => app.inject({
    method: 'POST', url: `/api/devices/${deviceId}/revoke`, headers, payload: {},
  });
  expect((await revoke({ cookie })).statusCode).toBe(403);
  expect((await revoke({ authorization: bearer, origin: siteUrl })).statusCode).toBe(401);
  expect((await revoke({ cookie, origin: siteUrl })).statusCode).toBe(200);
  expect((await revoke({ cookie, origin: siteUrl })).statusCode).toBe(200);
  const revoked = await direct({ authorization: bearer });
  expect(revoked.statusCode).toBe(401);
  expect(revoked.json().code).toBe('DEVICE_REVOKED');
  expect((await direct({ authorization: `Bearer ${otherToken}` })).statusCode).toBe(200);
  expect((await list({ cookie })).json().data).toContainEqual(expect.objectContaining({ id: deviceId, revokedAt: expect.any(Number) }));
});

it('从设备确认页登录后回到设备管理，并可查看授权表单', async () => {
  const unauthenticated = await app.inject('/admin/devices');
  expect(unauthenticated.headers.location).toBe('/auth/github?next=devices');
  const cookie = await authorCookie(unauthenticated.headers.location, '/admin/devices');
  const page = await app.inject({ url: '/admin/devices', headers: { cookie } });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('设备短码');
  expect(page.body).toContain('已授权设备');
  expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
});

it('十分钟后无法预览、批准或领取过期的授权', async () => {
  const cookie = await authorCookie();
  const pending = await pairing();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(pending.expiresAt);
  try {
    expect((await manage('preview', pending.userCode, cookie)).statusCode).toBe(404);
    expect((await manage('approve', pending.userCode, cookie)).statusCode).toBe(404);
    expect((await claim(pending.deviceCode)).statusCode).toBe(404);
    expect((await requestPairing()).statusCode).toBe(201);
  } finally {
    clock.mockRestore();
  }
});

it('设备写入失败时保留原领取资格，重试仍能绑定', async () => {
  const cookie = await authorCookie();
  const pending = await pairing();
  expect((await manage('approve', pending.userCode, cookie)).statusCode).toBe(200);
  db.exec(`CREATE TRIGGER reject_device BEFORE INSERT ON devices BEGIN SELECT RAISE(ABORT, 'test'); END;`);
  expect((await claim(pending.deviceCode)).statusCode).toBe(500);
  db.exec('DROP TRIGGER reject_device');
  expect((await claim(pending.deviceCode)).statusCode).toBe(200);
  expect((await claim(pending.deviceCode)).statusCode).toBe(404);
});

it('同一来源的未领取请求达到上限后，过期释放名额', async () => {
  const first = await pairing();
  for (let i = 1; i < 12; i++) expect((await requestPairing()).statusCode).toBe(201);
  expect((await requestPairing()).statusCode).toBe(429);
  expect((await requestPairing(device, '192.0.2.4')).statusCode).toBe(201);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(first.expiresAt + 1000);
  try {
    expect((await requestPairing()).statusCode).toBe(201);
  } finally {
    clock.mockRestore();
  }
});

it('作者指定自动发布设备时递增发布版本，换设备才递增，撤销后清除', async () => {
  const cookie = await authorCookie();
  const issue = async () => {
    const pending = await pairing();
    expect((await manage('approve', pending.userCode, cookie)).statusCode).toBe(200);
    return (await claim(pending.deviceCode)).json().data as { deviceId: string; deviceToken: string };
  };
  const first = await issue();
  const second = await issue();
  const designate = (id: string) => app.inject({ method: 'POST', url: `/api/devices/${id}/auto-publish`,
    headers: { cookie, origin: siteUrl, 'content-type': 'application/json' }, payload: {} });
  const me = async (deviceToken: string) => (await app.inject({ url: '/api/device/me',
    headers: { authorization: `Bearer ${deviceToken}` } })).json().data;

  // 新授权不会自动成为自动发布设备；指定后发布版本从 1 开始。
  expect(await me(first.deviceToken)).toMatchObject({ autoPublish: false, autoPostDevice: null, otherAuthorizedDevices: true });
  expect((await designate(first.deviceId)).json().data).toEqual({ deviceId: first.deviceId, epoch: 1 });
  expect(await me(first.deviceToken)).toMatchObject({ autoPublish: true, epoch: 1, autoPostDevice: 'current', otherAuthorizedDevices: true });

  // 重复指定同一台不算接管，不能让在途任务失效。
  expect((await designate(first.deviceId)).json().data).toEqual({ deviceId: first.deviceId, epoch: 1 });

  // 切换设备才递增，并清掉旧设备的标记。
  expect((await designate(second.deviceId)).json().data).toEqual({ deviceId: second.deviceId, epoch: 2 });
  expect(await me(first.deviceToken)).toMatchObject({ autoPublish: false, epoch: 2, autoPostDevice: 'other', otherAuthorizedDevices: true });
  const list = (await app.inject({ url: '/api/devices', headers: { cookie } })).json().data as Array<{
    id: string; autoPublish: boolean }>;
  expect(list.find((entry) => entry.id === first.deviceId)?.autoPublish).toBe(false);
  expect(list.find((entry) => entry.id === second.deviceId)?.autoPublish).toBe(true);

  // 撤销自动发布设备后不再保留站点指向。
  expect((await app.inject({ method: 'POST', url: `/api/devices/${second.deviceId}/revoke`,
    headers: { cookie, origin: siteUrl, 'content-type': 'application/json' }, payload: {} })).statusCode).toBe(200);
  expect(db.prepare('SELECT auto_device_id FROM publish_state WHERE id = 1').pluck().get()).toBeNull();
  expect((await app.inject({ url: '/api/devices', headers: { cookie } })).json().data
    .find((entry: { id: string }) => entry.id === second.deviceId).autoPublish).toBe(false);

  expect(await me(first.deviceToken)).toMatchObject({ autoPublish: false, autoPostDevice: null, otherAuthorizedDevices: false });
  // 未登录、跨站提交、未知或已撤销的设备都不能被指定。
  expect((await app.inject({ method: 'POST', url: `/api/devices/${first.deviceId}/auto-publish`,
    headers: { 'content-type': 'application/json' }, payload: {} })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: `/api/devices/${first.deviceId}/auto-publish`,
    headers: { cookie, origin: 'https://other.example.test', 'content-type': 'application/json' }, payload: {} }))
    .statusCode).toBe(403);
  expect((await designate('missing-device')).statusCode).toBe(404);
  expect((await designate(second.deviceId)).statusCode).toBe(404);
});
