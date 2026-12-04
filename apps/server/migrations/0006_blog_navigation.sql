-- 博客位置属于发布副本；同一文档的普通分享不能改动这组数据。
ALTER TABLE posts ADD COLUMN notebook_id TEXT;
ALTER TABLE posts ADD COLUMN hpath TEXT;
ALTER TABLE posts ADD COLUMN tree_path TEXT;
ALTER TABLE posts ADD COLUMN sibling_order INTEGER;
ALTER TABLE revisions ADD COLUMN has_body INTEGER NOT NULL DEFAULT 1;
ALTER TABLE revisions ADD COLUMN auto_summary TEXT;
