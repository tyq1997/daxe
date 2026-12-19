/**
 * TAN-11034：豆包（Doubao）Agent 档案。
 *
 * 只回答「这台 Daxe 上，这个豆包 Agent 实际能怎么接、还缺什么」：
 * - 接入方式与通道来自真实入口/凭据表，不编造「已连接」；
 * - 豆包没有本机适配器，`supported` 恒为 false；
 * - 「暂不支持」与阻塞项原样返回，交给前端与文档展示。
 */
import {
  DOUBAO_ACCESS_MODE_LABEL,
  DOUBAO_PLATFORM_FACTS,
  DOUBAO_UNSUPPORTED,
  buildDoubaoArkAgentBody,
  buildDoubaoArkResponsesRequest,
  buildDoubaoConnectorForm,
  isLoopbackOrigin,
  recommendDoubaoAccessMode,
  type DoubaoAccessMode,
  type DoubaoConnectorForm,
  type DoubaoPlatformFact,
} from '@daex/core';
import type { AgentView } from './schemas.ts';

/** 两个 MCP 入口暴露的工具不同：Worker 只有 5 个，事项 CRUD/派单在用户作用域入口。 */
export const DOUBAO_CHANNEL_TOOLS = {
  native: {
    label: '用户作用域入口 /api/mcp',
    credential: 'mcp_token' as const,
    tools: [
      'list_issues',
      'get_issue',
      'create_issue',
      'update_issue',
      'set_state',
      'set_priority',
      'add_labels',
      'assign_issue_to_agent',
      'start_run',
      'add_comment',
      'search_team_memory',
      'save_team_memory',
      'get_honcho_status',
    ],
    covers: ['事项增删改查', '跨平台派单', '团队记忆读写'],
  },
  worker: {
    label: 'Worker 入口 /api/agent-worker/mcp',
    credential: 'worker_key' as const,
    tools: [
      'claim_issue',
      'renew_issue_lease',
      'report_issue_result',
      'search_team_memory',
      'save_team_memory',
    ],
    covers: ['认领与续租', '执行结果回写', '团队记忆读写'],
  },
} as const;

export type DoubaoCapabilityStatus = 'verified' | 'configured' | 'blocked' | 'unsupported';

export interface DoubaoCapabilityView {
  key: 'mcp-tools' | 'honcho' | 'dispatcher' | 'issue-crud' | 'cross-platform-dispatch' | 'result-writeback';
  label: string;
  status: DoubaoCapabilityStatus;
  detail: string;
}

export interface DoubaoChannelView {
  key: 'native' | 'worker';
  label: string;
  endpoint: string;
  credential: 'mcp_token' | 'worker_key';
  tools: readonly string[];
  covers: readonly string[];
  /** 凭据是否已具备；native 需要账号级签发，本档案不读取个人凭据，因此恒为 false。 */
  ready: boolean;
  detail: string;
}

export interface DoubaoOptionView {
  /** 具体接入形态；同一 mode 下可能有多种落法。 */
  id: 'desktop-connector' | 'ark-agent' | 'ark-responses';
  mode: DoubaoAccessMode;
  label: string;
  origin: string | null;
  /** 入口形态 + 平台凭据是否满足；不代表已实测连通。 */
  available: boolean;
  reason: string | null;
  connector?: DoubaoConnectorForm;
  arkAgentBody?: Record<string, unknown>;
  arkResponsesRequest?: ReturnType<typeof buildDoubaoArkResponsesRequest>;
  channels: DoubaoChannelView[];
  notes: string[];
}

export interface DoubaoProfileContext {
  agent: AgentView;
  /** 本机回环入口（http://127.0.0.1:<port>）。 */
  localOrigin: string;
  /** 公网 HTTPS 入口；未配置为 null。 */
  publicOrigin: string | null;
  honchoConfigured: boolean;
  workerKeyPresent: boolean;
  /** 该 Agent Worker 密钥的 scopes；只读密钥不能回写结果。 */
  workerScopes?: readonly string[];
  arkKeyConfigured: boolean;
}

