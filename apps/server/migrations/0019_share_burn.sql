-- 阅后即焚是分享上的独立开关：与可见性、密码、有效期叠加，不新增 visibility 取值。
ALTER TABLE shares ADD COLUMN burn_after_read INTEGER NOT NULL DEFAULT 0;
-- 焚毁时间同时作为判定依据：非空即已用掉，会话窗口从这里开始计时。
ALTER TABLE shares ADD COLUMN burned_at INTEGER;
