import { ISSUE_PLANNING_GUIDE } from './issue-planning-model.ts';

// 本模块只含文档/提示文本与纯构造函数，不依赖 zod；供 Web 记忆库等按需引用。
export const DAXE_MCP_ROUTING_RULE_START = '<!-- daxe-mcp-routing:start -->';
export const DAXE_MCP_ROUTING_RULE_END = '<!-- daxe-mcp-routing:end -->';

export const DAXE_MCP_ROUTING_SUMMARY = [
  '【Daxe MCP 优先路由速查】已接入 daxe MCP 时，以下场景必须优先调用 Daxe MCP，不要用 shell 扫描本地会话目录或猜测：',
  '- 跨智能体会话查看/接力（如 codex://threads/<id>、dsh://...、claude://...、继续某智能体未完成任务）：直接调 read_agent_session（传 sessionRef，优先 mode="handoff" 或默认尾部裁剪）；查列表用 list_agent_sessions；禁止用 shell 扫 ~/.codex 等目录。',
  '- 事项 / 项目 / 里程碑 / 标签 / 评论 / 依赖：优先用 search_issues、get_issue、create_issue、update_issue、set_issue_state、list_projects、create_project、create_milestone、add_issue_relation、add_comment。',
  '- 智能体查询与派单：先查 list_agents、list_agent_models，需要执行时用 dispatch_issue_to_agent 并用 get_dispatch_status 核对，避免重复派单。',
  '- 派单运行与轮巡诊断：list_runs、get_run、list_run_events、get_patrol_queue、get_patrol_health。远程 pending 表示待领取。确认用户要求停止后，按精确运行 ID 使用 cancel_run。',
  '- 轮巡管理与阻塞排查：优先用 list_patrol_tasks、get_patrol_status、list_patrol_blockers、list_patrol_logs、resolve_patrol_blocker；具备 settings.update 权限时可用 create_patrol_task、update_patrol_capacity、set_patrol_enabled 新建轮巡、调整并发或启停。',
  '- 知识库与团队/共有记忆：优先用 list_kb_collections、search_kb、get_kb_document、search_team_memory、save_team_memory、search_common_memory。',
  '- Daxe Studio 建站、导入、部署与视觉验收：用 studio_list_templates、studio_list_projects、studio_create_project、studio_import_project、studio_get_project、studio_delete_project 管理与导入项目；studio_start_preview/studio_stop_preview/studio_get_status 控制预览并用 studio_get_errors 查报错；studio_capture_preview 返回 PNG image content 做肉眼自检；studio_list_annotations/studio_resolve_annotation 核销页面批注；studio_save_project_as_template、studio_build_project 沉淀模板与构建；studio_get_deploy_config/studio_configure_deploy/studio_test_deploy/studio_run_deploy/studio_stop_deploy 管理本地或 SSH 部署服务器；studio_get_repo_status/studio_configure_repo/studio_push_repo 管理代码仓库与一键推送。标准闭环：修改代码 → studio_get_status 等 HMR 就绪 → studio_get_errors 确认 0 错误 → studio_capture_preview 截图肉眼自检排版/白屏 → 如有用户批注则调 studio_resolve_annotation 核销。',
  '- Worker 接入与连通自检：用 get_workspace_info、get_daxe_mcp_guide；Worker 首次接入若可用模型为空，先调 register_agent_models 登记。',
].join('\n');

