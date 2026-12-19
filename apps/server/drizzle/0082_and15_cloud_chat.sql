-- AND-15：云端线程、消息、端侧映射、执行回执与待投递事件。
--
-- 设计边界：
-- - 云端拥有 thread/turn/message；PC 只执行并回传用户可见结果（AND-17）。
-- - 发送门禁先看目标电脑租约与智能体连接，离线时事务内直接失败，不写消息、不排 outbox。
-- - `(thread_id, client_message_id)` 唯一：同一 clientMessageId 只生成一个回合。
-- - 消息、回合、待投递事件与 accepted 回执在同一事务内写入，避免半条消息。
-- - `thread_devices` 记录端侧映射（origin/target 与本地 clientThreadId），供 PC 原会话桥接（AND-17）。
-- - `events` 当前只产生 `turn.accepted`；SSE 重放、delta/final 由 AND-16 扩展。
CREATE TABLE IF NOT EXISTS chat_cloud_threads (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id TEXT,
  issue_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  origin_device_id TEXT NOT NULL,
  target_device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  model TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_message_preview TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_threads_team_updated
  ON chat_cloud_threads (team_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_threads_creator_updated
  ON chat_cloud_threads (created_by, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_threads_target
  ON chat_cloud_threads (target_device_id, status);

-- 端侧映射：同一账号 + 同一设备 + clientThreadId 幂等；target 端也保留可反查行。
CREATE TABLE IF NOT EXISTS chat_cloud_thread_devices (
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('origin', 'target')),
  client_thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, user_id, device_id, role)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_cloud_thread_devices_client
  ON chat_cloud_thread_devices (user_id, device_id, client_thread_id)
  WHERE client_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_cloud_thread_devices_device
  ON chat_cloud_thread_devices (device_id, thread_id);

CREATE TABLE IF NOT EXISTS chat_cloud_turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  client_message_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('accepted', 'queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  origin_device_id TEXT NOT NULL,
  target_device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  model TEXT,
  seq INTEGER NOT NULL,
  accepted_event_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  completed_at TEXT,
  error_json TEXT,
  options_json TEXT,
  UNIQUE (thread_id, client_message_id),
  UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_turns_thread_created
  ON chat_cloud_turns (thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_turns_target_status
  ON chat_cloud_turns (target_device_id, status);

CREATE TABLE IF NOT EXISTS chat_cloud_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES chat_cloud_turns(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  origin_device_id TEXT NOT NULL,
  content TEXT NOT NULL,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('streaming', 'final', 'failed')),
  attachments_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_messages_thread_seq
  ON chat_cloud_messages (thread_id, seq);

-- 待投递事件（outbox）：AND-15 只落 accepted，delivery_state=pending；
-- PC 领取/回执后由 AND-16/17 更新 delivered/acked，不在发送事务里删事件。
CREATE TABLE IF NOT EXISTS chat_cloud_events (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  turn_id TEXT,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  scope TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  target_device_id TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'delivered', 'acked', 'failed')),
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_events_pending
  ON chat_cloud_events (delivery_state, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_events_target
  ON chat_cloud_events (target_device_id, delivery_state, seq);

-- 执行回执：accepted 在发送事务写入；PC 的 delivery/running/completed/failed
-- 由 AND-17 回传后按 (turn_id, device_id, kind) 幂等更新。
CREATE TABLE IF NOT EXISTS chat_cloud_receipts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_cloud_threads(id) ON DELETE CASCADE,
  turn_id TEXT,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('accepted', 'delivery', 'execution', 'cancelled', 'failed')
  ),
  status TEXT NOT NULL,
  event_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (turn_id, device_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_receipts_thread
  ON chat_cloud_receipts (thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_cloud_receipts_turn
  ON chat_cloud_receipts (turn_id, device_id);
