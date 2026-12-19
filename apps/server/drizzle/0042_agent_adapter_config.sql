-- TAN-11033：Agent 平台专属配置（首批用于扣子 Coze）。
-- 只放非敏感配置（botId / apiBase / 执行方式 / 能力开关），凭据仍走密钥保险库。
ALTER TABLE agents ADD COLUMN adapter_config TEXT NOT NULL DEFAULT '{}';