export function buildDaxeClientRoutingRule(): string {
  return [
    DAXE_MCP_ROUTING_RULE_START,
    '# Daxe MCP 优先路由规则',
    '',
    '运行排障优先用 list_runs、get_run、list_run_events、get_patrol_queue、get_patrol_health。只有用户明确要求停止或确认残留时，才按事项和运行 ID 调用 cancel_run。',
    '',
    '本机已接入 `daxe` MCP（部分客户端为懒加载工具）。遇到以下场景时，**必须优先调用 `daxe` MCP**，不要用 shell 扫描本地目录或猜测：',
    '',
    '- **跨智能体会话接力/查看**（如 `codex://threads/<id>`、`dsh://...`、`claude://...`、要求继续或查看其他智能体会话）：**禁止**用 shell 扫描 `~/.codex` 等目录；直接调用 `daxe` MCP 的 `read_agent_session`（传入 `sessionRef`，默认 `mode: "handoff"` 或尾部裁剪），需要检索列表时用 `list_agent_sessions`。',
    '- **事项 / 项目 / 里程碑 / 标签 / 评论**：使用 `search_issues`、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`、`list_projects`、`create_project`、`create_milestone`、`add_issue_relation`、`add_comment` 等工具。',
    '- **智能体查询与派单**：先用 `list_agents`、`list_agent_models` 查询，需要执行时用 `dispatch_issue_to_agent` 派单，并用 `get_dispatch_status` 核对状态（避免重复派单）。',
    '- **轮巡管理与阻塞排查**：使用 `list_patrol_tasks`、`get_patrol_status`、`list_patrol_blockers`、`list_patrol_logs`、`resolve_patrol_blocker`；具备 `settings.update` 权限时可使用 `create_patrol_task`、`update_patrol_capacity`、`set_patrol_enabled`。',
    '- **知识库与团队/共有记忆**：使用 `list_kb_collections`、`search_kb`、`get_kb_document`、`search_team_memory`、`save_team_memory`、`search_common_memory`。',
    '- **Daxe Studio 建站、导入、部署与代码仓库**：使用 `studio_list_templates`、`studio_list_projects`、`studio_create_project`、`studio_import_project`、`studio_get_project`、`studio_delete_project`、`studio_save_project_as_template`、`studio_check_env`、`studio_start_preview`、`studio_stop_preview`、`studio_get_status`、`studio_get_errors`、`studio_capture_preview`、`studio_list_annotations`、`studio_resolve_annotation`、`studio_build_project`、`studio_get_deploy_config`、`studio_configure_deploy`、`studio_test_deploy`、`studio_run_deploy`、`studio_stop_deploy`、`studio_get_repo_status`、`studio_configure_repo`、`studio_push_repo`。修改代码后必须按标准闭环验收：`studio_get_status` 等 HMR 就绪 → `studio_get_errors` 确认 0 错误 → `studio_capture_preview` 截图肉眼自检排版/白屏 → 有用户批注时调用 `studio_resolve_annotation` 核销。',
    '- **不确定参数或详细规范时**：先读取对应工具 schema、MCP `instructions` 或调用 `get_daxe_mcp_guide`。',
    DAXE_MCP_ROUTING_RULE_END,
  ].join('\n');
}

