-- TAN-10996：把系统预置 Agent（Orchestrator / Builder / Reviewer）从活跃注册表移除，
-- 但保留全部运行历史、评论、审计以及用户添加/授权连接的 Agent。
--
-- 设计要点：
-- 1) 只按固定种子 id 识别，且只在 seed_source 尚未标记时处理；重复执行不会误伤用户实例。
-- 2) 不 DELETE agents 行：runs.agent_id 是 ON DELETE CASCADE，硬删会毁掉运行历史。
--    改为打 seed_source='seed' + enabled=0 + status='disabled' 的「退役」标记，
--    由服务层在注册表列表/指派/派单/项目成员池中统一过滤。
-- 3) 撤掉预置实例的默认指派、认领与候选入口，并清空未完成事项的预置指派，
--    使这些事项可重新分配；已完成事项保留原指派痕迹（历史可查）。

ALTER TABLE agents ADD COLUMN seed_source TEXT;

UPDATE agents
   SET seed_source = 'seed',
       enabled = 0,
       status = 'disabled',
       auto_process_mode = 'off',
       auto_process_labels = '[]',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer')
   AND seed_source IS NULL;

-- 项目默认值 / 成员池：预置实例不再作为默认 agent 或候选成员。
UPDATE projects
   SET default_agent_id = NULL,
       auto_assign_new_issues = 0,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE default_agent_id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer');

DELETE FROM project_agents
 WHERE agent_id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer');

-- 未完成事项：解除对预置 agent 的指派，使其可重新分配；终态事项保留历史指派。
UPDATE issues
   SET assignee_type = NULL,
       assignee_id = NULL,
       version = version + 1,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE assignee_type = 'agent'
   AND assignee_id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer')
   AND state IN (
         SELECT key FROM workflow_states WHERE category NOT IN ('completed', 'canceled')
       );

-- 派单控制：撤掉预置实例的认领/排队入口，保留 dispatch_audit 历史留痕。
DELETE FROM dispatch_jobs
 WHERE agent_id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer')
   AND state IN ('queued', 'running');

DELETE FROM dispatch_control
 WHERE scope = 'agent'
   AND ref_id IN ('agent-orchestrator', 'agent-builder', 'agent-reviewer');
