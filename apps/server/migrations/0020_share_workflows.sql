-- 每条分享独立保存跟随策略；没有记录表示仍是手动维护，发布流程不会隐式创建或修改。
CREATE TABLE share_workflows (
  publication_id TEXT PRIMARY KEY REFERENCES publications(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- 未显式选择范围前保持 NULL，避免把默认值当成作者选过的范围。
  scope TEXT CHECK (scope IN ('tree', 'notebook')),
  -- tree 为根文档的内部文档树路径（只含文档 ID）；notebook 固定为 '/'。
  root_path TEXT,
  -- 开启或扩大范围的时间：只有此后新建且在范围内的文档才允许自动纳入。
  enabled_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  -- 排除的目录/文档 ID 与开启时树内已有文档 ID；写入时限制数量、格式并校验唯一性。
  excluded_ids_json TEXT NOT NULL DEFAULT '[]',
  baseline_ids_json TEXT NOT NULL DEFAULT '[]',
  remark TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- 入队时若能确认任务只涉及一篇文档，就把它记在任务上；设备接口据此准确定位失败，不必回读上传清单。
ALTER TABLE publish_jobs ADD COLUMN document_id TEXT;