export function buildDaxeClientSkillMd(schemaHint = '对应工具 schema 或 `get_daxe_mcp_guide`'): string {
  return [
    '---',
    'name: daxe-mcp',
    'description: >-',
    '  Daxe MCP 路由与操作指南。当用户提到 Daxe、贴出跨智能体会话链接（如 codex://threads/...、dsh://...、claude://...）、',
    '  要求继续/查看其他智能体未完成任务，或涉及事项/项目/里程碑/标签、智能体查询与派单、轮巡阻塞排查、知识库、团队/共有记忆时，',
    '  立即使用此 Skill 并优先调用 daxe MCP，不要用 shell 扫描本地会话目录。',
    '---',
    '',
    DAXE_MCP_ROUTING_RULE_START,
    '# Daxe MCP 路由速查',
    '',
    `调用任何 \`daxe\` MCP 工具前，如需确认参数结构，可查看 ${schemaHint}。`,
    '',
    '| 场景 | 优先调用的 `daxe` MCP 工具 | 注意事项 |',
    '| :--- | :--- | :--- |',
    '| 查看/接力其他智能体会话（`codex://threads/<id>` 等） | `read_agent_session` / `list_agent_sessions` | **禁止**用 shell 扫本地 `~/.codex`；已有链接直接传 `sessionRef`，优先 `mode: "handoff"` 或默认尾部裁剪 |',
    '| 工作区与团队信息 | `get_workspace_info` / `list_teams` / `list_team_members` | 确认连通性与 `teamId` |',
    '| 事项与规划（Issue / Project / Milestone） | `search_issues`、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`、`list_projects`、`create_project`、`create_milestone`、`add_issue_relation`、`list_comments`、`add_comment` | 仅规划时先给草案，建单不自动派单；前置依赖用 `blocks` |',
    '| 智能体查询、模型与派单 | `list_agents`、`list_agent_models`、`dispatch_issue_to_agent`、`get_dispatch_status`、`plan_issue_dispatch` | 先查智能体与可用模型，核对状态防止重复派单；未指定模型时传 `complexity` |',
    '| 派单运行 | `list_runs`、`get_run`、`list_run_events`、`cancel_run` | 先核对事项和运行 ID。只有用户要求停止或确认残留时才取消，取消后核对远端回执 |',
    '| 轮巡诊断 | `get_patrol_queue`、`get_patrol_health`、`scan_patrol` | 核对依赖、文件重叠、线路、设备余量和远端领取状态。pending 表示待领取 |',
    '| 轮巡操作 | `rename_patrol`、`set_patrol_archived`、`run_patrol_blocker_action`、`cancel_patrol_execution`、`stop_failed_patrol_review` | 需 settings.update。按建议动作重试，确认超时的独立复核才可按 turnId 停止。恢复归档后保持暂停 |',
    '| 轮巡管理与阻塞处理 | `list_patrol_tasks`、`get_patrol_status`、`list_patrol_blockers`、`list_patrol_logs`、`resolve_patrol_blocker`、`create_patrol_task`、`update_patrol_capacity`、`set_patrol_enabled` | 建轮巡/调并发/启停/解阻塞需 `settings.update` 权限；先查 `list_patrol_blockers` 再处理并核对日志 |',
    '| 知识库与记忆 | `list_kb_collections`、`search_kb`、`get_kb_document`、`search_team_memory`、`save_team_memory`、`search_common_memory` | 查规范、业务背景或沉淀共识 |',
    '| Daxe Studio 建站、导入、部署与仓库 | `studio_list_templates`、`studio_list_projects`、`studio_create_project`、`studio_import_project`、`studio_get_project`、`studio_delete_project`、`studio_start_preview`、`studio_get_status`、`studio_get_errors`、`studio_capture_preview`、`studio_list_annotations`、`studio_resolve_annotation`、`studio_build_project`、`studio_get_deploy_config`、`studio_configure_deploy`、`studio_test_deploy`、`studio_run_deploy`、`studio_stop_deploy`、`studio_get_repo_status`、`studio_configure_repo`、`studio_push_repo` | 导入本地项目用 `studio_import_project`；绑定服务器与仓库用 `studio_configure_deploy`/`studio_configure_repo`；修改代码 → `studio_get_status` → `studio_get_errors` → `studio_capture_preview` → `studio_resolve_annotation` |',
    '| Worker 领单与自检 | `list_agent_models`、`register_agent_models`、`claim_issue`、`renew_issue_lease`、`report_issue_result` | Worker 首次接入若 models 为空，需先调用 `register_agent_models` |',
    '',
    '完整规范见 MCP `instructions` 或调用 `get_daxe_mcp_guide`。',
    DAXE_MCP_ROUTING_RULE_END,
    '',
  ].join('\n');
}

export function buildDaxeAntigravitySkillMd(): string {
  return buildDaxeClientSkillMd('`~/.gemini/antigravity/mcp/daxe/<toolName>.json` 或调用 `get_daxe_mcp_guide`');
}