export interface DoubaoAgentProfile {
  agentId: string;
  platformId: string | null;
  adapterType: string;
  connection: 'bridge';
  supported: false;
  reason: string;
  access: { recommended: DoubaoAccessMode | null; options: DoubaoOptionView[] };
  team: {
    teamId: string | null;
    honchoConfigured: boolean;
    canBeDispatcher: boolean;
    dispatcherReason: string;
  };
  scheduling: { daxeWakesAgent: false; detail: string };
  recovery: { lease: string; report: string; platform: string };
  capabilities: DoubaoCapabilityView[];
  unsupported: readonly string[];
  facts: readonly DoubaoPlatformFact[];
  evidence: { checkedAt: string; blockers: string[] };
}

/** 平台级「暂不支持」原因：区分消费端与可编程端，避免一句「未验证」糊过去。 */
export const DOUBAO_PLATFORM_REASON =
  '豆包无本机 CLI/适配器：消费端只能用桌面自定义连接器（本机生效），可编程端需火山方舟 Ark 且要求公网 HTTPS，连接未实测';

function channelViews(
  origin: string,
  workerKeyPresent: boolean,
  workerScopes: readonly string[] = [],
): DoubaoChannelView[] {
  const base = origin.replace(/\/+$/, '');
  return (['native', 'worker'] as const).map((key) => {
    const spec = DOUBAO_CHANNEL_TOOLS[key];
    const endpoint = key === 'native' ? `${base}/api/mcp` : `${base}/api/agent-worker/mcp`;
    if (key === 'native') {
      return {
        key,
        label: spec.label,
        endpoint,
        credential: spec.credential,
        tools: spec.tools,
        covers: spec.covers,
        ready: false,
        detail: '需在「连接」页签发用户作用域凭据；本档案不读取个人凭据，是否可用以客户端工具发现为准',
      };
    }
    return {
      key,
      label: spec.label,
      endpoint,
      credential: spec.credential,
      tools: spec.tools,
      covers: spec.covers,
      ready: workerKeyPresent,
      detail: workerKeyPresent
        ? `已为该 Agent 生成 Worker 密钥（scopes: ${workerScopes.join(',') || '未知'}）；工具发现未在豆包侧验证`
        : '尚未生成 Worker 连接密钥（在连接信息中生成）',
    };
  });
}

