-- 不依赖 documents 外键，尚未发布但可能被自动纳入的源文档也能提前暂停。
CREATE TABLE document_protection (
  document_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
  version INTEGER NOT NULL UNIQUE CHECK (version > 0),
  updated_at INTEGER NOT NULL
);
