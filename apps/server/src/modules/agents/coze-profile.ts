/**
 * TAN-11033：扣子（Coze）平台档案。
 *
 * 只汇总**本库与配置里的真实状态**：
 * - botId / apiBase / 执行方式来自 agents.adapter_config（服务端校验后落库）；
 * - 凭据只看密钥保险库是否真的有 provider=coze 的令牌（不读明文）；
 * - Worker MCP 看 agent_worker_keys；Honcho 看环境变量；调度看 schedule_configs；
 * - 平台没有的能力原样进 `unsupported`，不拿文案冒充。
 */
import {
  COZE_PLATFORM_FACTS,
  COZE_REST_BRIDGE,
  COZE_UNSUPPORTED,
  buildCozeMcpJson,
  cozeNeedsTeam,
  parseCozeAdapterConfig,
  type CozeAdapterConfig,
  type CozeConfigIssue,
  type CozePlatformFactWithEvidence,
} from '@daex/core';
import type { AgentView } from './schemas.ts';

export type CozeCapabilityKey = 'remoteTools' | 'asyncExecution' | 'mcp' | 'honcho' | 'scheduler';

/** ready=已有实连/实测证据；configured=配置齐但未验证；blocked=缺前置；unsupported=平台/开关不支持。 */
export type CozeCapabilityState = 'ready' | 'configured' | 'blocked' | 'unsupported';

export interface CozeCapabilityItem {
  key: CozeCapabilityKey;
  label: string;
  state: CozeCapabilityState;
  detail: string;
  /** 下一步要做什么（阻塞时必填）。 */
  next: string | null;
  /** 依据来源：配置字段 / 数据表 / 官方文档。 */
  evidence: string[];
}

export interface CozeMcpOption {
  mode: 'mcp-plugin' | 'rest-bridge';
  label: string;
  endpoint: string;
  /** 扣子控制台导入用的 MCP JSON（仅 mcp-plugin，且不含明文凭据）。 */
  mcpJson: Record<string, unknown> | null;
  /** REST 兼容桥路径（工作流 HTTP 节点直接调用）。 */
  restPaths: Record<string, string> | null;
  available: boolean;
  reason: string | null;
  installSteps: string[];
}

export interface CozeScheduleSnapshot {
  id: string;
  scope: 'team' | 'project';
  refId: string;
  frequencySeconds: number;
  paused: boolean;
  nextRunAt: string | null;
}

export interface CozeAgentProfile {
  agentId: string;
  platformId: string | null;
  /** 该 Agent 是否真的能按扣子配置执行（adapterType=coze 且配置完整）。 */
  supported: boolean;
  reason: string | null;
  config: CozeAdapterConfig;
  configIssues: CozeConfigIssue[];
  credentials: { provider: 'coze'; configured: boolean; labels: string[] };
  capabilities: CozeCapabilityItem[];
  mcp: { options: CozeMcpOption[]; note: string };
  team: {
    teamId: string | null;
    honchoConfigured: boolean;
    canBeScheduler: boolean;
    schedulerReason: string;
    schedule: CozeScheduleSnapshot | null;
  };
  /** 阻塞项汇总（直接可执行的动作），空数组表示没有阻塞。 */
  blocked: string[];
  unsupported: readonly string[];
  facts: readonly CozePlatformFactWithEvidence[];
  observedAt: string;
}

export interface CozeProfileContext {
  agent: AgentView;
  /** 对外可达的 Daxe 根地址（本机回环或远程 HTTPS）。 */
  origin: string;
  /** 密钥保险库中 provider=coze 的令牌是否存在（不传明文）。 */
  cozeToken: { configured: boolean; labels: string[] };
  honchoConfigured: boolean;
  workerKeyPresent: boolean;
  schedule: CozeScheduleSnapshot | null;
}