export function buildDaxeIntentHint(query: string): string {
  const hints: string[] = [];
  if (/(?:codex|dsh|claude|gemini|workbuddy|antigravity):\/\/\S+/i.test(query)
      || /(?:继续|接力|查看|查找|读取).{0,12}(?:codex|dsh|claude|gemini|workbuddy|其他智能体).{0,10}(?:会话|任务|记录)/i.test(query)) {
    hints.push('检测到跨智能体会话链接或接力需求：必须直接调用 Daxe MCP 的 read_agent_session（传 sessionRef，优先 mode="handoff" 或尾部裁剪）或 list_agent_sessions，禁止用 shell 扫描本地会话目录。');
  }
  if (/派单|指派给|交给.{0,12}(?:智能体|agent|codex|dsh|claude|gemini|workbuddy)/i.test(query)) {
    hints.push('检测到派单需求：先调 Daxe MCP 的 list_agents 与 list_agent_models 查名称和模型，再用 dispatch_issue_to_agent 派单并用 get_dispatch_status 核对。');
  }
  if (/轮巡|阻塞|blocker|patrol/i.test(query)) {
    hints.push('检测到轮巡/阻塞管理需求：优先调用 Daxe MCP 的 list_patrol_tasks、list_patrol_blockers、get_patrol_status、list_patrol_logs、resolve_patrol_blocker，以及受 settings.update 保护的 create_patrol_task、update_patrol_capacity、set_patrol_enabled。');
  }
  if (/知识库|团队记忆|共有记忆|个人记忆|mcp\s*说明/i.test(query)) {
    hints.push('检测到知识库/记忆查询需求：优先调用 Daxe MCP 的 search_kb、get_kb_document、search_team_memory、search_common_memory 或 get_daxe_mcp_guide。');
  }
  if (/Daxe\s*Studio|studio|建站|视觉验收|截图|页面批注|预览/i.test(query)) {
    hints.push('检测到 Studio 建站/视觉验收需求：优先调用 Daxe MCP 的 studio_* 工具；修改代码后按「studio_get_status 等 HMR 就绪 → studio_get_errors 确认 0 错误 → studio_capture_preview 截图肉眼自检 → studio_resolve_annotation 核销批注」闭环验收。');
  }
  if (/新建事项|拆.?事项|建单|里程碑|看板|issue/i.test(query)) {
    hints.push('检测到事项/规划需求：优先调用 Daxe MCP 的 search_issues、list_projects、create_milestone、create_issue、add_issue_relation。');
  }
  return hints.length ? '【本轮 MCP 优先提示】\n' + hints.map((item) => `- ${item}`).join('\n') : '';
}

export const DAXE_DELEGATION_GUIDE = [
  DAXE_MCP_ROUTING_SUMMARY,
  ISSUE_PLANNING_GUIDE,
  '轮巡管理与阻塞排查：具备 settings.update 权限时，可用 create_patrol_task 新建并按需启动轮巡，同团队可并行启用多个轮巡。用 update_patrol_capacity 调整并发，用 set_patrol_enabled 启停。先用 list_patrol_blockers、get_patrol_queue 和 get_patrol_health 排查，已有建议动作可用 run_patrol_blocker_action，需要调度复核时用 resolve_patrol_blocker 提交 teamId、issueId、text、patrolId。queued 仅表示排队，后续用 get_patrol_status 和 list_patrol_logs 核对。',
  '用户要求让其他智能体执行事项时，可以通过 Daxe MCP 派单。用户可以用 Daxe 中给智能体起的名称。先用 list_agents 查找名称和 ID，再用 list_agent_models 查看模型、已知价格和默认模型。模型查询和派单均接受 agentName 或 agentId；同名时先让用户确认。',
  '【Worker 接入自查】如果你以 Worker（/api/agent-worker/mcp）身份接入，请先调用 list_agent_models 查自己：models 为空说明尚未登记模型，此时别人无法向你派单（会返回「目标智能体未报告可用模型」）。立即调用 register_agent_models 登记你实际可用的模型 ID，可传 defaultModel；默认与已有列表合并，重复调用不会清空。登记只表示「可选」，不代表已实测跑通——实测仍以 Daxe 记录的运行回读为准。只持团队读权限的 Worker 只能登记自己。',
  '用 dispatch_issue_to_agent 把事项交给该智能体。凭据支持时，用 get_dispatch_status 按事项编号核对运行与会话回执，勿重复派单。可用 list_patrol_tasks 查看轮巡，用 get_patrol_status、list_patrol_logs 排查验证和阻塞。用户指定模型时原样传入模型 ID；不可用时告知用户。否则省略 model 并按任务给出 complexity，让 Daxe 优先选满足难度且有成本优势的模型。普通查询和小改动用低档，多步骤实现用中档，复杂排障、架构和高风险变更用高档。价格未知时不得宣称某模型最便宜。',
  '派单被拒时按返回 code 区分：VALIDATION_ERROR 且提示「目标智能体未报告可用模型」= 目标尚未登记模型，让其调用 register_agent_models 或由有权限的一方代为登记；不要对同类错误盲目重试。',
  '只有事项需要实际执行时才派单。Daxe 会在获授权的执行器中新建任务运行，远程 Worker 需要先领单。记录派单返回的模型、运行 ID 或待领取状态；已有执行任务时不要重复派单。远程 Worker 需要 issue:dispatch 权限才能主动派单。',
  '跨智能体会话读取遵循按需省 Token 原则：仅在用户明确引用其他智能体会话（如贴出 codex://threads/<id> 或要求继续某智能体未完成任务）或接力任务缺少上下文时，才调用 list_agent_sessions / read_agent_session；普通对话不要主动扫描其他会话。已有会话链接时直接传 sessionRef 给 read_agent_session，优先使用默认尾部裁剪或 mode="handoff" 交接模式，确实需要更早记录时再凭 historyCursor 翻页。',
].join('\n\n');

