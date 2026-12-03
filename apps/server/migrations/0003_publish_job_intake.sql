-- 接收时还没有发布对象；保留早期数据库中的任务及其状态。
ALTER TABLE publish_jobs RENAME TO publish_jobs_before_intake;

CREATE TABLE publish_jobs (
  id TEXT PRIMARY KEY,
  publication_id TEXT,
  device_id TEXT,
  device_epoch INTEGER NOT NULL,
  base_revision_id TEXT,
  source_updated_at INTEGER,
  digest TEXT,
  payload_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'failed', 'done', 'interrupted')),
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  idempotency_key TEXT
);

INSERT INTO publish_jobs (id, publication_id, device_id, device_epoch, base_revision_id,
  source_updated_at, digest, payload_path, state, error_code, error_message, attempts, created_at, updated_at)
SELECT id, publication_id, device_id, device_epoch, base_revision_id,
  source_updated_at, digest, payload_path, state, error_code, error_message, attempts, created_at, updated_at
FROM publish_jobs_before_intake;

DROP TABLE publish_jobs_before_intake;
CREATE INDEX idx_publish_jobs_state ON publish_jobs(state, created_at);
CREATE UNIQUE INDEX idx_publish_jobs_idempotency ON publish_jobs(device_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
