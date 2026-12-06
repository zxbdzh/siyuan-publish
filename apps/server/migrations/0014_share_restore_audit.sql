-- 恢复已撤销分享时保留恢复时间，记录才能区分「从未撤销」与「撤销后恢复」。
ALTER TABLE shares ADD COLUMN restored_at INTEGER;
