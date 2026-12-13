-- 和成员同生共灭，焚毁或清理历史时不会残留独立的搜索索引。
ALTER TABLE share_revision_documents ADD COLUMN added_seq INTEGER;
ALTER TABLE share_revision_documents ADD COLUMN search_text TEXT;
