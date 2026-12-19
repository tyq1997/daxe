/**
 * TAN-10996：系统预置 Agent 实例的识别与退役辅助。
 *
 * 这三个 id 是老版本种子数据写入的固定 id。迁移 0030 会把仍存在的实例打上
 * seed_source='seed' 并停用，但**保留行本身**（runs.agent_id 是 ON DELETE CASCADE，
 * 硬删会毁掉运行历史）。所有「活跃注册表 / 候选 / 指派」入口都必须用
 * `isActiveSeedFilter()` 或 `isSeedAgentId()` 把它们排除。
 *
 * 注意：不能只按 id 判断「是否退役」——用户可能显式克隆/复用同名 agent，
 * 只有 id 恰好撞上这三个且未被迁移标记的行才视为系统种子。
 */
export const SEEDED_AGENT_IDS = [
  'agent-orchestrator',
  'agent-builder',
  'agent-reviewer',
] as const;

export type SeededAgentId = (typeof SEEDED_AGENT_IDS)[number];

export function isSeedAgentId(id: string | null | undefined): id is SeededAgentId {
  return id != null && (SEEDED_AGENT_IDS as readonly string[]).includes(id);
}

/** SQL 片段：只匹配「已退役」的系统种子行（seed_source='seed'）。 */
export const RETIRED_SEED_SQL = "seed_source = 'seed'";

/** SQL 片段：匹配活跃 agent（未退役的系统种子或用户 agent）。 */
export const ACTIVE_AGENT_SQL = `(seed_source IS NULL OR seed_source <> 'seed')`;
