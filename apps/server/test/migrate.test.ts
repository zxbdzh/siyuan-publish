import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/db.js';

let dataDir: string | undefined;

afterEach(async () => {
  if (dataDir) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  }
});

describe('数据库迁移', () => {
  it('创建发布、版本、评论与搜索所需的表', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));
    const db = await openDatabase(dataDir);

    const names = (db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .all() as Array<{ name: string }>).map((row) => row.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'author_account',
        'devices',
        'publish_state',
        'blog_roots',
        'blog_history',
        'blog_topics',
        'share_recommendations',
        'publications',
        'revisions',
        'share_revision_documents',
        'share_revision_dynamic_scopes',
        'share_workflows',
        'assets',
        'comments',
        'visits_daily',
        'publish_jobs',
        'backup_snapshots',
        'av_snapshots',
        'post_fts',
        'post_blocks',
        'post_refs',
      ]),
    );

    db.close();
  });

  it('升级旧库时从发布结果保留目录篇数，不用残缺目录覆盖它', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));
    const oldMigrations = path.join(dataDir, 'old-migrations');
    await mkdir(oldMigrations);
    for (const name of (await readdir('migrations')).filter((name) => /^00(?:0[1-9]|1[0-7])_/.test(name))) {
      await cp(path.join('migrations', name), path.join(oldMigrations, name));
    }
    const old = await openDatabase(dataDir, oldMigrations);
    try {
      old.exec(`
        INSERT INTO documents (id, notebook_id, title, hpath, created_at, updated_at)
          VALUES ('doc', 'book', '合成文档', '/', 0, 0);
        INSERT INTO publications (id, kind, document_id, created_at, updated_at)
          VALUES ('share', 'share', 'doc', 0, 0);
        INSERT INTO shares(publication_id,short_id,visibility,created_at) VALUES ('share','known','link',1);
        INSERT INTO visits_daily(day,path,referrer_host,device_class,count) VALUES
          ('2026-12-01','/p/known','','mobile',3), ('2026-12-01','/p/lost','','mobile',2),
          ('2026-12-01','/p/gone','','mobile',4), ('2026-12-01','/','','mobile',7);
        INSERT INTO revisions (id, publication_id, seq, title, html, digest, created_at, state)
          VALUES ('directory', 'share', 1, '目录', '', 'digest', 0, 'superseded'),
                 ('single', 'share', 2, '单篇', '', 'digest', 0, 'superseded'),
                 ('legacy', 'share', 3, '更早的版本', '', 'digest', 0, 'active');
        INSERT INTO publish_jobs (id, publication_id, revision_id, state, device_epoch, created_at, updated_at, result_json)
          VALUES ('directory-job', 'share', 'directory', 'done', 0, 0, 0, '{"hasDirectory":true,"documentCount":3}'),
                 ('single-job', 'share', 'single', 'done', 0, 0, 0, '{"hasDirectory":false,"documentCount":1}');
      `);
    } finally {
      old.close();
    }
    const upgraded = await openDatabase(dataDir);
    try {
      expect(upgraded.prepare('SELECT share_directory_count FROM revisions ORDER BY seq').pluck().all()).toEqual([3, 0, null]);
      expect(upgraded.prepare('SELECT path,count FROM visits_daily ORDER BY path').all()).toEqual([
        { path: '/', count: 7 }, { path: '@share', count: 3 }, { path: '@unknown', count: 6 },
      ]);
    } finally {
      upgraded.close();
    }
  });

  it('同次升级中途失败时撤销整批脚本，修复后可直接重试', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-upgrade-'));
    const db = await openDatabase(dataDir);
    try {
      const folder = path.join(dataDir, 'pending');
      await mkdir(folder);
      const before = db.prepare('SELECT * FROM schema_migrations').all();
      await writeFile(path.join(folder, '9001_add.sql'), 'ALTER TABLE shares ADD COLUMN sample TEXT;');
      const last = path.join(folder, '9002_verify.sql');
      await writeFile(last, "INSERT INTO site_settings VALUES ('probe', 'new', 1); SELECT * FROM missing_table;");
      await expect(migrate(db, folder)).rejects.toThrow(/missing_table/);
      expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(before);
      expect(db.prepare('SELECT value FROM site_settings WHERE key = ?').get('probe')).toBeUndefined();
      expect(db.pragma('table_info(shares)')).not.toContainEqual(expect.objectContaining({ name: 'sample' }));
      await writeFile(last, 'SELECT sample FROM shares;');
      await migrate(db, folder);
      expect(db.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(before.length + 2);
    } finally {
      db.close();
    }
  });
  it('重复打开不会重复应用迁移', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));

    const first = await openDatabase(dataDir);
    const before = first.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    first.close();

    const second = await openDatabase(dataDir);
    try {
      const applied = second.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all();
      // 核对实际发布的每个迁移文件，防止新增脚本漏执行；重复打开也不能改写应用时间。
      const files = (await readdir(path.resolve('migrations'))).filter(file => /^\d+_.*\.sql$/.test(file)).sort();
      expect(applied).toEqual(files);
      expect(second.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(before);
    } finally {
      second.close();
    }
  });
});
