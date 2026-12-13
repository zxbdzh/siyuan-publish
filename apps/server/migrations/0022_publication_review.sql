-- 预览正文和附件不落盘，仅存站点独有的签名密钥。重启后在途任务仍可校验。
CREATE TABLE review_key (id INTEGER PRIMARY KEY CHECK (id = 1), secret BLOB NOT NULL);
INSERT INTO review_key (id, secret) VALUES (1, randomblob(32));

-- 旧版本缺少逐篇变化的可靠时间，因此不从整套更新时间猜测。
ALTER TABLE share_revision_documents ADD COLUMN changed_at INTEGER;
ALTER TABLE share_revision_documents ADD COLUMN content_seq INTEGER;
CREATE INDEX share_members_by_document ON share_revision_documents(document_id, revision_id);
CREATE INDEX jobs_by_publication ON publish_jobs(publication_id, created_at DESC);
