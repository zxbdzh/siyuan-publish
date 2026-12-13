-- 每项管理权限各有独立凭据，已绑定设备升级后默认没有这些权限。
CREATE TABLE device_permissions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('comments','stats','topics')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  UNIQUE(device_id, scope)
);
CREATE TRIGGER clear_device_permissions AFTER UPDATE OF revoked_at ON devices
WHEN NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM device_permissions WHERE device_id = NEW.id;
END;
