-- 查询旧任务时返回该任务提交的版本，不能随分享更新而变化。
ALTER TABLE publish_jobs ADD COLUMN revision_id TEXT REFERENCES revisions(id);
