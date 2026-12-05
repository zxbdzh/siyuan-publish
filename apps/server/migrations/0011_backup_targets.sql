-- M5-4：备份目标与去重块计数；同一次备份的清单和块可由本地或 S3 保存（D129）。
ALTER TABLE backup_snapshots ADD COLUMN target TEXT NOT NULL DEFAULT 'local';
ALTER TABLE backup_snapshots ADD COLUMN block_count INTEGER NOT NULL DEFAULT 0;
