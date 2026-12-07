-- 短码有效期内保留领取结果，网页可以核对设备；同一个领取凭据仍只能发出一次令牌。
ALTER TABLE device_authorizations ADD COLUMN claimed_device_id TEXT;
