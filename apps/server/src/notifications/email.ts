import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * 评论邮箱的加密与退订凭据。
 * 主密钥派生出的同一把钥匙承担加密和哈希：密文可还原邮箱用于发信，哈希只用于退订和去重。
 */
export type EmailCrypto = {
  encrypt(email: string): string;
  decrypt(payload: string): string;
  hash(email: string): string;
  token(emailHash: string): string;
  /** 校验退订链接；无效或伪造返回 undefined。 */
  verify(token: string): string | undefined;
};

const normalize = (email: string) => email.trim().toLowerCase();

export function createEmailCrypto(masterKey: string): EmailCrypto {
  const key = scryptSync(masterKey, 'siyuan-publish-comment-email', 32);
  const mac = (value: string) => createHmac('sha256', key).update(value).digest();

  return {
    encrypt(email) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(normalize(email), 'utf8'), cipher.final()]);
      return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
    },
    decrypt(payload) {
      const [iv, tag, encrypted] = payload.split('.').map((part) => Buffer.from(part, 'base64url'));
      if (!iv || !tag || !encrypted) throw new Error('邮箱密文格式无效');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    },
    hash(email) {
      return mac(normalize(email)).toString('hex');
    },
    token(emailHash) {
      return `${emailHash}.${mac(`unsubscribe:${emailHash}`).toString('base64url')}`;
    },
    verify(token) {
      const [emailHash, signature] = token.split('.');
      if (!emailHash || !signature) return undefined;
      const expected = mac(`unsubscribe:${emailHash}`);
      const actual = Buffer.from(signature, 'base64url');
      return actual.length === expected.length && timingSafeEqual(actual, expected) ? emailHash : undefined;
    },
  };
}
