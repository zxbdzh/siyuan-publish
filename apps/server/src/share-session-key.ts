import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';

/** DATA_DIR 下的焚毁会话签名密钥文件名；备份清单只引用它的内容哈希。 */
export const burnSessionKeyFile = 'burn-session.key';

/** 原始密钥固定 32 字节，不做 base64 编码，避免多一种格式需要校验。 */
const KEY_BYTES = 32;

/**
 * 读取或首次生成焚毁会话签名密钥。
 * buildApp 是同步启动路径，所以这里全部用同步 FS；密钥随 DATA_DIR 持久化，
 * 服务重启后已确认焚毁的阅读会话仍然有效。
 */
export function loadOrCreateBurnSessionKey(dataDir: string): Buffer {
  const file = join(dataDir, burnSessionKeyFile);
  const existing = readKeyFile(file);
  if (existing) return existing;
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(KEY_BYTES);
  // 先写同目录临时文件，再用硬链接原子发布；目标已存在时 link 失败，
  // 并发创建的多个实例都只会得到先落盘的那一份密钥。
  const temp = join(dataDir, `.${burnSessionKeyFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeSync(fd, key);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(temp, file);
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // 另一个实例先发布了密钥，读取胜出者而不是覆盖。
      const winner = readKeyFile(file);
      if (winner) return winner;
      throw error;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // 临时文件可能已被其他并发实例清理。
    }
  }
}

function readKeyFile(file: string): Buffer | undefined {
  let info: Stats;
  try {
    // lstat 不跟随链接；符号链接可能把密钥指向任意位置，也会绕过权限检查。
    info = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error('焚毁签名密钥不能是符号链接。');
  if (!info.isFile()) throw new Error('焚毁签名密钥文件类型无效。');
  const key = readFileSync(file);
  if (key.length !== KEY_BYTES) throw new Error('焚毁签名密钥长度无效。');
  // 旧文件可能继承了宽松权限，读到时顺手收紧；Windows 没有相同的模式语义，不断言。
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  return key;
}
