/**
 * TAN-11035：反重力（Antigravity）平台档案。
 *
 * 只把「真实存在」的东西告诉前端：
 * - 启动参数由 `@daex/core` 的 buildAgyStreamArgs 生成（与适配器同一份契约）；
 * - MCP 配置是 Antigravity 原生的 `mcp_config.json`（serverUrl + headers），不是通用 type:http；
 * - 团队 / Daxe Memory / 调度能力来自 agents 表与 Daxe Memory 配置的真实状态；
 * - 没有证据的能力一律进 `unsupported` 或标注为 Daxe 侧驱动，不编造。
 */
import {
  ANTIGRAVITY_MCP_CONFIG_GLOBAL,
  ANTIGRAVITY_MCP_CONFIG_WORKSPACE,
  ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
  ANTIGRAVITY_PLATFORM_FACTS,
  ANTIGRAVITY_UNSUPPORTED,
  ANTIGRAVITY_VERIFIED_VERSION,
  buildAgyStreamArgs,
  buildAntigravityMcpConfigText,
  findAgentPlatform,
  parseAgyArgs,
  resolvePlatformId,
  type AntigravityPlatformFact,
} from '@daex/core';
import type { AgentView } from './schemas.ts';

export interface AntigravityMcpOption {
  mode: 'native' | 'bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  available: boolean;
  reason: string | null;
  configPath: string;
  /** 可直接合并进 mcp_config.json 的 JSON 文本。 */
  content: string;
  enabledTools: readonly string[];
}

/** 调度能力逐项状态：真的能用 / 由 Daxe 侧驱动 / 明确不支持。 */
export interface AntigravityDispatchCapability {
  key: 'periodic-sync' | 'goal-analysis' | 'issue-crud' | 'cross-platform-dispatch' | 'result-writeback';
  label: string;
  state: 'ready' | 'daxe-side' | 'unsupported';
  detail: string;
}

