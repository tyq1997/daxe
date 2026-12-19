/**
 * MCP 工具风险分级与确认策略（M3-4）。
 *
 * 目标：只读工具自动放行；写入需确认；危险工具与批量（>10）需二次确认。
 * 与 TAN-9848 的 command/path 策略（modules/policy）互补：这里针对 MCP 工具调用。
 */

export type ToolRisk = 'read' | 'write' | 'danger';

export interface ToolPolicy {
  risk: ToolRisk;
  /** 人类可读说明，确认卡片直接展示。 */
  reason: string;
  /** 是否总是需要二次确认（危险工具）。 */
  secondConfirm?: boolean;
}

/** 批量操作阈值：影响条数超过该值需要二次确认（验收 2）。 */
export const BULK_CONFIRM_THRESHOLD = 10;

const read = (reason: string): ToolPolicy => ({ risk: 'read', reason });
const write = (reason: string): ToolPolicy => ({ risk: 'write', reason });

/** 19 个 MCP 工具的风险表（与 packages/mcp-server/src/tools.ts 对齐）。 */
export const TOOL_POLICIES: Record<string, ToolPolicy> = {
  list_issues: read('只读查询 issue 列表'),
  get_issue: read('只读读取 issue'),
  list_agents: read('只读查询智能体'),
  get_agent_status: read('只读读取智能体状态'),
  get_run: read('只读读取运行状态'),
  list_projects: read('只读查询项目'),
  search: read('只读搜索'),
  // TAN-9899：知识库只读工具（不需要确认，但仍写审计）
  search_kb: read('只读检索知识库'),
  get_doc: read('只读读取知识库文档'),
  list_collections: read('只读列出知识库集合'),

  create_issue: write('创建 issue 会写入数据库'),
  update_issue: write('修改 issue 字段'),
  set_state: write('修改 issue 状态'),
  set_priority: write('修改 issue 优先级'),
  add_labels: write('修改 issue 标签'),
  assign_issue_to_agent: write('修改 issue 指派'),
  assign_project_to_agent: write('修改项目指派'),
  set_project_auto_assign: write('修改项目自动指派'),
  set_agent_auto_mode: write('修改智能体自动模式'),
  add_comment: write('新增评论'),
  start_run: write('启动一次运行会执行命令'),
  cancel_run: write('取消运行会终止正在执行的任务'),
};

export function toolPolicy(name: string): ToolPolicy {
  return (
    TOOL_POLICIES[name] ?? {
      risk: 'danger',
      reason: `未知工具 ${name}（按危险处理）`,
      secondConfirm: true,
    }
  );
}

/** 影响条数：从参数里推断（批量 id 列表 / count / limit；单条按 1）。 */
export function affectedCount(args: Record<string, unknown>): number {
  for (const key of ['issueIds', 'ids', 'labelIds', 'items', 'runs']) {
    const value = args[key];
    if (Array.isArray(value)) return value.length;
  }
  const count = args['count'];
  if (typeof count === 'number' && Number.isFinite(count) && count >= 0) return Math.floor(count);
  const limit = args['limit'];
  if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) return Math.floor(limit);
  return 1;
}

/** 写入类工具的字段 diff（只列传入的字段，值做短展示）。 */
export function fieldDiff(args: Record<string, unknown>): Array<{ field: string; value: string }> {
  const skip = new Set([
    'id',
    'version',
    'issueId',
    'teamId',
    'agentId',
    'projectId',
    'runId',
    'issueIds',
    'ids',
    'count',
  ]);
  return Object.entries(args)
    .filter(([key]) => !skip.has(key))
    .map(([field, value]) => ({ field, value: preview(value) }))
    .slice(0, 20);
}

function preview(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 117)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.length} 项] ${JSON.stringify(value.slice(0, 5))}`;
  const json = JSON.stringify(value);
  return json.length > 120 ? `${json.slice(0, 117)}…` : json;
}

export interface Assessment {
  tool: string;
  risk: ToolRisk;
  reason: string;
  /** 需要用户确认（写入/危险/批量）。 */
  needsConfirmation: boolean;
  /** 需要二次确认（危险工具或批量 >10）。 */
  needsSecondConfirm: boolean;
  affectedCount: number;
  diff: Array<{ field: string; value: string }>;
}

/** 评估一次工具调用：只读直接放行，其余需要确认（批量/危险再叠加二次确认）。 */
export function assessToolCall(name: string, args: Record<string, unknown> = {}): Assessment {
  const policy = toolPolicy(name);
  const count = affectedCount(args);
  const bulk = count > BULK_CONFIRM_THRESHOLD;
  const needsConfirmation = policy.risk !== 'read';
  return {
    tool: name,
    risk: policy.risk,
    reason: bulk
      ? `${policy.reason}；批量影响 ${count} 条（>${BULK_CONFIRM_THRESHOLD}）`
      : policy.reason,
    needsConfirmation,
    needsSecondConfirm: needsConfirmation && (policy.secondConfirm === true || bulk),
    affectedCount: count,
    diff: policy.risk === 'read' ? [] : fieldDiff(args),
  };
}
