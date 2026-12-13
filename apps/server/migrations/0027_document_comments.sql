-- 不用当前版本猜测旧留言所处的版本或资料集篇目。博客始终只对应一篇。
ALTER TABLE comments ADD COLUMN document_id TEXT;
ALTER TABLE comments ADD COLUMN content_seq INTEGER;
ALTER TABLE comments ADD COLUMN needs_confirmation INTEGER NOT NULL DEFAULT 0 CHECK (needs_confirmation IN (0,1));
UPDATE comments SET document_id = (SELECT p.document_id FROM publications p WHERE p.id = comments.publication_id)
  WHERE publication_id IN (SELECT id FROM publications WHERE kind = 'post');
CREATE INDEX idx_comments_member ON comments (publication_id, document_id, status, created_at);
CREATE INDEX idx_comments_inbox ON comments (status, created_at DESC, id);

-- 普通发布、整套改选和历史恢复最终都在同一事务内切换此指针。
-- 移出时冻结原讨论，重新加入不隐式放行，审核状态与恢复展示分开。
CREATE TRIGGER pause_removed_discussions AFTER UPDATE OF current_revision_id ON publications
WHEN NEW.kind = 'share' AND OLD.current_revision_id IS NOT NEW.current_revision_id BEGIN
  UPDATE comments SET needs_confirmation = 1
    WHERE publication_id = NEW.id AND document_id IS NOT NULL AND document_id <> NEW.document_id
    AND NOT EXISTS (SELECT 1 FROM share_revision_documents m
      WHERE m.revision_id = NEW.current_revision_id AND m.document_id = comments.document_id);
END;