export interface AntigravityAgentProfile {
  agentId: string;
  platformId: string | null;
  /** 该 agent 是否真的能用 agy 适配器执行。 */
  supported: boolean;
  reason: string | null;
  verifiedVersion: string;
  installedVersion: string | null;
  health: string;
  launch: {
    command: string | null;
    args: string[];
    promptVia: 'stdin-stream-json';
    outputFormat: 'stream-json';
    mode: string;
    sandbox: boolean;
    skipPermissions: boolean;
    timeoutSeconds: number | null;
    jsonSchema: string | null;
    /** 注册表里被丢弃的参数（例如 -p/--print 单轮）。 */
    rejected: string[];
  };
  structuredOutput: { streamJson: boolean; jsonSchema: boolean; resultStatus: boolean };
  mcp: { options: AntigravityMcpOption[]; configPath: string; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  dispatch: readonly AntigravityDispatchCapability[];
  unsupported: readonly string[];
  facts: readonly AntigravityPlatformFact[];
}

export interface AntigravityProfileContext {
  agent: AgentView;
  origin: string;
  memoryConfigured: boolean;
  workerKeyPresent: boolean;
}

export function buildAntigravityProfile(
  context: AntigravityProfileContext,
): AntigravityAgentProfile {
  const { agent } = context;
  const origin = context.origin.replace(/\/+$/, '');
  const platformId = resolvePlatformId(agent.platformId, agent.adapterType);
  const platform = platformId ? findAgentPlatform(platformId) : undefined;
  const supported = agent.adapterType === 'antigravity' && Boolean(agent.command);

  const parsed = parseAgyArgs(agent.args);
  // 默认与 packages/core 的平台定义一致：沙箱 + 接受工作区编辑。
  const mode = parsed.options.mode ?? 'accept-edits';
  const sandbox = parsed.options.sandbox ?? true;
  const args = buildAgyStreamArgs({
    mode,
    ...(sandbox ? { sandbox: true } : {}),
    ...(agent.modelRef ? { model: agent.modelRef } : {}),
    ...(parsed.options.effort ? { effort: parsed.options.effort } : {}),
    ...(parsed.options.skipPermissions ? { skipPermissions: true } : {}),
    ...(parsed.options.timeoutSeconds ? { timeoutSeconds: parsed.options.timeoutSeconds } : {}),
    ...(parsed.options.addDirs?.length ? { addDirs: parsed.options.addDirs } : {}),
    ...(parsed.options.jsonSchema ? { jsonSchema: parsed.options.jsonSchema } : {}),
    ...(parsed.unknown.length > 0 ? { extraArgs: parsed.unknown } : {}),
  });

  const nativeEndpoint = `${origin}/api/mcp`;
  const bridgeEndpoint = `${origin}/api/agent-worker/mcp`;
  const options: AntigravityMcpOption[] = [
    {
      mode: 'native',
      label: '用户作用域凭据（/api/mcp）',
      endpoint: nativeEndpoint,
      credentialEnv: 'DAEX_MCP_TOKEN',
      available: true,
      reason: null,
      configPath: ANTIGRAVITY_MCP_CONFIG_GLOBAL,
      content: buildAntigravityMcpConfigText({
        endpoint: nativeEndpoint,
        tokenEnv: 'DAEX_MCP_TOKEN',
        enabledTools: ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
      }),
      enabledTools: ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
    },
    {
      mode: 'bridge',
      label: 'Worker 密钥（/api/agent-worker/mcp，按团队隔离）',
      endpoint: bridgeEndpoint,
      credentialEnv: 'DAEX_AGENT_TOKEN',
      available: Boolean(agent.teamId) && context.workerKeyPresent,
      reason: !agent.teamId
        ? '该反重力 Agent 未绑定团队，不能使用 Worker 通道'
        : context.workerKeyPresent
          ? null
          : '尚未为该 Agent 签发 Worker 密钥',
      configPath: ANTIGRAVITY_MCP_CONFIG_GLOBAL,
      content: buildAntigravityMcpConfigText({
        endpoint: bridgeEndpoint,
        tokenEnv: 'DAEX_AGENT_TOKEN',
        enabledTools: ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
      }),
      enabledTools: ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
    },
  ];

  const canBeDispatcher = Boolean(agent.teamId) && supported;
  const dispatcherReason = !supported
    ? '当前平台不是可执行的反重力 CLI（缺少 command 或适配器）'
    : agent.teamId
      ? '已绑定团队：可配置周期同步、按标签领取与结果回写'
      : '调度 Agent 必须绑定团队：先「共享到团队」选择团队，再配置周期同步';

  const dispatch: AntigravityDispatchCapability[] = [
    {
      key: 'periodic-sync',
      label: '周期同步',
      state: canBeDispatcher ? 'daxe-side' : 'unsupported',
      detail: canBeDispatcher
        ? '由 Daxe 调度循环驱动（DAEX_DISPATCH_LOOP=1 定时扫描，或「自动派单 → 立即扫描一次」）；Antigravity 自身没有计划任务。'
        : dispatcherReason,
    },
    {
      key: 'goal-analysis',
      label: '目标分析',
      state: canBeDispatcher ? 'daxe-side' : 'unsupported',
      detail: canBeDispatcher
        ? '目标由 Daxe 事项正文 + 团队记忆拼进 prompt；Antigravity 没有独立的目标模型，不保存分析结论。'
        : dispatcherReason,
    },
    {
      key: 'issue-crud',
      label: '事项增删改查',
      state: 'ready',
      detail: '经 MCP 工具 search_issues / get_issue / create_issue / update_issue / set_issue_state；enabledTools 已按此收敛。',
    },
    {
      key: 'cross-platform-dispatch',
      label: '跨平台派单',
      state: 'daxe-side',
      detail: '派单决策与路由在 Daxe 侧；Antigravity 只是被派单的一端，不主动向其它平台派单。',
    },
    {
      key: 'result-writeback',
      label: '执行结果回写',
      state: 'ready',
      detail: '经 MCP 工具 report_issue_result 回写（成功后事项进入待审核）；Antigravity 不推送回调事件。',
    },
  ];

  return {
    agentId: agent.id,
    platformId,
    supported,
    reason: platform?.reason ?? null,
    verifiedVersion: ANTIGRAVITY_VERIFIED_VERSION,
    installedVersion: agent.installedVersion,
    health: agent.health,
    launch: {
      command: agent.command,
      args,
      promptVia: 'stdin-stream-json',
      outputFormat: 'stream-json',
      mode,
      sandbox,
      skipPermissions: parsed.options.skipPermissions ?? false,
      timeoutSeconds: parsed.options.timeoutSeconds ?? null,
      jsonSchema: parsed.options.jsonSchema ?? null,
      rejected: parsed.rejected,
    },
    structuredOutput: { streamJson: true, jsonSchema: true, resultStatus: true },
    mcp: {
      options,
      configPath: `${ANTIGRAVITY_MCP_CONFIG_GLOBAL}（或工作区 ${ANTIGRAVITY_MCP_CONFIG_WORKSPACE}）`,
      note: '反重力的 mcpServers 用 serverUrl + headers；通用 type:http 不在它的 schema 里。',
    },
    team: {
      teamId: agent.teamId,
      memoryConfigured: context.memoryConfigured,
      canBeDispatcher,
      dispatcherReason,
    },
    dispatch,
    unsupported: ANTIGRAVITY_UNSUPPORTED,
    facts: ANTIGRAVITY_PLATFORM_FACTS,
  };
}
