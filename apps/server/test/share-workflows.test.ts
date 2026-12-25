import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { load } from 'cheerio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { openDatabase, type AppDatabase } from '../src/db.js';
import { hashToken, randomToken } from '../src/http/auth-tokens.js';
import { checkFollowAppend } from '../src/publish/share-workflows.js';

const rootId = '20261210120000-root001';
const childId = '20261210120001-child01';
const otherId = '20261210120002-other01';
const lateId = '20261210120003-late001';
const notebookId = '20261210110000-note001';
const shortDirectory = 'abcdefghijklmnopqrstuv';
const shortSingle = 'bcdefghijklmnopqrstuvw';
const shortRevoked = 'cdefghijklmnopqrstuvwx';
const shortIncomplete = 'defghijklmnopqrstuvwxy';

let dataDir: string;
let db: AppDatabase;
let config: Config;
let app: ReturnType<typeof buildApp>;
let device: { id: string; authorization: string };
let directoryShare: { publicationId: string; revisionId: string };
let incompleteShare: { publicationId: string; revisionId: string };
let failedJobId: string;

function addDevice() {
  const id = randomUUID();
  const token = randomToken();
  db.prepare('INSERT INTO devices (id, name, platform, token_hash, authorized_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, '合成设备', 'test', hashToken(token), Date.now());
  return { id, authorization: `Bearer ${token}` };
}

function seedDocument(id: string, title: string, hpath: string) {
  db.prepare(`INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 0)`).run(id, notebookId, title, hpath);
}

type SeedShare = { publicationId: string; revisionId: string; shortId: string; rootDocumentId: string;
  title: string; html: string; directoryCount: number; createdAt: number; revokedAt?: number | null;
  expiresAt?: number | null;
  documents?: Array<{ documentId: string; title: string; treePath: string; position: number }> };

/** 直接写入线上版本，测试只关心设备接口对已有链接的读取与策略修改。 */
function seedShare(share: SeedShare) {
  db.prepare(`INSERT INTO publications (id, kind, document_id, current_revision_id, created_at, updated_at)
    VALUES (?, 'share', ?, ?, ?, ?)`).run(share.publicationId, share.rootDocumentId, share.revisionId,
    share.createdAt, share.createdAt);
  db.prepare(`INSERT INTO shares (publication_id, short_id, visibility, expires_at, revoked_at, created_at)
    VALUES (?, ?, 'link', ?, ?, ?)`).run(share.publicationId, share.shortId, share.expiresAt ?? null,
    share.revokedAt ?? null, share.createdAt);
  db.prepare(`INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state,
      share_directory_count) VALUES (?, ?, 1, ?, ?, ?, ?, 'active', ?)`)
    .run(share.revisionId, share.publicationId, share.title, share.html, 'a'.repeat(64), share.createdAt,
      share.directoryCount);
  for (const doc of share.documents ?? []) {
    db.prepare(`INSERT INTO share_revision_documents (revision_id, document_id, position, title, tree_path, html)
      VALUES (?, ?, ?, ?, ?, ?)`).run(share.revisionId, doc.documentId, doc.position, doc.title, doc.treePath,
      '<p>目录正文</p>');
  }
}

function patch(publicationId: string, body: Record<string, unknown>) {
  return app.inject({ method: 'PATCH', url: `/api/device/share-workflows/${publicationId}`,
    headers: { authorization: device.authorization, 'content-type': 'application/json' }, payload: body });
}

function related(documentId: string) {
  return app.inject({ url: `/api/device/related-shares/${documentId}`,
    headers: { authorization: device.authorization } });
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'siyuan-share-workflows-'));
  db = await openDatabase(dataDir);
  config = {
    nodeEnv: 'test', host: '127.0.0.1', port: 8080, dataDir, logLevel: 'silent',
    siteUrl: 'https://publish.example.test', githubClientId: 'fixture-client', githubClientSecret: 'fixture-secret',
  };
  app = buildApp({ config, db, setupToken: 'fixture-setup', logger: false });
  expect((await app.inject({ method: 'POST', url: '/api/setup',
    payload: { setupToken: 'fixture-setup', githubLogin: 'author' } })).statusCode).toBe(303);
  device = addDevice();
  seedDocument(rootId, '项目手册', '/项目手册');
  seedDocument(childId, '接口说明', '/项目手册/接口说明');
  seedDocument(otherId, '内部草稿', '/项目手册/内部草稿');
  seedDocument(lateId, '后来新建', '/项目手册/后来新建');
  directoryShare = { publicationId: randomUUID(), revisionId: randomUUID() };
  seedShare({ ...directoryShare, shortId: shortDirectory, rootDocumentId: rootId, title: '项目手册',
    html: '<p>目录正文</p>', directoryCount: 2, createdAt: 1_000, documents: [
      { documentId: rootId, title: '项目手册', treePath: `/${rootId}`, position: 0 },
      { documentId: childId, title: '接口说明', treePath: `/${rootId}/${childId}`, position: 1 },
    ] });
  const single = { publicationId: randomUUID(), revisionId: randomUUID() };
  seedShare({ ...single, shortId: shortSingle, rootDocumentId: childId, title: '接口说明',
    html: '<p>子文档正文</p>', directoryCount: 0, createdAt: 2_000 });
  const revoked = { publicationId: randomUUID(), revisionId: randomUUID() };
  seedShare({ ...revoked, shortId: shortRevoked, rootDocumentId: rootId, title: '项目手册',
    html: '<p>已撤销</p>', directoryCount: 2, createdAt: 3_000, revokedAt: Date.now(), documents: [
      { documentId: rootId, title: '项目手册', treePath: `/${rootId}`, position: 0 },
      { documentId: childId, title: '接口说明', treePath: `/${rootId}/${childId}`, position: 1 },
    ] });
  // 声明 3 篇却只有 2 条目录记录：成员不完整，相关链接列表不能猜测缺失范围。
  incompleteShare = { publicationId: randomUUID(), revisionId: randomUUID() };
  seedShare({ ...incompleteShare, shortId: shortIncomplete, rootDocumentId: rootId, title: '项目手册',
    html: '<p>残缺目录</p>', directoryCount: 3, createdAt: 4_000, documents: [
      { documentId: rootId, title: '项目手册', treePath: `/${rootId}`, position: 0 },
      { documentId: childId, title: '接口说明', treePath: `/${rootId}/${childId}`, position: 1 },
    ] });
  // 单篇链接最近一次任务失败：入队时已记录准确文档身份，回读只依赖任务元数据。
  failedJobId = randomUUID();
  db.prepare(`INSERT INTO publish_jobs (id, publication_id, document_id, device_id, device_epoch, state,
      error_code, error_message, payload_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 'failed', 'EXPORT_FAILED', ?, NULL, 5_000, 5_000)`)
    .run(failedJobId, single.publicationId, childId, device.id, '子文档正文导出失败');
});

