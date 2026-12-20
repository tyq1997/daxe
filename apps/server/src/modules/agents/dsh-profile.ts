/**
 * TAN-11036：DSH 平台档案。
 *
 * 只呈现真实存在的能力：
 * - 启动参数由 `@daex/core` 的 buildDshRunArgs 生成，与适配器同一份契约；
 * - MCP 是 DSH 原生 dsh-mcp-client 的 cordis patch（不是通用 mcpServers JSON）；
 * - 团队 / Daxe Memory / 调度前置条件来自 agents 表与 Daxe Memory 配置的真实状态；
 * - 没有证据的能力一律进 unsupported，不编造。
 */
import {
  DSH_MCP_CONFIG_HINT,
  DSH_PLATFORM_FACTS,
  DSH_UNSUPPORTED,
  buildDshMcpPatch,
  buildDshRunArgs,
  parseDshRunArgs,
  resolvePlatformId,
  type DshPlatformFact,
} from '@daex/core';
import type { AgentView } from './schemas.ts';

export interface DshMcpOption {
  mode: 'native' | 'bridge';
  label: string;
  endpoint: string;
  credentialEnv: string;
  available: boolean;
  reason: string | null;
  configPath: string;
  patch: string;
  command: string;
}

export interface DshAgentProfile {
  agentId: string;
  platformId: string | null;
  supported: boolean;
  reason: string | null;
  installedVersion: string | null;
  health: string;
  launch: {
    command: string | null;
    args: string[];
    cwd: string | null;
    promptVia: 'stdin';
    permissionMode: string;
    approvalPolicy: string;
    patchFiles: readonly string[];
    /** 历史配置里会被丢弃的参数。 */
    rejected: string[];
  };
  workdir: {
    value: string | null;
    note: string;
  };
  result: {
    jsonl: boolean;
    events: readonly string[];
    note: string;
  };
  mcp: { options: DshMcpOption[]; note: string };
  team: {
    teamId: string | null;
    memoryConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  unsupported: readonly string[];
  facts: readonly DshPlatformFact[];
}

export interface DshProfileContext {
  agent: AgentView;
  /** 对外可达的 Daxe 根地址（本机回环或远程 HTTPS）。 */
  origin: string;
  memoryConfigured: boolean;
  workerKeyPresent: boolean;
}

export function buildDshProfile(context: DshProfileContext): DshAgentProfile {
  const { agent } = context;
  const origin = context.origin.replace(/\/+$/, '');
  const platformId = resolvePlatformId(agent.platformId, agent.adapterType);
  const supported = agent.adapterType === 'dsh' && Boolean(agent.command);

  const parsed = parseDshRunArgs(agent.args);
  const options = parsed.options;
  const args = buildDshRunArgs({
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
    ...(options.addDirs?.length ? { addDirs: options.addDirs } : {}),
    ...(options.patchFiles?.length ? { patchFiles: options.patchFiles } : {}),
    ...(options.extraArgs?.length ? { extraArgs: options.extraArgs } : {}),
  });

  const nativeEndpoint = `${origin}/api/mcp`;
  const bridgeEndpoint = `${origin}/api/agent-worker/mcp`;
  const optionsMcp: DshMcpOption[] = [
    {
      mode: 'native',
      label: '用户作用域凭据（/api/mcp）',
      endpoint: nativeEndpoint,
      credentialEnv: 'DAEX_MCP_TOKEN',
      available: true,
      reason: null,
      configPath: DSH_MCP_CONFIG_HINT,
      patch: buildDshMcpPatch({
        url: nativeEndpoint,
        tokenEnv: 'DAEX_MCP_TOKEN',
        failOnStartupError: true,
      }),
      command: `--patch <patch-file> --profile headless --json -`,
    },
    {
      mode: 'bridge',
      label: 'Worker 密钥（/api/agent-worker/mcp，按团队隔离）',
      endpoint: bridgeEndpoint,
      credentialEnv: 'DAEX_AGENT_TOKEN',
      available: Boolean(agent.teamId) && context.workerKeyPresent,
      reason: !agent.teamId
        ? '该 DSH Agent 未绑定团队，不能使用 Worker 通道'
        : context.workerKeyPresent
          ? null
          : '尚未为该 Agent 签发 Worker 密钥',
      configPath: DSH_MCP_CONFIG_HINT,
      patch: buildDshMcpPatch({
        url: bridgeEndpoint,
        tokenEnv: 'DAEX_AGENT_TOKEN',
        failOnStartupError: true,
      }),
      command: `--patch <patch-file> --profile headless --json -`,
    },
  ];

  // 调度 Agent 的前置条件：schedule_configs 要求 agent.team_id 与团队一致。
  const canBeDispatcher = Boolean(agent.teamId) && supported;
  const dispatcherReason = !supported
    ? '当前平台不是可执行的 DSH CLI（缺少 command 或适配器）'
    : agent.teamId
      ? '已绑定团队：可在该团队/项目下配置周期同步、目标分析、事项增删改查与跨平台派单；模型侧执行仍需真实凭据'
      : '调度 Agent 必须绑定团队：先在「共享到团队」选择团队，再配置周期同步';

  return {
    agentId: agent.id,
    platformId,
    supported,
    reason: platformId === 'deepseek-harness' ? null : '旧实例：按 adapterType 兼容',
    installedVersion: agent.installedVersion,
    health: agent.health,
    launch: {
      command: agent.command,
      args,
      cwd: agent.cwd,
      promptVia: 'stdin',
      permissionMode: options.permissionMode ?? 'workspace-write',
      approvalPolicy: options.approvalPolicy ?? 'ask',
      patchFiles: options.patchFiles ?? [],
      rejected: parsed.rejected,
    },
    workdir: {
      value: agent.cwd,
      note: 'DSH 没有 --cwd；工作目录由启动进程设置，并在首个 session 事件回显',
    },
    result: {
      jsonl: true,
      events: ['session', 'status', 'text', 'thinking', 'tool_call', 'tool_result', 'error', 'final'],
      note: 'final 携带完整答复与 durable turn reason；需结合退出码判断任务是否成功',
    },
    mcp: {
      options: optionsMcp,
      note: 'headless profile 默认不带 dsh-mcp-client；把生成的 patch 保存到 $DSH_HOME/profiles/headless/cordis.patch.yml 或 --patch 指定的文件',
    },
    team: {
      teamId: agent.teamId,
      memoryConfigured: context.memoryConfigured,
      canBeDispatcher,
      dispatcherReason,
    },
    unsupported: DSH_UNSUPPORTED,
    facts: DSH_PLATFORM_FACTS,
  };
}
