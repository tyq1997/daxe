/**
 * TAN-11037：OpenClaud（官方发行版 OpenClaw）平台档案。
 *
 * 只把 Daxe 真实存在的后端能力映射成「前置条件 / 能力状态 / 暂不支持」；
 * 真实平台侧命令来自 OpenClaw 官方 CLI 契约，未取得实连证据的项标为未验证。
 */
import {
  OPENCLAW_DAXE_TOOLS,
  OPENCLAW_PRODUCT,
  OPENCLAW_UNSUPPORTED,
} from '@daex/core';
import { buildMcpConnectionConfig, type McpClientConfig } from '../mcp-connect/config.ts';
import type { AgentCapabilitiesView, AgentView, PlatformConfig } from './schemas.ts';

export interface OpenClawProfileInput {
  agent: AgentView;
  /** 对外可达的 Daxe 服务根地址；由调用方按 local/remote 解析。 */
  origin: string;
  /** GET /api/agents/:id/capabilities 的真实输出，不重新推测。 */
  capabilities: AgentCapabilitiesView;
  /** schedule_configs 中绑定该 Agent 的真实条数。 */
  scheduleConfigCount: number;
  /** 本机真实 CLI 的 `openclaw --version` 输出；未跑过时为 null。 */
  verifiedVersion: string | null;
  /** true 表示 `openclaw mcp doctor <name> --probe` 已在本机跑通。 */
  mcpProbeVerified: boolean;
}

export interface OpenClawCapabilityView {
  key: 'mcpTools' | 'memory' | 'cycleSync' | 'goalAnalysis' | 'issueCrud' | 'crossPlatformDispatch' | 'resultWriteback';
  state: 'ready' | 'configured' | 'partial' | 'unavailable';
  detail: string;
}

export interface OpenClawProfile {
  agentId: string;
  platformId: 'openclaud';
  product: typeof OPENCLAW_PRODUCT;
  verifiedVersion: string | null;
  optionalConfig: PlatformConfig;
  mcp: {
    mode: 'bridge' | 'native';
    endpoint: string;
    header: string;
    tools: readonly string[];
    client?: McpClientConfig;
    permission: string;
    probeVerified: boolean;
  };
  capabilities: OpenClawCapabilityView[];
  prerequisites: string[];
  unsupported: readonly string[];
  observedAt: string;
}

function stateOf(
  capabilities: AgentCapabilitiesView,
  key: string,
): { state: OpenClawCapabilityView['state']; detail: string } {
  const item = capabilities.items.find((entry) => entry.key === key);
  return {
    state: (item?.state ?? 'unavailable') as OpenClawCapabilityView['state'],
    detail: item?.detail ?? '能力状态不可用',
  };
}

/** 构造档案；不发起网络请求、不返回明文密钥。 */
export function buildOpenClawProfile(input: OpenClawProfileInput): OpenClawProfile {
  const { agent, capabilities } = input;
  const config = agent.platformConfig ?? {};
  const mode = config.mcpMode === 'native' ? 'native' : 'bridge';
  // 回环地址按本机连接处理；对外发布的 http 地址继续走 buildMcpConnectionConfig 的 HTTPS 校验。
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(input.origin);
  const connection = buildMcpConnectionConfig({
    platformId: 'openclaud',
    origin: input.origin,
    credentialId: agent.id,
    scopes: ['read', 'write'],
    binding: loopback ? 'local' : 'remote',
    teamIds: agent.teamId ? [agent.teamId] : [],
    mode,
    workerAgentId: agent.id,
    serverName: config.mcpServerName ?? 'daxe',
  });
  const memory = stateOf(capabilities, 'memory');
  const mcp = stateOf(capabilities, 'mcp');
  const dispatcher = stateOf(capabilities, 'dispatcher');
  const hasSchedule = input.scheduleConfigCount > 0;

  return {
    agentId: agent.id,
    platformId: 'openclaud',
    product: OPENCLAW_PRODUCT,
    verifiedVersion: input.verifiedVersion,
    optionalConfig: config,
    mcp: {
      mode,
      endpoint: connection.endpoint,
      header: connection.header,
      tools: OPENCLAW_DAXE_TOOLS,
      ...(connection.client ? { client: connection.client } : {}),
      permission: 'Worker 密钥按 Agent 所属团队隔离；原生 /api/mcp 为用户作用域，二者不可混用',
      probeVerified: input.mcpProbeVerified,
    },
    capabilities: [
      {
        key: 'mcpTools',
        state: mcp.state,
        detail: `Daxe MCP 工具（${OPENCLAW_DAXE_TOOLS.join('、')}）· ${mcp.detail}`,
      },
      {
        key: 'memory',
        state: memory.state,
        detail: `同一团队 Daxe Memory 读写经 search_team_memory / save_team_memory · ${memory.detail}`,
      },
      {
        key: 'cycleSync',
        state: hasSchedule && dispatcher.state !== 'unavailable' ? dispatcher.state : 'partial',
        detail: hasSchedule
          ? `已绑定 ${input.scheduleConfigCount} 条周期配置；${dispatcher.detail}`
          : '尚无绑定该 Agent 的 schedule_configs；需在调度配置中创建周期任务',
      },
      {
        key: 'goalAnalysis',
        state: hasSchedule ? 'configured' : 'partial',
        detail: hasSchedule
          ? 'schedule_configs.goal / conditions 会作为调度 run 的 prompt 输入，判断结果由 Agent 产出'
          : '目标分析依赖已创建的调度配置，当前无配置',
      },
      {
        key: 'issueCrud',
        state: connection.mode === 'bridge' ? 'configured' : 'partial',
        detail: bridgeOrNativeDetail(connection.mode),
      },
      {
        key: 'crossPlatformDispatch',
        state: dispatcher.state,
        detail: `跨平台派单由 Daxe DispatcherService 执行；本机 Agent 直接起 run，桥接 Agent 只登记 queued 等 Worker 认领 · ${dispatcher.detail}`,
      },
      {
        key: 'resultWriteback',
        state: mcp.state === 'ready' ? 'ready' : 'configured',
        detail: 'Worker 通过 report_issue_result 幂等回写；本机 run 走 run_events + dispatcher 审计',
      },
    ],
    prerequisites: [
      '选择 OpenClaud 平台并绑定真实团队（团队记忆与派单按该团队授权）',
      '在 OpenClaw 所在机器安装官方 CLI（npm openclaw；Node 版本见 product.nodeEngines）',
      '签发独立 Worker 密钥，在 OpenClaw 原生 MCP 注册表配置并跑 doctor --probe',
      '把自动处理模式从 off 切到 assigned/labeled/all，并创建绑定该 Agent 的调度配置',
    ],
    unsupported: OPENCLAW_UNSUPPORTED,
    observedAt: new Date().toISOString(),
  };
}

function bridgeOrNativeDetail(mode: 'bridge' | 'native'): string {
  return mode === 'bridge'
    ? '事项 CRUD 由 Daxe MCP 业务工具（search_issues/get_issue/create_issue/update_issue/set_issue_state）在 run 内完成，权限按绑定团队校验'
    : '原生用户作用域 MCP 可访问当前用户可见事项；团队隔离较弱，建议用 bridge 通道';
}
