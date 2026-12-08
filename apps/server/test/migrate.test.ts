import { mkdtemp, rm } from 'node:fs/promises';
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

  it('重复打开不会重复应用迁移', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'siyuan-publish-'));

    const first = await openDatabase(dataDir);
    first.close();

    const second = await openDatabase(dataDir);
    try {
      const applied = second.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all();
      expect(applied).toEqual(['0001_init.sql', '0002_device_authorizations.sql', '0003_publish_job_intake.sql', '0004_publish_job_result.sql', '0005_publish_job_posts.sql', '0006_blog_navigation.sql', '0007_search.sql', '0008_interactions.sql', '0009_comments.sql', '0010_comment_notifications.sql', '0011_backup_targets.sql', '0012_recent_posts_index.sql', '0013_share_documents.sql', '0014_share_restore_audit.sql', '0015_device_claim_status.sql', '0016_revision_title_image.sql', '0017_dynamic_scope.sql']);
    } finally {
      second.close();
    }
  });
});
