-- 主文档保留在 revisions 中供旧阅读及历史预览读取；这里保存多篇版本的完整目录和附加正文。
CREATE TABLE share_revision_documents (
  revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  tree_path TEXT NOT NULL,
  html TEXT NOT NULL,
  PRIMARY KEY (revision_id, document_id),
  UNIQUE (revision_id, position)
);
