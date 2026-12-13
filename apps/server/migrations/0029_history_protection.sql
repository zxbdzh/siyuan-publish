-- 分享以发布对象为单位暂停，整体恢复用 blog。取消后也保留序号，阻止迟到的旧自动任务。
CREATE TABLE history_pauses (
  scope TEXT PRIMARY KEY,
  paused INTEGER NOT NULL CHECK (paused IN (0,1)),
  version INTEGER NOT NULL UNIQUE
);
-- 旧版本没有逐版标签，无法推断的保留为空。恢复时沿用当前标签。
ALTER TABLE revisions ADD COLUMN post_tags_json TEXT;
UPDATE revisions SET post_tags_json = (
  SELECT json_group_array(name) FROM (SELECT t.name AS name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.publication_id = revisions.publication_id ORDER BY t.name)
) WHERE id IN (SELECT current_revision_id FROM publications WHERE kind = 'post');
