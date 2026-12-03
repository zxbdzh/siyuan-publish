-- 待确认的请求独立保存，只有插件领取令牌时才创建正式设备。
CREATE TABLE device_authorizations (
  device_code_hash TEXT PRIMARY KEY NOT NULL,
  user_code_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  request_ip TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER
);
