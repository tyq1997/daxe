-- AND-17：PC 原会话桥接、领取租约与防回环。
--
-- 设计边界：
-- - 一个云端会话在某个账号/设备/智能体上最多映射一条本机原生线程；
--   重放绑定只回读已有映射，不会新建云端会话（断线不重开线程）。
-- - 领取租约按 turn 唯一并带过期时间：同一回合同一时刻只有一个 PC 桥实例可执行；
--   重连时同一 claimId 续租并回读同一回合，已 running 的回合标记 resume，不重复执行。
-- - 只保存用户可见文本与原生线程标识；不落系统提示、工具原始输出或模型密钥。
CREATE TABLE IF NOT EXISTS chat_cloud_native_threads (
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  native_thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id, agent_id, native_thread_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_cloud_native_threads_thread
  ON chat_cloud_native_threads (thread_id, device_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_native_threads_device
  ON chat_cloud_native_threads (device_id, agent_id, updated_at DESC, thread_id);

CREATE TABLE IF NOT EXISTS chat_cloud_bridge_claims (
  turn_id TEXT PRIMARY KEY REFERENCES chat_cloud_turns(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_bridge_claims_owner
  ON chat_cloud_bridge_claims (device_id, agent_id, expires_at);