export function buildCozeProfile(context: CozeProfileContext): CozeAgentProfile {
  const { agent } = context;
  const origin = context.origin.replace(/\/+$/, '');
  const { config, issues } = parseCozeAdapterConfig(agent.adapterConfig);
  const teamId = agent.teamId;
  const tokenReady = context.cozeToken.configured;
  const needsTeam = cozeNeedsTeam(config.enable);
  const supported = agent.adapterType === 'coze' && issues.length === 0;

  const blocked: string[] = [];
  const capabilities: CozeCapabilityItem[] = [];

  // 1) 远程工具：扣子 Bot 侧的插件/端插件，能否被 daxe 观测与回收。
  if (issues.length > 0) {
    capabilities.push({
      key: 'remoteTools',
      label: '远程工具',
      state: 'blocked',
      detail: `配置不完整：${issues.map((issue) => issue.message).join('；')}`,
      next: '在「编辑智能体 → 扣子」补齐 botId 与执行方式',
      evidence: ['agents.adapter_config', 'parseCozeAdapterConfig'],
    });
  } else if (!tokenReady) {
    blocked.push('密钥保险库缺少 provider=coze 的访问令牌，无法读取 Bot 插件列表或发起对话');
    capabilities.push({
      key: 'remoteTools',
      label: '远程工具',
      state: 'blocked',
      detail:
        '未配置扣子令牌：Bot 侧插件/端插件的绑定关系读不到（GET /v1/bot/get_online_info 需要 getMetadata 权限）。',
      next: '在「智能体 → 密钥」为 provider=coze 创建访问令牌（label 建议 default 或 agent:<id>），再执行 POST /api/agents/:id/coze-verify',
      evidence: ['keys(provider=coze)', 'docs.coze.cn/developer_guides/get_metadata'],
    });
  } else {
    capabilities.push({
      key: 'remoteTools',
      label: '远程工具',
      state: 'configured',
      detail:
        '已具备读取 Bot 插件/工作流与接收 function_call / tool_output 的条件；端插件停在 requires_action 时由调用方回传 tool_outputs，daxe 不代执行。',
      next: '执行 POST /api/agents/:id/coze-verify 获取 Bot 版本、插件工具数与工作流清单（真实证据）',
      evidence: ['adapter.verify()', 'docs.coze.cn/developer_guides/chat_submit_tool_outputs'],
    });
  }

  // 2) 异步执行：非流式 + 轮询（或流式 SSE）。
  capabilities.push(
    config.mode === 'async'
      ? {
          key: 'asyncExecution',
          label: '异步执行',
          state: tokenReady ? 'configured' : 'blocked',
          detail: tokenReady
            ? '执行方式=async：POST /v3/chat(stream=false, auto_save_history=true) → 轮询 /v3/chat/retrieve → /v3/chat/message/list。'
            : '执行方式=async 已选，但缺少扣子令牌，无法发起对话。',
          next: tokenReady
            ? 'POST /api/agents/:id/coze-verify?smoke=1 会发一次真实对话并记录状态流转（会计入扣子 token 用量）'
            : '先在密钥保险库配置 coze 令牌',
          evidence: ['agents.adapter_config.mode=async', 'docs.coze.cn/developer_guides/chat_v3'],
        }
      : {
          key: 'asyncExecution',
          label: '异步执行',
          state: tokenReady ? 'configured' : 'blocked',
          detail: '执行方式=stream：走 SSE 实时输出；长任务断线后需要重发对话，非流式异步未启用。',
          next: '若部署环境会掐断长连接，把执行方式改为 async（非流式 + 轮询）',
          evidence: ['agents.adapter_config.mode=stream'],
        },
  );

  // 3) Daxe MCP 工具调用：扣子内置 MCP 客户端，但只能在控制台导入。
  const mcpEndpoint = `${origin}/api/agent-worker/mcp`;
  const mcpAvailable = Boolean(teamId) && context.workerKeyPresent;
  const mcpReason = !config.enable.mcp
    ? '创建时已关闭「Daxe MCP 工具调用」开关'
    : !teamId
      ? '未绑定团队：Worker 通道按团队隔离'
      : context.workerKeyPresent
        ? null
        : '尚未为该 Agent 签发 Worker 密钥（POST /api/agents/:id/worker-key）';
  capabilities.push({
    key: 'mcp',
    label: 'Daxe MCP 工具调用',
    state: !config.enable.mcp ? 'unsupported' : mcpAvailable ? 'configured' : 'blocked',
    detail: !config.enable.mcp
      ? '开关关闭：不向扣子暴露 daxe 工具。'
      : mcpAvailable
        ? 'Worker 凭据与团队已就绪；扣子侧需在控制台「资源库 → 插件 → 类型=MCP」导入 MCP JSON 后才能调用（OpenAPI 无注册接口）。'
        : `缺少前置：${mcpReason}`,
    next: !config.enable.mcp
      ? null
      : mcpAvailable
        ? '在扣子控制台导入下方 MCP JSON，导入后把插件挂到 Bot 上，再用 coze-verify 复核插件列表'
        : mcpReason,
    evidence: [
      'agent_worker_keys',
      'agents.team_id',
      'docs.coze.cn/open/docs/guides/create_a_plugin_based_on_mcp',
    ],
  });

  // 4) 同团队 Honcho 读写：只经 daxe MCP 工具的 memory 两个方法。
  capabilities.push({
    key: 'honcho',
    label: '同团队 Honcho 读写',
    state: !config.enable.honcho
      ? 'unsupported'
      : !teamId
        ? 'blocked'
        : context.honchoConfigured
          ? 'configured'
          : 'blocked',
    detail: !config.enable.honcho
      ? '开关关闭：不允许该 Agent 读写团队记忆。'
      : !teamId
        ? '未绑定团队：Honcho 按 Daxe 团队映射 workspace。'
        : context.honchoConfigured
          ? '服务端 Honcho 凭据已配置；扣子需通过 MCP 工具 search_team_memory / save_team_memory 读写同一 workspace。'
          : '服务端未配置 Honcho（DAEX_HONCHO_API_KEY / DAEX_HONCHO_BASE_URL）。',
    next: !config.enable.honcho
      ? null
      : !teamId
        ? '把该 Agent 共享到目标团队'
        : context.honchoConfigured
          ? '在扣子侧调用 memory 工具后用 /api/agent-worker/memory/search 对照验证同一 workspace'
          : '配置 DAEX_HONCHO_API_KEY 后重启服务',
    evidence: ['agents.team_id', 'DAEX_HONCHO_API_KEY', 'docs/agent-memory-dispatch.md'],
  });

  // 5) 调度 Agent：周期同步/派单依赖团队内的 schedule_configs。
  capabilities.push({
    key: 'scheduler',
    label: '调度 Agent（周期同步 / 派单）',
    state: !config.enable.scheduler
      ? 'unsupported'
      : !teamId
        ? 'blocked'
        : context.schedule
          ? 'configured'
          : 'blocked',
    detail: !config.enable.scheduler
      ? '开关关闭：不接收周期同步派单。'
      : !teamId
        ? '未绑定团队：调度配置按团队/项目隔离。'
        : context.schedule
          ? `已配置周期同步：每 ${context.schedule.frequencySeconds} 秒（${context.schedule.paused ? '已暂停' : '运行中'}），路径 团队/项目 → 调度 Agent；扣子侧靠 Worker claim + report 回写结果。`
          : '尚未为该团队创建调度配置；扣子是 bridge 型 Agent，派单经 Worker claim，执行结果由 report 回写评论。',
    next: !config.enable.scheduler
      ? null
      : !teamId
        ? '把该 Agent 共享到目标团队'
        : context.schedule
          ? '在团队/项目设置里核对目标与频率；需要变更就更新同一份调度配置'
          : '在团队设置 → 调度 Agent 选择该 Agent 并设置频率（30–86400 秒）',
    evidence: ['agents.team_id', 'schedule_configs', 'apps/server/src/modules/schedule/service.ts'],
  });

  // 阻塞项 = 每项能力的 next（可直接执行的动作），去重后汇总，避免只给一句「不可用」。
  for (const item of capabilities) {
    if (item.state === 'blocked' && item.next && !blocked.includes(item.next))
      blocked.push(item.next);
  }
  if (needsTeam && !teamId) {
    blocked.push('该配置声明了需要团队的能力（MCP / Honcho / 调度），但 Agent 未绑定团队');
  }

  const mcpOption: CozeMcpOption = {
    mode: 'mcp-plugin',
    label: '扣子控制台 MCP 插件（推荐）',
    endpoint: mcpEndpoint,
    mcpJson: buildCozeMcpJson({ url: mcpEndpoint }),
    restPaths: null,
    available: mcpAvailable,
    reason: mcpReason,
    installSteps: [
      '扣子控制台 → 资源库 → +资源 → 插件 → 类型选择 MCP',
      `URL 填 ${mcpEndpoint}，鉴权选 Bearer，令牌用该 Agent 的 Worker 密钥（daxe_agent_…）`,
      '发布插件后挂到 Bot / 工作流，再用 coze-verify 复核 plugin_info_list',
    ],
  };
  const restOption: CozeMcpOption = {
    mode: 'rest-bridge',
    label: '工作流 HTTP 节点直连 REST（兼容桥）',
    endpoint: `${origin}${COZE_REST_BRIDGE.claim}`,
    mcpJson: null,
    restPaths: { ...COZE_REST_BRIDGE },
    available: mcpAvailable,
    reason: mcpReason,
    installSteps: [
      '在扣子工作流里加 HTTP 请求节点，Header 带 Authorization: Bearer <Worker 密钥>',
      '先 POST /api/agent-worker/claim 领取事项，再按 leaseUntil 心跳，最后 POST /report 回写结果',
      '记忆读写用 /memory/search 与 /memory/remember',
    ],
  };

  return {
    agentId: agent.id,
    platformId: agent.platformId,
    supported,
    reason: supported ? null : issues.length ? '扣子配置不完整' : '该 Agent 不是扣子平台实例',
    config,
    configIssues: issues,
    credentials: { provider: 'coze', configured: tokenReady, labels: context.cozeToken.labels },
    capabilities,
    mcp: {
      options: [mcpOption, restOption],
      note: 'OpenAPI 没有创建/绑定 MCP 插件的接口，必须人工在控制台导入；daxe 只提供端点、凭据与校验。',
    },
    team: {
      teamId,
      honchoConfigured: context.honchoConfigured,
      canBeScheduler: Boolean(teamId),
      schedulerReason: teamId
        ? '已绑定团队，可在该团队/项目下配置周期同步与派单'
        : '调度 Agent 必须绑定团队：先在「共享到团队」选择团队',
      schedule: context.schedule,
    },
    blocked,
    unsupported: COZE_UNSUPPORTED,
    facts: COZE_PLATFORM_FACTS,
    observedAt: new Date().toISOString(),
  };
}