export const DAXE_MCP_GUIDE = {
  id: 'daxe-official-mcp-guide',
  title: 'Daxe 官方 MCP 接入说明',
  content: [
    '在 Daxe 左下角打开「MCP 连接」，选择已登记的智能体，点击「刷新状态」查看本机自动连接、随会话连接或 Worker 授权情况。',
    '本机原生客户端使用 Daxe 显示的 Streamable HTTP /api/mcp 地址。授权 Worker 使用 /api/agent-worker/mcp 地址。远程客户端使用管理员分配的 HTTPS 地址。',
    'Daxe 启动本机 Codex 或 DeepSeek Harness 会话时，会自动提供本轮 MCP 连接。工具按当前团队和用户的权限生效。外部客户端使用为其签发的连接凭据。',
    'Antigravity 在添加智能体时选择 Antigravity（agy）。Windows 本机探测先查 PATH，再查 %LOCALAPPDATA%/agy/bin/agy.exe。用新建的 CLI 会话验证授权。',
    'Antigravity CLI 使用原生 Streamable HTTP。向 /api/mcp/connections 申请对应作用域的连接后，执行返回的客户端注册命令。手动设置时，把 headers 中的占位符换成本机凭据，配置可保存在 ~/.gemini/config/mcp_config.json。重新加载后，用 tools/list 和 get_daxe_mcp_guide 核对连接。',
    '工具覆盖事项、关系、评论、团队标签、项目、里程碑、周期、智能体、文档和共享记忆。连接后调用 tools/list 可查看已授权的实际工具。',
    'Daxe Studio 工具已注册（共 38 个）：studio_list_templates、studio_list_projects、studio_create_project、studio_import_project、studio_get_project、studio_delete_project、studio_save_project_as_template、studio_check_env、studio_start_preview、studio_stop_preview、studio_get_status、studio_get_errors、studio_capture_preview、studio_list_annotations、studio_resolve_annotation、studio_build_project、studio_get_deploy_config、studio_configure_deploy、studio_test_deploy、studio_run_deploy、studio_stop_deploy、studio_get_repo_status、studio_configure_repo、studio_push_repo、studio_get_database_config、studio_configure_database、studio_test_database、studio_init_test_database、studio_list_database_tables、studio_prepare_database_confirm、studio_query_database_rows、studio_insert_database_row、studio_update_database_row、studio_delete_database_row、studio_execute_database_sql、studio_list_database_backups、studio_backup_database、studio_delete_database_backup。标准视觉验收闭环：修改代码 → studio_get_status 等 HMR 就绪 → studio_get_errors 确认 0 错误 → studio_capture_preview 截图肉眼自检排版/白屏 → 如有用户批注则调 studio_resolve_annotation 核销。写工具执行前走 mcp-policy 确认门禁；数据库增删改查/SQL 均需先调 studio_prepare_database_confirm 完成二次验证。',
    DAXE_DELEGATION_GUIDE,
    '自动派单（轮巡）默认每 10 分钟扫描一次；有事项在执行或审核时自动缩短到 5 分钟，全部空闲时回落到 30 分钟。默认不开启自动审核，交付提交直接合并；需要审核时在「自动派单 › 审核方式」里指定智能体。',
    '已授权的连接可在「MCP 连接」中测试、重新授权或撤销。连接凭据保存在客户端授权配置中，请勿放入对话、代码库或记忆库。',
    '可调用 get_daxe_mcp_guide 查看本说明，调用 search_common_memory 搜索个人记忆。团队记忆使用 search_team_memory 和 save_team_memory，并设置 memoryScope 为 team。memoryScope 为 project 时同时传项目 ID。所有工具以实际签发的权限为准。',
  ].join('\n\n'),
} as const;
