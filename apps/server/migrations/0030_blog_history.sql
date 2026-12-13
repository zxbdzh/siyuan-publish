-- 只留导航、位置及版本引用。正文仍由各自的历史保留上限管理，清掉任何一篇后不再提供整体恢复。
CREATE TABLE blog_history (
  job_id TEXT PRIMARY KEY REFERENCES publish_jobs(id) ON DELETE CASCADE,
  roots_json TEXT NOT NULL,
  entries_json TEXT NOT NULL
);
