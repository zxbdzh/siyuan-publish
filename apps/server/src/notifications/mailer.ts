import { once } from 'node:events';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export type MailMessage = { to: string; subject: string; text: string };
/** 发信只暴露这一层；测试用假实现，生产用最小 SMTP 客户端。 */
export type Mailer = { send(message: MailMessage): Promise<void> };

export type SmtpOptions = {
  host: string;
  port: number;
  secure: boolean;
  user?: string | undefined;
  pass?: string | undefined;
  from: string;
  timeoutMs?: number;
};

type Response = { code: number; text: string };
type ReadLine = () => Promise<string>;

/** 按行读取 SMTP 响应；连接出错或关闭时拒绝所有等待中的读取。 */
function createReader(socket: Socket): ReadLine {
  let buffer = '';
  let failure: Error | undefined;
  const queue: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  const flush = () => {
    while (queue.length > 0) {
      if (failure) {
        queue.shift()?.reject(failure);
        continue;
      }
      const index = buffer.indexOf('\r\n');
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      queue.shift()?.resolve(line);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    flush();
  });
  socket.on('error', (error) => {
    failure = error;
    flush();
  });
  socket.on('close', () => {
    failure ??= new Error('SMTP 连接已关闭');
    flush();
  });
  return () => new Promise<string>((resolve, reject) => {
    queue.push({ resolve, reject });
    flush();
  });
}

/** 多行响应以 "250-" 续行，最后一行是 "250 "；聚合成一个响应。 */
async function readResponse(read: ReadLine): Promise<Response> {
  const lines: string[] = [];
  for (;;) {
    const line = await read();
    lines.push(line);
    if (/^\d{3}(?: |$)/.test(line)) return { code: Number(line.slice(0, 3)), text: lines.join('\n') };
  }
}

async function openSocket(options: SmtpOptions): Promise<Socket> {
  const socket = options.secure
    ? tlsConnect({ host: options.host, port: options.port, servername: options.host })
    : netConnect({ host: options.host, port: options.port });
  socket.setTimeout(options.timeoutMs ?? 15_000, () => socket.destroy(new Error('SMTP 超时')));
  await once(socket, options.secure ? 'secureConnect' : 'connect');
  return socket;
}

/**
 * 最小 SMTP 客户端：EHLO、STARTTLS、AUTH LOGIN/PLAIN、UTF-8 正文。
 * 只覆盖评论通知这一种纯文本邮件，不实现附件和多收件人。
 */
export function createSmtpMailer(options: SmtpOptions): Mailer {
  return {
    async send(message) {
      let socket = await openSocket(options);
      let read = createReader(socket);
      let capabilities = '';
      const command = async (line: string, expected: number[]): Promise<Response> => {
        socket.write(`${line}\r\n`);
        const response = await readResponse(read);
        if (!expected.includes(response.code)) throw new Error(`SMTP 命令失败：${line.split(' ')[0]} ${response.text}`);
        return response;
      };
      const greet = async () => {
        const ehlo = await command(`EHLO ${options.host}`, [250]);
        capabilities = ehlo.text;
      };

      try {
        await readResponse(read);
        await greet();
        // 非隐式 TLS 时优先升级；服务器不支持则按配置继续明文（仅建议内网中继）。
        if (!options.secure && /STARTTLS/i.test(capabilities)) {
          await command('STARTTLS', [220]);
          const secureSocket = tlsConnect({ socket, servername: options.host });
          socket.setTimeout(options.timeoutMs ?? 15_000, () => socket.destroy(new Error('SMTP 超时')));
          await once(secureSocket, 'secureConnect');
          socket = secureSocket;
          read = createReader(socket);
          await greet();
        }
        if (options.user !== undefined) {
          if (/AUTH[ =].*PLAIN/i.test(capabilities)) {
            const token = Buffer.from(`\0${options.user}\0${options.pass ?? ''}`, 'utf8').toString('base64');
            await command(`AUTH PLAIN ${token}`, [235]);
          } else {
            await command('AUTH LOGIN', [334]);
            await command(Buffer.from(options.user, 'utf8').toString('base64'), [334]);
            await command(Buffer.from(options.pass ?? '', 'utf8').toString('base64'), [235]);
          }
        }
        await command(`MAIL FROM:<${options.from}>`, [250]);
        await command(`RCPT TO:<${message.to}>`, [250, 251]);
        await command('DATA', [354]);
        const body = Buffer.from(message.text, 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? '';
        const headers = [
          `From: ${options.from}`,
          `To: ${message.to}`,
          `Subject: =?UTF-8?B?${Buffer.from(message.subject, 'utf8').toString('base64')}?=`,
          `Date: ${new Date().toUTCString()}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
        ];
        // 正文整体 base64 编码，行首不会出现 SMTP 的结束标记句点。
        const data = `${headers.join('\r\n')}\r\n\r\n${body}`;
        socket.write(`${data}\r\n.\r\n`);
        const accepted = await readResponse(read);
        if (accepted.code !== 250) throw new Error(`SMTP 拒收邮件：${accepted.text}`);
        socket.write('QUIT\r\n');
      } finally {
        socket.destroy();
      }
    },
  };
}
