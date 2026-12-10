import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { burnSessionKeyFile, loadOrCreateBurnSessionKey } from '../src/share-session-key.js';

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-burn-key-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const keyPath = () => join(dataDir, burnSessionKeyFile);

it('首次启动生成 32 字节密钥，重启后读回同一份', async () => {
  const created = loadOrCreateBurnSessionKey(dataDir);
  expect(created).toHaveLength(32);
  expect(await readFile(keyPath())).toEqual(created);
  // 服务重启等价于再次调用：不能生成新密钥，否则已有焚毁会话全部失效。
  expect(loadOrCreateBurnSessionKey(dataDir)).toEqual(created);
  // POSIX 上密钥只允许属主读写；Windows 没有相同的模式语义，不断言。
  if (process.platform !== 'win32') expect((await stat(keyPath())).mode & 0o777).toBe(0o600);
});

it('数据目录不存在时自动创建', async () => {
  const nested = join(dataDir, 'nested', 'data');
  const key = loadOrCreateBurnSessionKey(nested);
  expect(key).toHaveLength(32);
  expect(await readFile(join(nested, burnSessionKeyFile))).toEqual(key);
});

it('拒绝长度损坏的密钥文件', async () => {
  await writeFile(keyPath(), Buffer.alloc(31, 1));
  expect(() => loadOrCreateBurnSessionKey(dataDir)).toThrow(/长度/);
  await writeFile(keyPath(), Buffer.alloc(33, 1));
  expect(() => loadOrCreateBurnSessionKey(dataDir)).toThrow(/长度/);
  // 32 字节原始值本身没有格式，长度合法就按原样使用。
  await writeFile(keyPath(), Buffer.alloc(32));
  expect(loadOrCreateBurnSessionKey(dataDir)).toEqual(Buffer.alloc(32));
});

it('拒绝目录等异常文件类型', async () => {
  await mkdir(keyPath());
  expect(() => loadOrCreateBurnSessionKey(dataDir)).toThrow(/类型/);
});

it('拒绝符号链接，不跟随到目标文件', async (context) => {
  const target = join(dataDir, 'elsewhere.key');
  await writeFile(target, Buffer.alloc(32, 7));
  try {
    await symlink(target, keyPath(), 'file');
  } catch (error) {
    // Windows 未开启开发者模式时普通用户不能创建符号链接，跳过而不是误报通过。
    if (process.platform === 'win32') {
      context.skip();
      return;
    }
    throw error;
  }
  expect(() => loadOrCreateBurnSessionKey(dataDir)).toThrow(/符号链接/);
});
