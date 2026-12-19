-- TAN-11037：平台专属可选配置（只存非敏感偏好，不存密钥）。
-- OpenClaud/OpenClaw 用 serverName/mcpMode 生成原生 MCP 客户端命令。
ALTER TABLE agents ADD COLUMN platform_config TEXT NOT NULL DEFAULT '{}';
