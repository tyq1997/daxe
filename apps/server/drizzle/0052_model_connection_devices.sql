-- TAN-11053 返修：模型连接绑定设备。
-- 非空 device_id 表示 base_url 中的回环地址属于该设备；服务端不得在自己主机上请求它。
ALTER TABLE model_connections ADD COLUMN device_id TEXT;
CREATE INDEX IF NOT EXISTS idx_model_connections_device ON model_connections (device_id);
