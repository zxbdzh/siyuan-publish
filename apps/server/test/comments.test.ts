import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';
import { hashSharePassword } from '../src/http/publish-upload.js';
import type { MailMessage } from '../src/notifications/mailer.js';

const origin = 'https://publish.example.test';
const publicationId = '11111111-1111-4111-8111-111111111111';
const documentId = '20261203120000-cmnt001';
const revisionId = '22222222-2222-4222-8222-222222222222';

let dataDir: string;
let app: ReturnType<typeof buildApp>;
let db: AppDatabase;
let session: string;
let sent: MailMessage[];
let failSend: boolean;
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

/** 直接写入可评论文章，评论接口只关心页面状态，不必跑完整发布任务。 */
async function seedPost() {
  const now = Date.now();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(documentId, '20261203120000-note001', '评论测试', '/评论测试', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'post', ?, ?, ?, ?)`).run(publicationId, documentId, revisionId, now, now);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, ?, '<p>正文</p>', ?, ?, 'active')`).run(revisionId, publicationId, '评论测试',
    'a'.repeat(64), now);
  db.prepare("INSERT INTO posts (publication_id, alias, status) VALUES (?, 'comment-post', 'active')").run(publicationId);
}

function submit(body: Record<string, unknown> = {}) {
  return app.inject({ method: 'POST', url: '/api/comments', payload: {
    publicationId, nickname: '访客', body: '第一条留言', ...body,
  } });
}

function asAuthor(method: 'GET' | 'PATCH' | 'POST', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: {
    cookie: ['__Host-siyuan-session', session].join('='),
    ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
  }, ...(payload === undefined ? {} : { payload }) });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-publish-comments-'));
  db = await openDatabase(dataDir);
  sent = [];
  failSend = false;
  const config: Config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent', siteUrl: origin,
    githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
    masterKey: 'test-master-key-0123456789', authorEmail: 'author@example.test',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false, mailer: {
    send: async (message) => {
      if (failSend) throw new Error('SMTP 不可用');
      sent.push(message);
    },
  } });
  expect((await app.inject({ method: 'POST', url: '/api/setup', payload: {
    setupToken: 'fixture-setup', githubLogin: 'author',
  } })).statusCode).toBe(303);
  await seedPost();
  // 网页写操作仍须同时提供作者会话和本站来源。
  db.prepare("INSERT INTO author_account (id, github_id, login, created_at) VALUES (1, '1001', 'author', ?)")
    .run(Date.now());
  session = randomToken();
  db.prepare('INSERT INTO admin_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), hashToken(session), Date.now(), Date.now() + 60_000, Date.now());
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('默认关闭评论，访客提交和读取都不可见', async () => {
  expect((await app.inject({url:'/blog/comment-post'})).body).not.toContain('id="discussion"');
  expect((await submit()).statusCode).toBe(404);
  expect((await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).statusCode).toBe(404);
});

it('待审核评论只有作者可见，通过后才公开', async () => {
  expect((await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true })).statusCode).toBe(200);
  const created = await submit();
  const article = (await app.inject({ url:'/blog/comment-post' })).body;
  expect(article).toContain('id="discussion"');
  expect(article).toContain('通知邮箱');
  expect(article).not.toContain('第一条留言');
  expect(created.statusCode).toBe(201);
  expect(created.json().data.status).toBe('pending');

  const publicList = await app.inject({ url: `/api/comments?publicationId=${publicationId}` });
  expect(publicList.json().data.comments).toEqual([]);

  const authorList = await asAuthor('GET', `/api/comments?publicationId=${publicationId}`);
  const pending = authorList.json().data.comments;
  expect(pending).toHaveLength(1);
  const asReader = await asAuthor('GET','/api/comments?publicationId='+publicationId+'&reader=1');
  expect(asReader.json().data.comments).toEqual([]);
  expect(pending[0]).toMatchObject({ nickname: '访客', body: '第一条留言', status: 'pending', isAuthor: false });

  expect((await asAuthor('PATCH', `/api/comments/${pending[0].id}`, { status: 'approved' })).statusCode).toBe(200);
  const approved = (await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments;
  expect(approved).toHaveLength(1);
  expect(approved[0]).toMatchObject({ id: pending[0].id, nickname: '访客' });
  expect(approved[0]).not.toHaveProperty('status');
});

