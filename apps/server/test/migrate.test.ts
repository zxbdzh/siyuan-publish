import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';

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
    } finally {
      upgraded.close();
    }
  });

  it('重复打开不会重复应用迁移', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));

    const first = await openDatabase(dataDir);
    first.close();

    const second = await openDatabase(dataDir);
    try {
      const applied = second.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all();
      expect(applied).toEqual(['0001_init.sql', '0002_device_authorizations.sql', '0003_publish_job_intake.sql', '0004_publish_job_result.sql', '0005_publish_job_posts.sql', '0006_blog_navigation.sql', '0007_search.sql', '0008_interactions.sql', '0009_comments.sql', '0010_comment_notifications.sql', '0011_backup_targets.sql', '0012_recent_posts_index.sql', '0013_share_documents.sql', '0014_share_restore_audit.sql', '0015_device_claim_status.sql', '0016_revision_title_image.sql', '0017_dynamic_scope.sql', '0018_share_dynamic_scope.sql', '0019_share_burn.sql', '0020_share_workflows.sql', '0021_document_protection.sql', '0022_publication_review.sql']);
    } finally {
      second.close();
    }
  });
});
