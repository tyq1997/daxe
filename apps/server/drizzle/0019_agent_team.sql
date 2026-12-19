-- TAN-9891 / M7-4：Agent 归属（personal/team）与共享
--
-- team_id 为 NULL 表示个人 Agent（只有 Owner 可见）；
-- 非 NULL 表示团队 Agent（该团队成员可见，跨团队不可见）。
-- 凭据（env）不随 API 返回明文，只返回 key（见 toAgentView）。

ALTER TABLE agents ADD COLUMN team_id TEXT;
CREATE INDEX IF NOT EXISTS idx_agents_team ON agents (team_id);