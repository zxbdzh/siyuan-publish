import type { AppDatabase } from '../db.js';
import type { EmailCrypto } from './email.js';
import type { Mailer } from './mailer.js';

/** 通知只读取评论的最小字段，避免把整行结构耦合进邮件模块。 */
export type CommentNotice = {
  id: string;
  publicationId: string;
  nickname: string;
  body: string;
  emailEnc: string | null;
  parentId: string | null;
};

export type CommentNotifier = {
  /** 新评论待审核：提醒作者。 */
  pending(comment: CommentNotice): Promise<void>;
  /** 评论通过审核：通知留言人。 */
  approved(comment: CommentNotice): Promise<void>;
  /** 作者回复：通知被回复的留言人。 */
  reply(reply: CommentNotice, parent: CommentNotice): Promise<void>;
  /** 退订链接；无效或重复退订都返回是否已登记。 */
  unsubscribe(token: string): boolean;
};

export type NotifierOptions = {
  mailer: Mailer;
  crypto: EmailCrypto;
  siteUrl: string;
  authorEmail?: string | undefined;
  /** 发送失败只记录，不影响评论请求。 */
  onError: (error: unknown) => void;
};

export function createCommentNotifier(db: AppDatabase, options: NotifierOptions): CommentNotifier {
  const isUnsubscribed = db.prepare('SELECT 1 FROM comment_unsubscribes WHERE email_hash = ?').pluck();
  const unsubscribeEmail = db.prepare('INSERT OR IGNORE INTO comment_unsubscribes (email_hash, created_at) VALUES (?, ?)');
  const unsubscribeUrl = (email: string) =>
    `${options.siteUrl.replace(/\/$/, '')}/unsubscribe?token=${encodeURIComponent(options.crypto.token(options.crypto.hash(email)))}`;
  const footer = (email: string) => `\n\n---\n不想再收到评论通知？打开退订链接：${unsubscribeUrl(email)}`;

  function recipient(emailEnc: string | null): string | undefined {
    if (!emailEnc) return undefined;
    try {
      const email = options.crypto.decrypt(emailEnc);
      return isUnsubscribed.get(options.crypto.hash(email)) ? undefined : email;
    } catch {
      // 密文损坏（例如换过主密钥）时跳过通知，不影响评论本身。
      return undefined;
    }
  }

  const send = (to: string | undefined, subject: string, text: string): Promise<void> => {
    if (!to) return Promise.resolve();
    return options.mailer.send({ to, subject, text }).catch(options.onError);
  };

  const address = db.prepare('SELECT alias FROM posts WHERE publication_id = ?').pluck();
  // 邮件可能被转发。分享短码和未公开内容都不出站，读者须从原入口重新验证。
  function entry(id: string) {
    const alias = address.get(id);
    return typeof alias === 'string'
      ? '打开原文 ' + new URL('/blog/' + encodeURIComponent(alias) + '#discussion', options.siteUrl).href
      : '请从收到的原分享链接打开留言所在篇目。';
  }
  return {
    pending(comment) {
      const to = options.authorEmail;
      if (!to) return Promise.resolve();
      return send(to, '新评论待审核', '有新留言，请在思源发布中心审核。');
    },
    approved(comment) {
      const to = recipient(comment.emailEnc);
      return send(to, '你的评论已通过审核', entry(comment.publicationId) + (to ? footer(to) : ''));
    },
    reply(reply, parent) {
      const to = recipient(parent.emailEnc);
      return send(to, '作者回复了你的留言', entry(reply.publicationId) + (to ? footer(to) : ''));
    },
    unsubscribe(token) {
      const emailHash = options.crypto.verify(token);
      if (!emailHash) return false;
      unsubscribeEmail.run(emailHash, Date.now());
      return true;
    },
  };
}
