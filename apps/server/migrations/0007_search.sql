-- 全文索引表 post_fts 已在 0001 建立；短词 LIKE 兜底需要随时可读的纯文本。
ALTER TABLE revisions ADD COLUMN plain_text TEXT;
