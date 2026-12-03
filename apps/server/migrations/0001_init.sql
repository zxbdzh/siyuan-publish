-- M0 初始数据结构。时间统一使用 Unix 毫秒。
-- 正文 HTML 存 SQLite；图片和附件只存内容哈希，具体文件在 /data/assets。

CREATE TABLE site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE author_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  github_id TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  auto_publish INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  authorized_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

-- 同一时间只允许一台自动发布设备。
CREATE UNIQUE INDEX idx_devices_auto_publish ON devices(auto_publish) WHERE auto_publish = 1;

CREATE TABLE admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- 站点级发布纪元：设备接管时递增，旧 epoch 任务不能提交。
CREATE TABLE publish_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0,
  auto_device_id TEXT REFERENCES devices(id)
);

CREATE TABLE blog_roots (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL,
  path TEXT NOT NULL,
  nav_name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (notebook_id, path)
);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL,
  title TEXT NOT NULL,
  hpath TEXT NOT NULL,
  source_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE publications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('share', 'post')),
  document_id TEXT NOT NULL REFERENCES documents(id),
  current_revision_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_publications_document ON publications(document_id, kind);

CREATE TABLE shares (
  publication_id TEXT PRIMARY KEY REFERENCES publications(id),
  short_id TEXT NOT NULL UNIQUE,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'link', 'password')),
  password_hash TEXT,
  expires_at INTEGER,
  discoverable INTEGER NOT NULL DEFAULT 0,
  indexable INTEGER NOT NULL DEFAULT 0,
  auto_update INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE posts (
  publication_id TEXT PRIMARY KEY REFERENCES publications(id),
  alias TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'withdrawn', 'draft')),
  discoverable INTEGER NOT NULL DEFAULT 1,
  indexable INTEGER NOT NULL DEFAULT 1,
  auto_update_paused INTEGER NOT NULL DEFAULT 0,
  first_published_at INTEGER,
  updated_at INTEGER,
  withdrawn_at INTEGER
);

CREATE TABLE post_aliases (
  alias TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE revisions (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  digest TEXT NOT NULL,
  summary TEXT,
  source_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by_device_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'superseded', 'withdrawn')),
  UNIQUE (publication_id, seq)
);
CREATE INDEX idx_revisions_publication ON revisions(publication_id, seq DESC);

CREATE TABLE assets (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE revision_assets (
  revision_id TEXT NOT NULL REFERENCES revisions(id),
  asset_hash TEXT NOT NULL REFERENCES assets(hash),
  logical_path TEXT NOT NULL,
  PRIMARY KEY (revision_id, asset_hash, logical_path)
);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE post_tags (
  publication_id TEXT NOT NULL REFERENCES publications(id),
  tag_id INTEGER NOT NULL REFERENCES tags(id),
  PRIMARY KEY (publication_id, tag_id)
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  parent_id TEXT REFERENCES comments(id),
  nickname TEXT NOT NULL,
  email_enc TEXT,
  email_hash TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'hidden', 'deleted')),
  ip_hash TEXT,
  user_agent_hash TEXT,
  created_at INTEGER NOT NULL,
  approved_at INTEGER
);
CREATE INDEX idx_comments_publication ON comments(publication_id, status, created_at);

CREATE TABLE visits_daily (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  referrer_host TEXT NOT NULL DEFAULT '',
  device_class TEXT NOT NULL DEFAULT 'unknown',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path, referrer_host, device_class)
);

CREATE TABLE publish_jobs (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL,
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
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_publish_jobs_state ON publish_jobs(state, created_at);

CREATE TABLE backup_snapshots (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  manifest_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('running', 'complete', 'failed')),
  error_message TEXT
);

CREATE TABLE av_snapshots (
  revision_id TEXT NOT NULL REFERENCES revisions(id),
  av_id TEXT NOT NULL,
  view_type TEXT NOT NULL,
  columns_json TEXT NOT NULL,
  rows_json TEXT NOT NULL,
  PRIMARY KEY (revision_id, av_id)
);

-- 博客全文索引。应用层在同一事务内维护；短查询走 LIKE 兜底。
CREATE VIRTUAL TABLE post_fts USING fts5(
  publication_id UNINDEXED,
  revision_id UNINDEXED,
  title,
  body,
  tags,
  tokenize = 'trigram'
);
