-- 确认范围随正文版本保存；自动更新复制原确认记录，删行不会悄悄撤销作者已给出的范围。
ALTER TABLE revisions ADD COLUMN dynamic_scope_json TEXT;
