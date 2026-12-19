-- AND-4：设备在线租约与智能体能力快照。
--
-- 设备隧道连接（connection）与心跳（heartbeat）分开持久化：
-- - connection_id 标识服务端当前接受的隧道连接；旧连接的心跳/断开不能覆盖新连接；
-- - state=connected 且 expires_at 未过期才算在线；服务进程重启后由 DeviceService.recoverOrphanedLeases 置为 disconnected；
-- - devices.status 仍用于兼容旧客户端，但读接口以租约推导出的状态为准。
CREATE TABLE IF NOT EXISTS device_leases (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  owner_id TEXT,
  team_id TEXT,
  state TEXT NOT NULL DEFAULT 'disconnected' CHECK (state IN ('connected', 'disconnected')),
  connected_at TEXT,
  last_heartbeat_at TEXT,
  expires_at TEXT,
  disconnected_at TEXT,
  close_code INTEGER,
  close_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_leases_state_expiry
  ON device_leases (state, expires_at);
CREATE INDEX IF NOT EXISTS idx_device_leases_owner
  ON device_leases (team_id, owner_id);

-- PC 通过隧道上报的本机智能体快照（安装/登录/模型/连接状态）。
-- 即使服务端暂时探测不到设备，管理端也能看到最后一次上报的模型清单；
-- 但 GET /api/devices/:id/agents 在设备离线时仍返回 DEVICE_OFFLINE，不把缓存当作在线。
CREATE TABLE IF NOT EXISTS device_agent_capabilities (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  owner_id TEXT,
  team_id TEXT,
  installed INTEGER NOT NULL DEFAULT 0,
  version TEXT,
  login TEXT NOT NULL DEFAULT 'unknown',
  models_json TEXT NOT NULL DEFAULT '[]',
  concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'missing',
  connection_state TEXT NOT NULL DEFAULT 'offline',
  error TEXT,
  observed_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_agent
  ON device_agent_capabilities (agent_id);
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_team
  ON device_agent_capabilities (team_id, connection_state);