it('隐藏和删除后不再公开，删除的评论也不再出现在管理列表', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  expect((await submit()).statusCode).toBe(201);
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' });
  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'hidden' })).statusCode).toBe(200);
  expect((await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments).toEqual([]);
  expect((await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments)
    .toHaveLength(1);

  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'deleted' })).statusCode).toBe(200);
  expect((await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments).toEqual([]);
});

it('作者回复直接通过审核，并挂在顶层评论下', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  await submit();
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' });
  const reply = await asAuthor('POST', `/api/comments/${id}/reply`, { body: '谢谢留言' });
  expect(reply.statusCode).toBe(201);
  expect(reply.json().data.status).toBe('approved');

  const comments = (await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments;
  expect(comments).toHaveLength(2);
  const authorReply = comments.find((comment: { isAuthor: boolean }) => comment.isAuthor);
  expect(authorReply).toMatchObject({ parentId: id, nickname: 'author', body: '谢谢留言' });
  const reader = await app.inject({ url: `/api/comments?publicationId=${publicationId}&reader=1` });
  expect(reader.json().data.comments.find((c: { isAuthor: boolean }) => c.isAuthor).nickname).toBe('作者');

  const add = db.prepare("INSERT INTO comments (id,publication_id,nickname,body,status,created_at) VALUES (?,?,'读者','较新问题','approved',?)");
  for (let n = 0; n < 23; n++) add.run(randomUUID(), publicationId, Date.now() + n + 1);
  const focused = await asAuthor('GET', '/api/management/comments?status=approved&focus=' + id);
  expect(focused.json().data).toMatchObject({ offset: 20, comments: expect.arrayContaining([expect.objectContaining({ id })]) });
  await asAuthor('PATCH', '/api/comments/' + id, { status: 'deleted' });
  expect((await asAuthor('PATCH', '/api/comments/' + id, { status: 'approved' })).statusCode).toBe(404);
  expect((await asAuthor('GET', '/api/management/comments?status=approved&focus=' + id)).statusCode).toBe(409);
});

it('蜜罐字段被填写时静默丢弃', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  const response = await submit({ website: 'https://spam.example' });
  expect(response.statusCode).toBe(201);
  expect(db.prepare('SELECT COUNT(*) FROM comments').pluck().get()).toBe(0);
});

it('同一来源短时间重复提交会被限流', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  for (let index = 0; index < 5; index += 1) expect((await submit({ body: `留言 ${index}` })).statusCode).toBe(201);
  const blocked = await submit({ body: '第六条' });
  expect(blocked.statusCode).toBe(429);
  expect(blocked.json().code).toBe('RATE_LIMITED');
});

