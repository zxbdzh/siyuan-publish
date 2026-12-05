import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';

/** 备份包独立密钥（D125）：与评论邮箱主密钥分离，丢失后无法恢复备份。 */
export function createBackupKey(secret: string): Buffer {
  return scryptSync(secret, 'siyuan-publish-backup', 32);
}

export const blockHash = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** 每个块独立随机 IV；内容寻址文件名用明文哈希，所以去重不受加密影响。 */
export function encryptBlock(key: Buffer, data: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

export function decryptBlock(key: Buffer, payload: Buffer): Buffer {
  if (payload.length < 28) throw new Error('备份块格式无效');
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(payload.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload.subarray(12, payload.length - 16)), decipher.final()]);
}