afterEach(async () => {
  await app.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('相关分享列表', () => {
  it('分别返回根直接与包含该文档的目录链接，并过滤撤销和成员不完整的链接', async () => {
    const response = await related(childId);
    expect(response.statusCode).toBe(200);
    const { shares, shareOrigin } = response.json().data;
    expect(shareOrigin).toBe('https://publish.example.test');
    expect(shares).toHaveLength(2);
    const directory = shares.find((share: { publicationId: string }) =>
      share.publicationId === directoryShare.publicationId);
    const single = shares.find((share: { publicationId: string }) => share.rootDocumentId === childId);
    expect(directory).toMatchObject({ rootDocumentId: rootId, notebookId, rootTitle: '项目手册',
      remark: '', visibility: 'link', shareUrl: `/p/${shortDirectory}`, hasDirectory: true, membersComplete: true,
      workflow: { enabled: false, scope: 'tree', rootPath: null, enabledAt: null, version: 0,
        excludedIds: [], baselineIds: [] }, latestFailure: null });
    expect(directory.members.map((member: { documentId: string; position: number }) =>
      [member.documentId, member.position])).toEqual([[rootId, 0], [childId, 1]]);
    expect(single).toMatchObject({ rootDocumentId: childId, hasDirectory: false, membersComplete: true,
      latestFailure: { jobId: failedJobId, code: 'EXPORT_FAILED', message: '子文档正文导出失败',
        occurredAt: 5_000, documentId: childId } });
    expect(single.members).toEqual([{ documentId: childId, title: '接口说明', treePath: null, position: 0 }]);
  });

  it('去向跨页不漏不重，三种分享列表都不逐条查询', async () => {
    const ids = [directoryShare.publicationId, db.prepare('SELECT publication_id FROM publish_jobs WHERE id = ?')
      .pluck().get(failedJobId) as string];
    db.transaction(() => {
      for (let i = 0; i < 50; i++) {
        const publicationId = randomUUID();
        ids.push(publicationId);
        seedShare({ publicationId, revisionId: randomUUID(), shortId: `bench${String(i).padStart(17, '0')}`,
          rootDocumentId: childId, directoryCount: 0, title: `版本 ${i}`, html: '<p>正文</p>', createdAt: 6000 + i });
      }
    })();
    // 只统计实际执行次数（包括预编译语句），不用耗时作 CI 门槛，也不记录 SQL 参数。
    let queries = 0;
    const traced = new Database(db.name, { verbose: () => { queries++; } });
    const server = buildApp({ config, db: traced, setupToken: 'fixture-setup', logger: false });
    const read = async (path: string) => {
      queries = 0;
      const response = await server.inject({ url: `/api/device/${path}`, headers: { authorization: device.authorization } });
      expect(response.statusCode).toBe(200);
      expect(queries).toBeLessThanOrEqual(6);
      return response.json().data;
    };
    try {
      await server.ready();
      expect((await read(`destinations/${otherId}`)).shares).toEqual([]);
      expect((await read(`related-shares/${otherId}`)).shares).toEqual([]);
      const first = await read(`destinations/${childId}`);
      expect(first.shares).toHaveLength(50);
      expect(first.next).toBe(first.shares[49].publicationId);
      const second = await read(`destinations/${childId}?after=${first.next}`);
      expect(second.next).toBeNull();
      const all = [...first.shares, ...second.shares];
      expect(all.map(item => item.publicationId)).toEqual(ids.sort());
      expect(all.filter(item => item.latestFailure).map(item => item.latestFailure.jobId)).toEqual([failedJobId]);
      const full = await read(`related-shares/${childId}`);
      expect(full.shares).toHaveLength(52);
      expect(full.shares[0].members).toEqual([{ documentId: childId, title: '版本 49', treePath: null, position: 0 }]);
      expect((await read(`shares/${childId}`)).shares).toHaveLength(51);
    } finally {
      await server.close();
      traced.close();
    }
  });

  it('指定去向仍须命中当前成员；同一时间入队的成功任务覆盖旧失败，不能串到其他链接', async () => {
    const singleId = db.prepare('SELECT publication_id FROM publish_jobs WHERE id = ?').pluck().get(failedJobId);
    const select = async (id: string, publicationId: string) => (await app.inject({
      url: `/api/device/related-shares/${id}?publicationId=${publicationId}`,
      headers: { authorization: device.authorization },
    })).json().data.shares;
    expect(await select(otherId, directoryShare.publicationId)).toEqual([]);
    expect(await select(childId, directoryShare.publicationId)).toMatchObject([{ publicationId: directoryShare.publicationId }]);
    db.prepare(`INSERT INTO publish_jobs (id, publication_id, device_epoch, state, created_at, updated_at)
      SELECT ?, publication_id, 0, 'done', created_at, updated_at FROM publish_jobs WHERE id = ?`)
      .run(randomUUID(), failedJobId);
    const interrupted = randomUUID();
    db.prepare(`INSERT INTO publish_jobs (id, publication_id, device_epoch, state, error_code, created_at, updated_at)
      VALUES (?, ?, 0, 'interrupted', 'STOPPED', 6000, 6000)`).run(interrupted, directoryShare.publicationId);
    expect((await related(childId)).json().data.shares).toMatchObject([
      { publicationId: singleId, latestFailure: null },
      { publicationId: directoryShare.publicationId, latestFailure: { jobId: interrupted, code: 'STOPPED' } },
    ]);
  });

  it('同一链接同时满足根直接与目录成员时只返回一次，且成员路径身份必须可验证', async () => {
    // 查询根文档：它既是 publication 的根，也出现在自己目录的成员里，不能返回两条。
    const rootHits = (await related(rootId)).json().data.shares
      .filter((share: { publicationId: string }) => share.publicationId === directoryShare.publicationId);
    expect(rootHits).toHaveLength(1);

    // 成员路径必须指向自身文档 ID；错位或非法路径的链接不能出现在列表里。
    db.prepare('UPDATE share_revision_documents SET tree_path = ? WHERE revision_id = ? AND document_id = ?')
      .run(`/${rootId}/${otherId}`, directoryShare.revisionId, childId);
    const broken = (await related(childId)).json().data.shares;
    expect(broken.some((share: { publicationId: string }) =>
      share.publicationId === directoryShare.publicationId)).toBe(false);
  });

  it('过期判断使用服务端当前时间，客户端传入的旧时间不能延长链接寿命', async () => {
    const expired = { publicationId: randomUUID(), revisionId: randomUUID() };
    seedShare({ ...expired, shortId: 'efghijklmnopqrstuvwxyz', rootDocumentId: rootId, title: '项目手册',
      html: '<p>已过期</p>', directoryCount: 0, createdAt: 500, expiresAt: Date.now() - 1 });
    // 列表接口不再返回已过期链接。
    expect((await related(rootId)).json().data.shares
      .some((share: { publicationId: string }) => share.publicationId === expired.publicationId)).toBe(false);
    // 策略接口拒绝过期链接，即使请求携带的客户端时间远早于截止时间。
    const rejected = await patch(expired.publicationId, {
      baseRevisionId: expired.revisionId, version: 0, remark: '过期链接',
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().code).toBe('SHARE_INACTIVE');
    // 跟随检查同样只认服务端时间：把 at 传成很久以前也不能绕过截止。
    expect(checkFollowAppend(db, { publicationId: expired.publicationId, notebookId, documentId: lateId,
      treePath: `/${rootId}/${lateId}`, at: 0, policyVersion: 0 })).toBe('SHARE_INACTIVE');
  });

  it('当前版本指针失效或指向非 active 版本时，跟随检查一律判为不可更新', async () => {
    const broken = { publicationId: randomUUID(), revisionId: randomUUID() };
    seedShare({ ...broken, shortId: 'fghijklmnopqrstuvwxyz', rootDocumentId: rootId, title: '项目手册',
      html: '<p>指针失效</p>', directoryCount: 0, createdAt: 600 });
    db.prepare('UPDATE publications SET current_revision_id = NULL WHERE id = ?').run(broken.publicationId);
    expect(checkFollowAppend(db, { publicationId: broken.publicationId, notebookId, documentId: lateId,
      treePath: `/${rootId}/${lateId}`, at: Date.now(), policyVersion: 0 })).toBe('SHARE_INACTIVE');

    const superseded = { publicationId: randomUUID(), revisionId: randomUUID() };
    seedShare({ ...superseded, shortId: 'ghijklmnopqrstuvwxyz1', rootDocumentId: rootId, title: '项目手册',
      html: '<p>非当前版本</p>', directoryCount: 0, createdAt: 700 });
    db.prepare("UPDATE revisions SET state = 'superseded' WHERE id = ?").run(superseded.revisionId);
    expect(checkFollowAppend(db, { publicationId: superseded.publicationId, notebookId, documentId: lateId,
      treePath: `/${rootId}/${lateId}`, at: Date.now(), policyVersion: 0 })).toBe('SHARE_INACTIVE');
  });

  it('失败任务没有记录准确文档身份时不猜测，未来时间的记录也不作为证据', async () => {
    // 多篇任务或旧任务没有 document_id：不能凭基线或成员清单推断是哪一篇失败。
    db.prepare('UPDATE publish_jobs SET document_id = NULL WHERE id = ?').run(failedJobId);
    const single = (await related(childId)).json().data.shares
      .find((share: { rootDocumentId: string }) => share.rootDocumentId === childId);
    expect(single.latestFailure).toMatchObject({ jobId: failedJobId, code: 'EXPORT_FAILED' });
    expect(single.latestFailure).not.toHaveProperty('documentId');

    // 晚于服务端当前时间的记录不是可信证据，宁可暂时不展示。
    db.prepare('UPDATE publish_jobs SET updated_at = ? WHERE id = ?')
      .run(Date.now() + 60_000, failedJobId);
    const future = (await related(childId)).json().data.shares
      .find((share: { rootDocumentId: string }) => share.rootDocumentId === childId);
    expect(future.latestFailure).toBeNull();
  });

  it('整本分享允许多个顶层目录，仍按成员身份与路径格式核对', async () => {
    const notebookShare = { publicationId: randomUUID(), revisionId: randomUUID() };
    seedShare({ ...notebookShare, shortId: 'hijklmnopqrstuvwxyz12', rootDocumentId: rootId, title: '项目手册',
      html: '<p>整本正文</p>', directoryCount: 2, createdAt: 800, documents: [
        { documentId: rootId, title: '项目手册', treePath: `/${rootId}`, position: 0 },
        { documentId: otherId, title: '内部草稿', treePath: `/${otherId}`, position: 1 },
      ] });
    const shares = (await related(otherId)).json().data.shares;
    const notebook = shares.find((share: { publicationId: string }) =>
      share.publicationId === notebookShare.publicationId);
    expect(notebook).toMatchObject({ hasDirectory: true, membersComplete: true });
    expect(notebook.members.map((member: { documentId: string; treePath: string }) =>
      [member.documentId, member.treePath])).toEqual([[rootId, `/${rootId}`], [otherId, `/${otherId}`]]);

    // 整本范围显式选择后用 '/' 表示，不要求成员都在根文档子树内。
    const enabled = await patch(notebookShare.publicationId, {
      baseRevisionId: notebookShare.revisionId, version: 0, enabled: true, scope: 'notebook',
      baselineIds: [rootId, otherId],
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().data.workflow).toMatchObject({ enabled: true, scope: 'notebook', rootPath: '/' });
  });

  it('参数或设备无效时拒绝，不返回猜测的链接', async () => {
    expect((await app.inject({ url: `/api/device/related-shares/${childId}` })).statusCode).toBe(401);
    expect((await related('not-a-document')).statusCode).toBe(400);
  });
});

describe('跟随策略', () => {
  it('显式开启时记录树内全部文档，普通保存只能自动纳入此后新建的文档', async () => {
    const enabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree',
      rootPath: `/${rootId}`, remark: '对外版', baselineIds: [rootId, childId, otherId],
    });
    expect(enabled.statusCode).toBe(200);
    const data = enabled.json().data;
    expect(data.workflow).toMatchObject({ enabled: true, scope: 'tree', rootPath: `/${rootId}`, version: 1,
      excludedIds: [], baselineIds: [childId, otherId, rootId].sort() });
    expect(data.remark).toBe('对外版');
    const enabledAt = data.workflow.enabledAt as number;
    expect(enabledAt).toEqual(expect.any(Number));

    const base = { publicationId: directoryShare.publicationId, notebookId, policyVersion: 1 };
    // 开启时已在树内的 47 篇（这里用 otherId 代表）永久需要手动纳入。
    expect(checkFollowAppend(db, { ...base, documentId: otherId, treePath: `/${rootId}/${otherId}`,
      at: enabledAt + 1 })).toBe('BASELINE_DOCUMENT');
    // 开启之后新建的文档才允许自动跟随。
    expect(checkFollowAppend(db, { ...base, documentId: lateId, treePath: `/${rootId}/${lateId}`,
      at: enabledAt + 1 })).toBeUndefined();
    expect(checkFollowAppend(db, { ...base, documentId: lateId, treePath: `/${rootId}/${lateId}`,
      at: enabledAt - 1 })).toBe('BEFORE_ENABLED');
    expect(checkFollowAppend(db, { ...base, policyVersion: 0, documentId: lateId,
      treePath: `/${rootId}/${lateId}`, at: enabledAt + 1 })).toBe('POLICY_VERSION_MISMATCH');
    expect(checkFollowAppend(db, { ...base, documentId: lateId, treePath: `/${otherId}/${lateId}`,
      at: enabledAt + 1 })).toBe('SCOPE_MISMATCH');
    expect(checkFollowAppend(db, { ...base, documentId: lateId, treePath: `/${rootId}/${childId}`,
      at: enabledAt + 1 })).toBe('TREE_PATH_INVALID');

    const excluded = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 1, excludedIds: [otherId],
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json().data.workflow.version).toBe(2);
    expect(checkFollowAppend(db, { ...base, policyVersion: 2, documentId: lateId,
      treePath: `/${rootId}/${otherId}/${lateId}`, at: enabledAt + 1 })).toBe('EXCLUDED');

    // 新文档已经出现在线上版本时不能重复纳入。
    db.prepare(`INSERT INTO share_revision_documents (revision_id, document_id, position, title, tree_path, html)
      VALUES (?, ?, 2, '后来新建', ?, '<p>后来新建</p>')`)
      .run(directoryShare.revisionId, lateId, `/${rootId}/${lateId}`);
    db.prepare('UPDATE revisions SET share_directory_count = 3 WHERE id = ?').run(directoryShare.revisionId);
    expect(checkFollowAppend(db, { ...base, policyVersion: 2, documentId: lateId,
      treePath: `/${rootId}/${lateId}`, at: enabledAt + 1 })).toBe('ALREADY_INCLUDED');
  });

  it('版本或线上版本不一致时不会覆盖，且只接受显式的范围与基线', async () => {
    const missingScope = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true,
    });
    expect(missingScope.statusCode).toBe(400);
    expect(missingScope.json().code).toBe('WORKFLOW_SCOPE_REQUIRED');

    const missingRoot = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree',
    });
    expect(missingRoot.statusCode).toBe(400);
    expect(missingRoot.json().code).toBe('WORKFLOW_ROOT_REQUIRED');

    const missingBaseline = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
    });
    expect(missingBaseline.statusCode).toBe(400);
    expect(missingBaseline.json().code).toBe('WORKFLOW_BASELINE_REQUIRED');

    const incompleteBaseline = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, otherId],
    });
    expect(incompleteBaseline.statusCode).toBe(400);
    expect(incompleteBaseline.json().code).toBe('WORKFLOW_BASELINE_INCOMPLETE');

    const enabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, childId],
    });
    expect(enabled.statusCode).toBe(200);

    const staleVersion = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, remark: '旧页面',
    });
    expect(staleVersion.statusCode).toBe(409);
    expect(staleVersion.json().code).toBe('SHARE_WORKFLOW_VERSION_CONFLICT');

    const staleRevision = await patch(directoryShare.publicationId, {
      baseRevisionId: randomUUID(), version: 1, remark: '旧版本',
    });
    expect(staleRevision.statusCode).toBe(409);
    expect(staleRevision.json().code).toBe('BASE_CONFLICT');

    const readerSettings = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 1, visibility: 'public',
    });
    expect(readerSettings.statusCode).toBe(400);
    expect(readerSettings.json().code).toBe('BAD_REQUEST');
  });

  it('只改备注不会开启跟随，备注也不会进入读者页面和分享 meta', async () => {
    const renamed = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, remark: '内部备注名-不要外泄',
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.workflow).toMatchObject({ enabled: false, version: 1, enabledAt: null });
    expect(renamed.json().data.workflow.scope).toBe('tree');

    const listed = (await related(childId)).json().data.shares
      .find((share: { publicationId: string }) => share.publicationId === directoryShare.publicationId);
    expect(listed.remark).toBe('内部备注名-不要外泄');

    const page = await app.inject({ url: `/p/${shortDirectory}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('目录正文');
    expect(page.body).not.toContain('内部备注名-不要外泄');
    // 只检查站外卡片元数据，样式中的 dialog::backdrop 同样含有 “og:”。
    expect(load(page.body)('meta[property^="og:"], meta[name^="twitter:"]')).toHaveLength(0);
  });

  it('停用后再开启必须重新确认整棵树，不能沿用旧基线偷偷纳入', async () => {
    const enabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, childId],
    });
    expect(enabled.statusCode).toBe(200);
    const disabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 1, enabled: false,
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().data.workflow).toMatchObject({ enabled: false, enabledAt: null, version: 2,
      rootPath: `/${rootId}` });

    const noBaseline = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 2, enabled: true,
    });
    expect(noBaseline.statusCode).toBe(400);
    expect(noBaseline.json().code).toBe('WORKFLOW_BASELINE_REQUIRED');

    const reenabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 2, enabled: true,
      baselineIds: [rootId, childId],
    });
    expect(reenabled.statusCode).toBe(200);
    expect(reenabled.json().data.workflow).toMatchObject({ enabled: true, version: 3 });
    expect(reenabled.json().data.workflow.enabledAt)
      .toBeGreaterThanOrEqual(enabled.json().data.workflow.enabledAt);
  });

  it('同一策略版本只能成功写入一次，后到的并发请求被拒绝', async () => {
    const body = { baseRevisionId: directoryShare.revisionId, version: 0, remark: '并发备注' };
    expect((await patch(directoryShare.publicationId, body)).statusCode).toBe(200);
    const second = await patch(directoryShare.publicationId, body);
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe('SHARE_WORKFLOW_VERSION_CONFLICT');
    // 备注是作者私有数据：只有持设备凭据的接口能读到。
    expect((await app.inject({ url: `/api/device/related-shares/${childId}` })).statusCode).toBe(401);
    const listed = (await related(childId)).json().data.shares
      .find((share: { publicationId: string }) => share.publicationId === directoryShare.publicationId);
    expect(listed.remark).toBe('并发备注');
  });

  it('新增排除只缩小范围，撤掉排除才算扩大并重新确认基线', async () => {
    const enabled = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, childId, otherId],
    });
    expect(enabled.statusCode).toBe(200);
    const excluded = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 1, excludedIds: [otherId],
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json().data.workflow.excludedIds).toEqual([otherId]);

    // 撤掉排除会把内部草稿重新纳入，必须重新提交当时的完整树快照。
    const missingBaseline = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 2, excludedIds: [],
    });
    expect(missingBaseline.statusCode).toBe(400);
    expect(missingBaseline.json().code).toBe('WORKFLOW_BASELINE_REQUIRED');

    const widened = await patch(directoryShare.publicationId, {
      baseRevisionId: directoryShare.revisionId, version: 2, excludedIds: [],
      baselineIds: [rootId, childId, otherId],
    });
    expect(widened.statusCode).toBe(200);
    expect(widened.json().data.workflow).toMatchObject({ excludedIds: [], version: 3 });
  });

  it('撤销链接不再接受策略修改，成员不完整的链接也不允许开启', async () => {
    expect((await patch(randomUUID(), {
      baseRevisionId: randomUUID(), version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
    })).statusCode).toBe(404);
    const revokedShare = db.prepare(`SELECT p.id AS id, p.current_revision_id AS revisionId
      FROM publications p JOIN shares s ON s.publication_id = p.id WHERE s.short_id = ?`)
      .get(shortRevoked) as { id: string; revisionId: string };
    const inactive = await patch(revokedShare.id, {
      baseRevisionId: revokedShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, childId],
    });
    expect(inactive.statusCode).toBe(409);
    expect(inactive.json().code).toBe('SHARE_INACTIVE');

    const incomplete = await patch(incompleteShare.publicationId, {
      baseRevisionId: incompleteShare.revisionId, version: 0, enabled: true, scope: 'tree', rootPath: `/${rootId}`,
      baselineIds: [rootId, childId],
    });
    expect(incomplete.statusCode).toBe(409);
    expect(incomplete.json().code).toBe('SHARE_METADATA_INCOMPLETE');
  });
});