it('链接分享可以评论，撤销后不再接受新评论', async () => {
  const sharePublication = '33333333-3333-4333-8333-333333333333';
  const shareRevision = '44444444-4444-4444-8444-444444444444';
  const now = Date.now();
  db.prepare('INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('20261203120000-shar001', '20261203120000-note001', '分享', '/分享', now, now);
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'share', ?, ?, ?, ?)`).run(sharePublication, '20261203120000-shar001', shareRevision, now, now);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
    VALUES (?, ?, 1, '分享', '<p>正文</p>', ?, ?, 'active')`).run(shareRevision, sharePublication, 'b'.repeat(64), now);
  db.prepare("INSERT INTO shares (publication_id, short_id, visibility, created_at) VALUES (?, ?, 'link', ?)")
    .run(sharePublication, 'abcdefghijklmnopqrstuv', now);

  await asAuthor('PATCH', '/api/comments/settings', { publicationId: sharePublication, enabled: true });
  expect((await submit({ publicationId: sharePublication })).statusCode).toBe(404);
  const shareSubmit = () => app.inject({ method: 'POST', url: '/p/abcdefghijklmnopqrstuv/comments',
    payload: { publicationId: sharePublication, nickname: '读者', body: '正文问题' } });
  expect((await shareSubmit()).statusCode).toBe(201);
  const legacy = randomUUID();
  db.prepare("INSERT INTO comments (id,publication_id,nickname,body,status,created_at) VALUES (?,?,'访客','旧资料集留言','approved',?)")
    .run(legacy,sharePublication,now);
  const url = '/p/abcdefghijklmnopqrstuv/comments?publicationId='+sharePublication;
  expect((await app.inject({url})).json().data).toMatchObject({comments:[],hasLegacy:true});
  expect((await app.inject({url:url+'&legacy=1'})).json().data.comments).toMatchObject([{id:legacy}]);
  expect((await app.inject({url:'/api/comments?publicationId='+sharePublication})).statusCode).toBe(404);
  const other = randomUUID(), revision = randomUUID();
  db.prepare("INSERT INTO publications (id,kind,document_id,current_revision_id,created_at,updated_at,comments_enabled) VALUES (?,'share',?,?,?,?,1)")
    .run(other,'20261203120000-shar001',revision,now,now);
  db.prepare("INSERT INTO revisions (id,publication_id,seq,title,html,digest,created_at,state) VALUES (?,?,1,'分享','正文',?,?,'active')")
    .run(revision,other,'a'.repeat(64),now);
  db.prepare("INSERT INTO shares (publication_id,short_id,visibility,created_at) VALUES (?,?,'link',?)")
    .run(other,'b'.repeat(22),now);
  expect((await app.inject({url:url.replace('abcdefghijklmnopqrstuv','b'.repeat(22))})).statusCode).toBe(404);
  expect((await app.inject({url:'/p/'+'b'.repeat(22)+'/comments?publicationId='+other})).json().data)
    .toMatchObject({comments:[],hasLegacy:false});
  db.prepare('UPDATE shares SET revoked_at = ? WHERE publication_id = ?').run(now, sharePublication);
  expect((await shareSubmit()).statusCode).toBe(404);
});

