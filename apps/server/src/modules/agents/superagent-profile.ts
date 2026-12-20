/**
 * TAN-11038：DeepSeek SuperAgent 平台档案。
 *
 * 只呈现真实存在的接口与本机实测证据：
 * - 执行走 orchestrator 管理 API（异步 intake + ticket 回传），没有结构化输出与 resume；
 * - MCP 走 DSH 自带 @deepseek-ai/dsh-mcp-client 的 cordis patch，不伪造平台设置界面；
 * - 团队 Daxe Memory、调度、事项 CRUD 与派单是 Daxe 既有能力，只有满足前置条件才标为 configured。
 */
import {
  SUPERAGENT_PLATFORM_FACTS,
  SUPERAGENT_UNSUPPORTED,
  findAgentPlatform,
  isLoopbackUrl,
  parseSuperAgentArgs,
  resolvePlatformId,
  type SuperAgentPlatformFact,
} from '@daex/core';
import type { SuperAgentProbe } from '@daex/adapters';
import { buildSuperAgentClientConfig, type McpClientConfig } from '../mcp-connect/config.ts';
import type { AgentView } from './schemas.ts';

export interface SuperAgentMcpOption {
  mode: 'native-patch' | 'rest-bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  available: boolean;
  reason: string | null;
  /** 与 mcp-connect 共用同一份客户端配置结构，不另起一套。 */
  client: McpClientConfig;
}

export type CapabilityState = 'ready' | 'configured' | 'unavailable' | 'unverified';

export interface SuperAgentCapability {
  key:
    | 'periodic-sync'
    | 'goal-analysis'
    | 'issue-crud'
    | 'cross-platform-dispatch'
    | 'result-writeback';
  state: CapabilityState;
  detail: string;
  /** 能力归属：daxe 表示由 Daxe 调度器执行，不是 SuperAgent 原生能力。 */
  source: 'daxe' | 'superagent';
}