export function buildDoubaoProfile(context: DoubaoProfileContext): DoubaoAgentProfile {
  const { agent } = context;
  const local = context.localOrigin.replace(/\/+$/, '');
  const publicOrigin =
    context.publicOrigin && context.publicOrigin.startsWith('https://')
      ? context.publicOrigin.replace(/\/+$/, '')
      : null;
  const loopback = isLoopbackOrigin(local);
  const model = agent.modelRef?.trim() || 'doubao-seed-2-1-pro-260915';

  const desktopAvailable = loopback;
  const desktopReason = loopback
    ? null
    : '桌面自定义连接器需要本机回环入口；当前服务地址不是回环地址';

  const arkMissing = [
    publicOrigin ? null : '未设置公网 HTTPS 入口（DAEX_MCP_PUBLIC_ORIGIN）',
    context.arkKeyConfigured ? null : '未配置方舟凭据（保险库 provider=doubao/ark，或环境变量 DAEX_ARK_API_KEY）',
  ].filter((item): item is string => Boolean(item));

  const desktopOrigin = local;
  const desktopNative = `${desktopOrigin}/api/mcp`;
  const desktopWorker = `${desktopOrigin}/api/agent-worker/mcp`;
  const options: DoubaoOptionView[] = [
    {
      id: 'desktop-connector',
      mode: 'desktop-connector',
      label: DOUBAO_ACCESS_MODE_LABEL['desktop-connector'],
      origin: desktopOrigin,
      available: desktopAvailable,
      reason: desktopReason,
      connector: buildDoubaoConnectorForm({ endpoint: desktopWorker }),
      channels: channelViews(desktopOrigin, context.workerKeyPresent, context.workerScopes),
      notes: [
        '自定义连接器仅在本机电脑可用；Daxe 无法主动唤醒豆包。',
        `事项增删改查/派单走 ${desktopNative}；认领与结果回写走 ${desktopWorker}，两条入口要分别添加。`,
      ],
    },
  ];

  if (publicOrigin) {
    const arkChannels = channelViews(publicOrigin, context.workerKeyPresent, context.workerScopes);
    const arkNative = `${publicOrigin}/api/mcp`;
    const arkWorker = `${publicOrigin}/api/agent-worker/mcp`;
    options.push(
      {
        id: 'ark-agent',
        mode: 'ark-agent',
        label: `${DOUBAO_ACCESS_MODE_LABEL['ark-agent']}（常驻，推荐用于调度 Agent）`,
        origin: publicOrigin,
        available: arkMissing.length === 0,
        reason: arkMissing.length ? arkMissing.join('；') : null,
        arkAgentBody: buildDoubaoArkAgentBody({
          name: agent.name,
          model,
          mcpUrl: arkNative,
          toolNames: ['list_issues', 'get_issue', 'create_issue', 'update_issue', 'set_state'],
        }),
        channels: arkChannels,
        notes: [
          '凭据在创建 Session 时用 vault_ids 注入（Vaults 支持 static_bearer），不要写进 Agent 定义。',
          '方舟云侧只支持公网可达的 Streamable HTTP，127.0.0.1 与内网地址不可用。',
        ],
      },
      {
        id: 'ark-responses',
        mode: 'ark-agent',
        label: `${DOUBAO_ACCESS_MODE_LABEL['ark-agent']} · 单次 Responses 调用`,
        origin: publicOrigin,
        available: arkMissing.length === 0,
        reason: arkMissing.length ? arkMissing.join('；') : null,
        arkResponsesRequest: buildDoubaoArkResponsesRequest({
          model,
          mcpUrl: arkWorker,
          prompt: '领取一条待办，执行后回写结果；没有待办时直接说明。',
          toolNames: ['claim_issue', 'report_issue_result'],
        }),
        channels: arkChannels,
        notes: [
          '单次请求把 Authorization 明文放进 tools[].headers，适合验证，不适合长期运行。',
          '需要请求头 ark-beta-mcp: true（本档案已给出）。',
        ],
      },
    );
  } else {
    options.push({
      id: 'ark-agent',
      mode: 'ark-agent',
      label: DOUBAO_ACCESS_MODE_LABEL['ark-agent'],
      origin: null,
      available: false,
      reason: '未配置公网 HTTPS 入口：方舟云侧无法访问本机 127.0.0.1',
      channels: [],
      notes: ['设置 DAEX_MCP_PUBLIC_ORIGIN 为公网 HTTPS 地址后，才可能出现方舟接入配置。'],
    });
  }

  const hasTeam = Boolean(agent.teamId);
  const canBeDispatcher = hasTeam;
  const dispatcherReason = hasTeam
    ? agent.autoProcessMode === 'off'
      ? '已绑定团队；自动处理模式为「关闭」，打开后调度器才会把事项交给它'
      : `已绑定团队，自动处理模式 ${agent.autoProcessMode}；Daxe 只登记 external run，等豆包认领`
    : '调度 Agent 必须绑定团队（schedule_configs 要求 agent.team_id 与目标团队一致）';

  const hasWorker = context.workerKeyPresent;
  const scopes = context.workerScopes ?? [];
  // scopes 未读取到时保持 configured（只说明「已生成」），不能把未知当成只读。
  const canWrite = scopes.length === 0 || scopes.includes('write');
  const capability = (
    key: DoubaoCapabilityView['key'],
    label: string,
    status: DoubaoCapabilityStatus,
    detail: string,
  ): DoubaoCapabilityView => ({ key, label, status, detail });

  const capabilities: DoubaoCapabilityView[] = [
    capability(
      'mcp-tools',
      'Daxe MCP 工具调用',
      options.some((option) => option.available && option.channels.some((channel) => channel.ready))
        ? 'configured'
        : 'blocked',
      hasWorker
        ? 'Worker 密钥已生成；豆包侧工具发现未实测'
        : '没有可用凭据：先生成 Worker 密钥或在连接页签发用户凭据',
    ),
    capability(
      'honcho',
      '同一团队 Honcho 读写',
      !hasTeam
        ? 'blocked'
        : context.honchoConfigured
          ? 'configured'
          : 'blocked',
      !hasTeam
        ? '未绑定团队，团队记忆不可用'
        : context.honchoConfigured
          ? 'Honcho 凭据已配置；search_team_memory / save_team_memory 按凭据绑定的团队解析 workspace，未实连验证'
          : '服务端未配置 DAEX_HONCHO_API_KEY / BASE_URL，工具会返回 configured=false',
    ),
    capability(
      'dispatcher',
      '调度 Agent（周期同步 / 目标分析）',
      hasTeam ? 'configured' : 'blocked',
      hasTeam
        ? 'schedule_configs 与 dispatcher 可用；Daxe 不唤醒豆包，周期触发需豆包侧定时任务或自建调用方'
        : '未绑定团队：schedule_configs 要求 agent.team_id 与目标团队一致',
    ),
    capability(
      'issue-crud',
      '事项增删改查',
      hasTeam ? 'configured' : 'blocked',
      hasTeam
        ? '走 /api/mcp 的用户作用域凭据：list/get/create/update_issue、set_state；Worker 入口不暴露这些工具'
        : '未绑定团队，无法确定可写范围',
    ),
    capability(
      'cross-platform-dispatch',
      '跨平台派单',
      hasTeam ? 'configured' : 'blocked',
      hasTeam
        ? '通过 /api/mcp 的 assign_issue_to_agent + start_run 派给其它 Agent；本机未实测'
        : '未绑定团队，派单目标不明确',
    ),
    capability(
      'result-writeback',
      '执行结果回写',
      hasWorker && canWrite ? 'configured' : 'blocked',
      !hasWorker
        ? '缺少 Worker 密钥，无法调用 report_issue_result'
        : !canWrite
          ? `Worker 密钥 scopes=${scopes.join(',')}（只读），report_issue_result 需要 write 权限`
          : `report_issue_result 幂等回写，成功后事项进入待审核${scopes.length ? `（scopes: ${scopes.join(',')}）` : '；scopes 未读取'}；未在豆包侧实测`,
    ),
  ];

  const blockers: string[] = [];
  if (!loopback) blockers.push('当前服务地址不是回环地址，桌面自定义连接器不可用');
  if (!publicOrigin) blockers.push('未设置 DAEX_MCP_PUBLIC_ORIGIN（方舟云侧需要公网 HTTPS）');
  if (!context.arkKeyConfigured) blockers.push('未找到方舟凭据（保险库 provider=doubao/ark 或 DAEX_ARK_API_KEY）');
  if (!hasTeam) blockers.push('未绑定团队：团队记忆与调度 Agent 都不可用');
  if (!hasWorker) blockers.push('未生成 Worker 密钥：无法认领事项或回写结果');
  blockers.push('未在真实豆包客户端/方舟实例上完成工具发现，三项能力均无实连证据');

  return {
    agentId: agent.id,
    platformId: agent.platformId,
    adapterType: agent.adapterType,
    connection: 'bridge',
    supported: false,
    reason: DOUBAO_PLATFORM_REASON,
    access: {
      recommended: recommendDoubaoAccessMode(loopback ? local : publicOrigin),
      options,
    },
    team: {
      teamId: agent.teamId,
      honchoConfigured: context.honchoConfigured,
      canBeDispatcher,
      dispatcherReason,
    },
    scheduling: {
      daxeWakesAgent: false,
      detail:
        'Daxe 不会主动唤醒外部客户端：tick 只会登记 external run 并等认领；周期同步需豆包「定时任务」或自建调用方，二者都未在本机验证。',
    },
    recovery: {
      lease: 'Worker 用 renew_issue_lease 续租；租约过期由 Daxe 重新派发，未在豆包侧实测',
      report: 'report_issue_result 幂等回写，成功后事项进入待审核；失败会保留 external run 供重试',
      platform: '豆包/方舟侧无 Daxe 适配器，客户端崩溃后需重新发起连接；Daxe 无法主动拉起',
    },
    capabilities,
    unsupported: DOUBAO_UNSUPPORTED,
    facts: DOUBAO_PLATFORM_FACTS,
    evidence: { checkedAt: '2026-12-03', blockers },
  };
}
