import { createServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createSmtpMailer } from '../src/notifications/mailer.js';

let server: ReturnType<typeof createServer> | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
  server = undefined;
});

/** 最小 SMTP 服务端：只实现 PLAIN 登录和单封纯文本邮件。 */
async function startServer() {
  const received: string[] = [];
  server = createServer((socket) => {
    let buffer = '';
    let inData = false;
    // 客户端发完 QUIT 会立即断开，测试服务器忽略重置错误。
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\r\n');
        if (index < 0) return;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          } else {
            received.push(line);
          }
        } else if (line.startsWith('EHLO')) {
          socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (line.startsWith('AUTH PLAIN')) {
          socket.write('235 authenticated\r\n');
        } else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) {
          socket.write('250 ok\r\n');
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 end with .\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器未监听端口');
  return { port: address.port, received };
}

it('通过 SMTP 发送 UTF-8 纯文本邮件', async () => {
  const { port, received } = await startServer();
  const mailer = createSmtpMailer({ host: '127.0.0.1', port, secure: false, user: 'sender',
    pass: 'secret', from: 'site@example.test', timeoutMs: 5_000 });
  await mailer.send({ to: 'reader@example.test', subject: '评论通知', text: '第一行\n第二行' });

  const data = received.join('\r\n');
  expect(data).toContain('To: reader@example.test');
  expect(data).toContain('Subject: =?UTF-8?B?');
  const body = data.split('\r\n\r\n')[1] ?? '';
  expect(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe('第一行\n第二行');
});
