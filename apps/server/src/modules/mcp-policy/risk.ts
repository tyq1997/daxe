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

/** MCP 工具风险表（与 packages/mcp-server/src/tools.ts 的 Studio 工具集对齐）。 */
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

  // TAN-11269：Daxe Studio 建站、导入、预览、排错、视觉验收、部署与代码仓库工具。
  studio_list_templates: read('只读检索 Studio 模板'),
  studio_list_projects: read('只读列出 Studio 项目'),
  studio_get_project: read('只读读取 Studio 项目配置与设计规范'),
  studio_check_env: read('只读检查 Studio 运行环境'),
  studio_get_status: read('只读读取 Studio 项目与预览状态'),
  studio_get_errors: read('只读读取 Studio 编译/运行/网络诊断'),
  studio_capture_preview: read('截取 Studio 预览并生成临时截图资产'),
  studio_list_annotations: read('只读读取 Studio 页面批注'),
  studio_get_deploy_config: read('只读读取 Studio 部署与服务器配置'),
  studio_test_deploy: read('只读测试 Studio 部署服务器连通性'),
  studio_get_repo_status: read('只读读取 Studio 代码仓库状态'),
  studio_create_project: write('基于模板创建 Studio 项目会写入目标目录'),
  studio_import_project: write('导入本地目录到 Studio 会生成 .daxe 配置并注册项目'),
  studio_delete_project: write('从 Studio 列表移除项目注册'),
  studio_save_project_as_template: write('将项目保存为模板会写入模板市场'),
  studio_start_preview: write('启动 Studio 预览会执行开发服务器命令'),
  studio_stop_preview: write('停止 Studio 预览会终止运行中的开发服务器'),
  studio_resolve_annotation: write('核销 Studio 批注会修改批注状态'),
  studio_build_project: write('构建 Studio 项目会执行生产构建命令'),
  studio_configure_deploy: write('修改 Studio 项目的部署服务器配置'),
  studio_run_deploy: write('执行 Studio 项目构建并部署到目标服务器'),
  studio_stop_deploy: write('停止 Studio 项目的本地部署静态服务'),
  studio_configure_repo: write('修改 Studio 项目的 Git 远程仓库与分支配置'),
  studio_push_repo: write('提交 Studio 项目改动并推送到远端代码仓库'),
  studio_get_database_config: read('只读读取 Studio 数据库配置摘要与锁定状态'),
  studio_test_database: read('只读测试 Studio 数据库连通性'),
  studio_list_database_tables: read('只读列出 Studio 数据库表结构与行数'),
  studio_prepare_database_confirm: read('申请 Studio 数据库操作单次二次验证码'),
  studio_configure_database: write('修改 Studio 项目数据库环境与连接配置'),
  studio_init_test_database: write('初始化或重置 Studio 临时测试数据库'),
  studio_query_database_rows: write('查询 Studio 数据库表记录（需二次验证）'),
  studio_insert_database_row: {
    risk: 'write',
    reason: '向 Studio 数据库新增记录需要二次确认',
    secondConfirm: true,
  },
  studio_update_database_row: {
    risk: 'write',
    reason: '修改 Studio 数据库记录需要二次确认',
    secondConfirm: true,
  },
  studio_delete_database_row: {
    risk: 'danger',
    reason: '删除 Studio 数据库记录属于高危操作，需要二次确认',
    secondConfirm: true,
  },
  studio_execute_database_sql: {
    risk: 'danger',
    reason: '直接执行 Studio 数据库 SQL 属于高危操作，需要二次确认',
    secondConfirm: true,
  },
  studio_list_database_backups: read('只读列出 Studio 数据库备份记录'),
  studio_backup_database: write('创建 Studio 数据库一键快照备份'),
  studio_delete_database_backup: {
    risk: 'danger',
    reason: '删除已保存的 Studio 数据库备份文件',
    secondConfirm: true,
  },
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