export interface SuperAgentAgentProfile {
  agentId: string;
  platformId: string | null;
  supported: boolean;
  reason: string | null;
  endpoint: string;
  chatId: string;
  actorId: string;
  profile: string;
  setup: { status: SuperAgentProbe['status'] | 'unknown'; detail: string };
  execution: {
    intake: boolean;
    resultPoll: boolean;
    streaming: boolean;
    structuredOutput: boolean;
    resume: boolean;
  };
  mcp: { options: SuperAgentMcpOption[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  capabilities: SuperAgentCapability[];
  unsupported: readonly string[];
  facts: readonly SuperAgentPlatformFact[];
}

export interface SuperAgentProfileContext {
  agent: AgentView;
  /** Daxe 对外可达根地址，用于生成 Worker MCP URL。 */
  origin: string;
  memoryConfigured: boolean;
  workerKeyPresent: boolean;
  probe?: SuperAgentProbe;
}

export function buildSuperAgentProfile(context: SuperAgentProfileContext): SuperAgentAgentProfile {
  const { agent } = context;
  const { options, rejected } = parseSuperAgentArgs(agent.args);
  const platformId = resolvePlatformId(agent.platformId, agent.adapterType);
  const platform = platformId ? findAgentPlatform(platformId) : undefined;
  const supported =
    agent.adapterType === 'superagent' && isLoopbackUrl(options.baseUrl) && rejected.length === 0;
  const origin = context.origin.replace(/\/+$/, '');
  const workerEndpoint = `${origin}/api/agent-worker/mcp`;
  const probe = context.probe;
  const setupStatus = probe?.status ?? 'unknown';
  const setupDetail = probe?.detail ?? '尚未对该 Agent 配置的管理 API 地址做实时探测';

  const restBridgeReason =
    '暂不支持：未验证 SuperAgent 内置工具可携带 Bearer 凭据调用 REST；请使用原生 MCP patch';
  const mcpOptions: SuperAgentMcpOption[] = [
    {
      mode: 'native-patch',
      label: 'DSH 原生 MCP 客户端（cordis patch）',
      endpoint: workerEndpoint,
      credentialEnv: 'DAEX_AGENT_TOKEN',
      available: isLoopbackUrl(workerEndpoint) && context.workerKeyPresent,
      reason: !isLoopbackUrl(workerEndpoint)
        ? 'Daxe 根地址必须是本机 http://127.0.0.1；远端 HTTPS 未验证'
        : context.workerKeyPresent
          ? null
          : '尚未为该 Agent 签发 Worker 密钥',
      client: buildSuperAgentClientConfig({ url: workerEndpoint, profile: options.profile }),
    },
    {
      mode: 'rest-bridge',
      label: 'REST 代理（/api/agent-worker/*）',
      endpoint: `${origin}/api/agent-worker`,
      credentialEnv: 'DAEX_AGENT_TOKEN',
      available: false,
      reason: restBridgeReason,
      client: {
        format: 'mcp-json',
        configPath: '—',
        content: '',
        command: null,
        note: restBridgeReason,
      },
    },
  ];

  const canBeDispatcher = Boolean(agent.teamId) && supported && setupStatus === 'ready';
  const dispatcherReason = !supported
    ? '当前 Agent 不是可执行的 SuperAgent 配置（平台/参数/baseUrl 不合法）'
    : setupStatus === 'setup-pending'
      ? `SuperAgent 部署检查未完成：${setupDetail}`
      : setupStatus === 'unreachable'
        ? `管理 API 不可达：${setupDetail}`
        : agent.teamId
          ? '已绑定团队且管理 API 可达，可在该团队/项目下配置周期同步与派单'
          : '调度 Agent 必须绑定团队：先在「共享到团队」选择团队';

  const toolReady = canBeDispatcher && context.workerKeyPresent;
  const capabilities: SuperAgentCapability[] = [
    {
      key: 'periodic-sync',
      state: canBeDispatcher ? 'configured' : 'unavailable',
      detail: canBeDispatcher
        ? 'Daxe ScheduleService.tick() 已配置；需 POST /api/schedule/tick 或 DAEX_DISPATCH_LOOP=1 才会实际执行'
        : dispatcherReason,
      source: 'daxe',
    },
    {
      key: 'goal-analysis',
      state: canBeDispatcher ? 'configured' : 'unavailable',
      detail: canBeDispatcher
        ? 'schedule_configs.goal/conditions 会进入 run prompt；模型判断结果尚未端到端验证'
        : dispatcherReason,
      source: 'daxe',
    },
    {
      key: 'issue-crud',
      state: toolReady ? 'configured' : 'unavailable',
      detail: toolReady
        ? 'MCP 提供 search_issues/get_issue/create_issue/update_issue/set_issue_state；需在真实 SuperAgent run 内验证工具发现'
        : '需要团队绑定、Worker 密钥与可用的 SuperAgent 管理 API',
      source: 'daxe',
    },
    {
      key: 'cross-platform-dispatch',
      state: canBeDispatcher ? 'configured' : 'unavailable',
      detail: canBeDispatcher
        ? 'Daxe DispatcherService.deliverToAgent 负责派单；SuperAgent run 不直接改 assignee 或建 run'
        : dispatcherReason,
      source: 'daxe',
    },
    {
      key: 'result-writeback',
      state: toolReady ? 'configured' : 'unavailable',
      detail: toolReady
        ? '本机 run 走 run_events；外部 Worker 走 report_issue_result（幂等）；SuperAgent ticket summary 由适配器轮询回写'
        : '未具备 Worker MCP 前置条件',
      source: 'daxe',
    },
  ];

  return {
    agentId: agent.id,
    platformId,
    supported,
    reason: rejected.length ? `未知参数：${rejected.join(' ')}` : (platform?.reason ?? null),
    endpoint: options.baseUrl,
    chatId: options.chatId,
    actorId: options.actorId,
    profile: options.profile,
    setup: { status: setupStatus, detail: setupDetail },
    execution: {
      intake: true,
      resultPoll: true,
      streaming: false,
      structuredOutput: false,
      resume: false,
    },
    mcp: {
      options: mcpOptions,
      note: 'DSH 原生 MCP 客户端通过 cordis patch 加载；Bearer 值只从进程环境变量注入，不写入 patch 或前端。',
    },
    team: {
      teamId: agent.teamId,
      memoryConfigured: context.memoryConfigured,
      canBeDispatcher,
      dispatcherReason,
    },
    capabilities,
    unsupported: SUPERAGENT_UNSUPPORTED,
    facts: SUPERAGENT_PLATFORM_FACTS,
  };
}
