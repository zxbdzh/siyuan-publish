-- 专题只保存文章的稳定编号。草稿可以独立编辑，读者始终从已确认的顺序取当前可见内容。
CREATE TABLE blog_topics (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  draft TEXT NOT NULL,
  published TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE share_recommendations (
  publication_id TEXT PRIMARY KEY REFERENCES shares(publication_id) ON DELETE CASCADE,
  post_id TEXT REFERENCES posts(publication_id) ON DELETE CASCADE,
  topic_id TEXT REFERENCES blog_topics(id) ON DELETE CASCADE,
  CHECK ((post_id IS NULL) <> (topic_id IS NULL))
);