it('密码资料集按篇和版本隔离，移除再加入须确认。旧口令、旧回复和通知都不能暴露正文', async () => {
  const share = randomUUID(), short = 'z'.repeat(22), root = '20261203120000-shar001', now = Date.now();
  db.prepare('INSERT INTO documents (id,notebook_id,title,hpath,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(root, 'book', '资料集', '/', now, now);
  db.prepare("INSERT INTO publications (id,kind,document_id,created_at,updated_at,comments_enabled) VALUES (?,'share',?,?,?,1)")
    .run(share,root,now,now);
  db.prepare("INSERT INTO shares (publication_id,short_id,visibility,password_hash,created_at) VALUES (?,?,'password',?,?)")
    .run(share,short,await hashSharePassword('sample-password'),now);
  function publish(seq: number, include: boolean) {
    const revision = randomUUID();
    db.prepare("INSERT INTO revisions (id,publication_id,seq,title,html,digest,created_at,state) VALUES (?,?,?,'资料集','正文',?,?,'active')")
      .run(revision,share,seq, 'c'.repeat(64),now);
    for (const [position,id] of (include ? [root,documentId] : [root]).entries()) {
      db.prepare('INSERT INTO share_revision_documents (revision_id,document_id,position,title,tree_path,html,content_seq) VALUES (?,?,?,?,?,?,?)')
        .run(revision,id,position,position ? '内部手册' : '资料集','/'+id,'正文',position ? seq : 1);
    }
    db.prepare('UPDATE publications SET current_revision_id = ? WHERE id = ?').run(revision,share);
  }
  publish(1,true);
  const url = '/p/' + short + '/comments';
  const unlock = await app.inject({ method:'POST',url:'/p/'+short+'/unlock',
    headers:{'content-type':'application/x-www-form-urlencoded'},payload:'password=sample-password' });
  const cookie = String(unlock.headers['set-cookie']).split(';')[0]!;
  const articleUrl = '/p/'+short+'?doc='+documentId;
  expect((await app.inject({url:articleUrl})).body).not.toContain('id="discussion"');
  expect((await app.inject({url:articleUrl,headers:{cookie}})).body).toContain('data-member="'+documentId+'"');
  const write = (extra = {}, headers = {cookie}) => app.inject({ method:'POST',url,headers,
    payload:{ publicationId: share, documentId, nickname:'来访者', body:'内部询问', email:'reader@example.test', ...extra } });
  const list = (id = documentId, headers = {cookie}) => app.inject({
    url: url + '?publicationId=' + share + '&documentId=' + id, headers,
  });
  expect((await write({}, {cookie:''})).statusCode).toBe(404);
  expect((await write({publicationId})).statusCode).toBe(404);
  expect((await write({seq:1})).statusCode).toBe(201);
  expect((await write({seq:1})).statusCode).toBe(201);
  const inbox = await asAuthor('GET','/api/management/comments?status=pending&publicationId='+share);
  expect(inbox.json().data.comments).toMatchObject([{documentId,seq:1,title:'内部手册',status:'pending'}]);
  const id = inbox.json().data.comments[0].id, path='/api/comments/'+id;
  expect((await asAuthor('POST',path+'/reply',{body:'提前回复'})).statusCode).toBe(409);
  expect((await asAuthor('PATCH',path,{status:'approved'})).statusCode).toBe(200);
  expect((await asAuthor('POST',path+'/reply',{body:'内部答复'})).statusCode).toBe(201);
  expect((await list()).json().data.comments).toHaveLength(2);
  expect((await list(root)).json().data.comments).toHaveLength(0);
  expect((await list(documentId,{cookie:''})).statusCode).toBe(404);
  expect((await write({documentId:root,parentId:id})).statusCode).toBe(400);
  await asAuthor('PATCH','/api/comments/settings',{publicationId,enabled:true});
  expect((await submit({parentId:id})).statusCode).toBe(400);
  expect((await app.inject({url:'/api/comments?publicationId='+publicationId})).body).not.toContain('内部询问');
  expect(JSON.stringify(sent)).not.toMatch(/来访者|内部|资料集|zzzzzzzz/);
  expect(sent.some(m=>m.subject.includes('回复'))).toBe(true);
  publish(2,true);
  expect((await list()).json().data.comments).toHaveLength(2);
  expect((await write({seq:1})).statusCode).toBe(409);
  await asAuthor('PATCH',path,{status:'hidden'});
  expect((await list()).json().data.comments).toEqual([]);
  expect((await asAuthor('POST',path+'/reply',{body:'仍要回复'})).statusCode).toBe(409);
  await asAuthor('PATCH',path,{status:'approved'});
  publish(3,false);
  expect((await list()).statusCode).toBe(404);
  expect((await asAuthor('POST',path+'/restore',{seq:3})).statusCode).toBe(409);
  publish(4,true);
  expect((await list()).json().data.comments).toEqual([]);
  expect((await asAuthor('POST',path+'/restore',{seq:2})).statusCode).toBe(409);
  expect((await asAuthor('POST',path+'/restore',{seq:4})).statusCode).toBe(200);
  expect((await list()).json().data.comments).toHaveLength(2);
  db.prepare("UPDATE shares SET password_hash = 'changed' WHERE publication_id = ?").run(share);
  expect((await list()).statusCode).toBe(404);
  expect((await write()).statusCode).toBe(404);
  db.prepare('UPDATE shares SET burn_after_read = 1 WHERE publication_id = ?').run(share);
  expect((await asAuthor('PATCH','/api/comments/settings',{publicationId:share,enabled:true})).statusCode).toBe(409);
});

it('留言权限不包含统计，撤回后拒绝已打开的回复，访客身份不能冒充作者', async () => {
  const token = randomToken(), device = randomUUID();
  db.prepare("INSERT INTO devices (id,name,platform,token_hash,authorized_at) VALUES (?,'设备','desktop',?,1)")
    .run(device,hashToken(randomToken()));
  db.prepare("INSERT INTO device_permissions VALUES (?,?,'comments',?,1,1)").run(randomUUID(),device,hashToken(token));
  const headers = { authorization: 'Bearer ' + token };
  const url = '/api/management/comments?status=pending';
  expect((await app.inject({url})).statusCode).toBe(401);
  expect((await app.inject({url:'/api/stats',headers})).statusCode).toBe(401);
  expect((await app.inject({url:'/api/comments/settings',method:'PATCH',headers,payload:{publicationId,enabled:true}})).statusCode).toBe(200);
  expect((await submit({nickname:'作者',isAuthor:true})).statusCode).toBe(400);
  expect((await submit({nickname:'作者'})).statusCode).toBe(201);
  const row = (await app.inject({url, headers})).json().data.comments[0];
  expect(row).toMatchObject({isAuthor:false, documentId, seq:1,kind:'post'});
  expect(row).not.toHaveProperty('emailEnc');
  expect(row).not.toHaveProperty('alias');
  expect(row).not.toHaveProperty('burn');
  await app.inject({url:'/api/comments/'+row.id,method:'PATCH',headers,payload:{status:'approved'}});
  db.prepare('DELETE FROM device_permissions').run();
  expect((await app.inject({url,headers})).statusCode).toBe(401);
  expect((await app.inject({url:'/api/comments/'+row.id+'/reply',method:'POST',headers,payload:{body:'回复'}})).statusCode).toBe(401);
  expect(db.prepare('SELECT COUNT(*) FROM comments').pluck().get()).toBe(1);
  db.prepare("UPDATE posts SET status='withdrawn'").run();
  expect((await app.inject({url:'/api/comments?publicationId='+publicationId})).statusCode).toBe(404);
});

it('评论邮箱加密保存，待审核和通过后分别通知作者与留言人', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  expect((await submit({ email: 'Reader@Example.test' })).statusCode).toBe(201);
  await flush();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: 'author@example.test' });
  expect(sent[0]?.subject).toContain('待审核');

  const row = db.prepare('SELECT email_enc AS emailEnc, email_hash AS emailHash FROM comments').get() as
    { emailEnc: string; emailHash: string };
  expect(row.emailEnc).not.toContain('Reader');
  expect(row.emailEnc.split('.')).toHaveLength(3);
  expect(row.emailHash).toMatch(/^[a-f0-9]{64}$/);

  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' })).statusCode).toBe(200);
  await flush();
  expect(sent.at(-1)).toMatchObject({ to: 'reader@example.test', subject: '你的评论已通过审核' });
});

