-- 0 表示单篇，正数表示目录篇数；保留独立计数，历史恢复后仍能识别缺失的目录成员。
ALTER TABLE revisions ADD COLUMN share_directory_count INTEGER CHECK (share_directory_count >= 0);

-- 只回填已有明确结果的版本，不能从可能已残缺的目录推断原来有几篇。
UPDATE revisions SET share_directory_count = recorded.directory_count
FROM (
  SELECT revision_id, MIN(CASE json_extract(result_json, '$.hasDirectory')
    WHEN 0 THEN 0 WHEN 1 THEN json_extract(result_json, '$.documentCount') END) AS directory_count
  FROM publish_jobs WHERE state = 'done' AND revision_id IS NOT NULL AND json_valid(result_json)
  GROUP BY revision_id
) AS recorded
WHERE revisions.id = recorded.revision_id AND recorded.directory_count IS NOT NULL
  AND revisions.publication_id IN (SELECT id FROM publications WHERE kind = 'share');

-- 分享可以在同一版本包含多篇文档，范围不能按链接之外的文档身份复用。
CREATE TABLE share_revision_dynamic_scopes (
  revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  PRIMARY KEY (revision_id, document_id)
);
