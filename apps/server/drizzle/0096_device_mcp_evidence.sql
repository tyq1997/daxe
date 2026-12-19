-- TAN-11172 / MCP M02：远程设备经已认证隧道回报原生客户端工具可见性。
--
-- 一张 capability 行只保留最后一次被接受（检查时间/序号更新）的工具证据；
-- 设备离线、租约过期、旧 schema 或缺少检查时间时由巡检判定为尚未验证。
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_state TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_tool_count INTEGER;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_tools_json TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_key_tools_json TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_client_version TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_checked_at TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_failure TEXT;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_sequence INTEGER;
ALTER TABLE device_agent_capabilities ADD COLUMN mcp_schema_version INTEGER;