it('退订后不再向该邮箱发送评论通知，也不影响评论本身', async () => {
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  await submit({ email: 'reader@example.test' });
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' });
  await flush();
  const link = sent.find((mail) => mail.to === 'reader@example.test')?.text.match(/\/unsubscribe\?token=(\S+)/)?.[1];
  expect(link).toBeTruthy();

  const page = await app.inject({ url: `/unsubscribe?token=${encodeURIComponent(link!)}` });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('已退订评论通知');

  await submit({ email: 'reader@example.test', body: '第二条留言' });
  const latest = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments
    .find((comment: { body: string }) => comment.body === '第二条留言');
  await asAuthor('PATCH', `/api/comments/${latest.id}`, { status: 'approved' });
  await flush();
  expect(sent.filter((mail) => mail.to === 'reader@example.test')).toHaveLength(1);
  expect((await app.inject({ url: '/unsubscribe?token=forged' })).body).toContain('退订链接无效');
});

it('SMTP 发送失败不影响评论提交和审核', async () => {
  failSend = true;
  await asAuthor('PATCH', '/api/comments/settings', { publicationId, enabled: true });
  expect((await submit({ email: 'reader@example.test' })).statusCode).toBe(201);
  const id = (await asAuthor('GET', `/api/comments?publicationId=${publicationId}`)).json().data.comments[0].id;
  expect((await asAuthor('PATCH', `/api/comments/${id}`, { status: 'approved' })).statusCode).toBe(200);
  await flush();
  expect((await app.inject({ url: `/api/comments?publicationId=${publicationId}` })).json().data.comments)
    .toHaveLength(1);
});

it('审核接口要求登录且校验来源', async () => {
  expect((await app.inject({ method: 'PATCH', url: '/api/comments/settings',
    payload: { publicationId, enabled: true } })).statusCode).toBe(401);
  const noOrigin = await app.inject({ method: 'PATCH', url: '/api/comments/settings',
    headers: { cookie: ['__Host-siyuan-session', session].join('='), 'content-type': 'application/json' },
    payload: { publicationId, enabled: true } });
  expect(noOrigin.statusCode).toBe(403);
  expect(noOrigin.json().code).toBe('CSRF_CHECK_FAILED');
});
