import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DbHandle } from '../../db/client.ts';
import {
  canonicalMcpPlatform,
  classifyPlatformTools,
  mcpPlatformForAgent,
} from './mcp-platforms.ts';

/**
 * TAN-11171（M01）：MCP 启动巡检、定时检查与分层诊断。
 *
 * 设计约束（与 docs/design/mcp-health/README.md 对齐）：
 * - 启动只登记，不在请求/监听路径上等待慢客户端；巡检在独立队列里异步跑。
 * - 分层证据：受管配置 → 凭据（有效期/撤销/授权范围）→ 握手（initialize / initialized / tools/list）。
 *   任何一层失败都不能被下一层的“可达”掩盖；端口可达或配置存在同样不算可用。
 * - 只有客户端回报（`agent_connection_events.kind='mcp'` 的 `ready`）才能在有效期内判为正常；
 *   服务端自测通过最多是“尚未验证”，因为服务端拿自己的令牌调通不代表原生客户端看到了工具。
 * - 快照只保留状态、原因、时间、工具数量与证据来源；令牌、请求头、会话正文一律不落库、不出接口。
 */

export const MCP_PATROL_STATES = [
  'healthy',
  'repairing',
  'awaiting_reload',
  'failed',
  'unverified',
] as const;
export type McpPatrolState = (typeof MCP_PATROL_STATES)[number];

export const MCP_PATROL_REASONS = [
  'ok',
  'repairing',
  'disabled',
  'agent_missing',
  'device_managed',
  'unsupported_adapter',
  'config_missing',
  'config_mismatch',
  'config_disabled',
  'credential_missing',
  'credential_revoked',
  'credential_expired',
  'scope_denied',
  'auth_failed',
  'timeout',
  'protocol_error',
  'tools_missing',
  'client_error',
  'client_unavailable',
  'client_configured',
  'client_version_unsupported',
  'tool_scope_mismatch',
  'key_tools_missing',
  'device_offline',
  'stale_client_evidence',
  'no_client_evidence',
  'cancelled',
] as const;
export type McpPatrolReason = (typeof MCP_PATROL_REASONS)[number];

export const MCP_PATROL_ACTIONS = [
  'none',
  'wait',
  'reload_client',
  'reauthorize',
  'repair_config',
  'enable_agent',
  'retry',
] as const;
export type McpPatrolAction = (typeof MCP_PATROL_ACTIONS)[number];

/** 证据来源：客户端回报 > 服务端握手 > 受管配置；`none` 表示只有登记信息。 */
export type McpEvidenceSource = 'client_report' | 'tool_call' | 'server_handshake' | 'config' | 'none';

export type McpPatrolTrigger =
  | 'startup'
  | 'interval'
  | 'manual'
  | 'connect'
  | 'reconnect'
  | 'upgrade'
  | 'report'
  | 'repair'
  /** M03：派单前能力闸门触发的恢复与复查。 */
  | 'dispatch';

export interface McpPatrolSnapshot {
  agentId: string;
  state: McpPatrolState;
  reason: McpPatrolReason;
  summary: string;
  detail: string | null;
  /** 本次分层检查完成时间；尚未巡检时为 null。 */
  checkedAt: string | null;
  /** 判定状态所依据的证据时间；无证据时为 null。 */
  evidenceAt: string | null;
  evidenceSource: McpEvidenceSource;
  /** null 表示未知；0 表示“确实观测到 0 个工具”。 */
  toolCount: number | null;
  /** M02：客户端自报平台、版本、工具名与证据通道，供界面区分“工具真的在”。 */
  clientPlatform: string | null;
  clientVersion: string | null;
  clientTools: string[];
  keyToolsMissing: string[];
  evidenceChannel: 'local' | 'remote' | null;
  suggestedAction: McpPatrolAction;
  nextRetryAt: string | null;
  attempts: number;
  trigger: McpPatrolTrigger;
}

/** 尚未巡检时的稳定基线：接口始终给出五态字段，而不是省略。 */
export function emptyMcpSnapshot(agentId: string): McpPatrolSnapshot {
  return {
    agentId,
    state: 'unverified',
    reason: 'no_client_evidence',
    summary: '尚未巡检',
    detail: null,
    checkedAt: null,
    evidenceAt: null,
    evidenceSource: 'none',
    toolCount: null,
    clientPlatform: null,
    clientVersion: null,
    clientTools: [],
    keyToolsMissing: [],
    evidenceChannel: null,
    suggestedAction: 'retry',
    nextRetryAt: null,
    attempts: 0,
    trigger: 'manual',
  };
}

export interface PublicMcpHealth {
  state: McpPatrolState;
  reason: McpPatrolReason;
  summary: string;
  detail: string | null;
  checkedAt: string | null;
  evidenceAt: string | null;
  evidenceSource: McpEvidenceSource;
  toolCount: number | null;
  clientPlatform: string | null;
  clientVersion: string | null;
  clientTools: string[];
  keyToolsMissing: string[];
  evidenceChannel: 'local' | 'remote' | null;
  suggestedAction: McpPatrolAction;
  nextRetryAt: string | null;
}

const SECRET_IN_TEXT: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]'],
  [/\b(authorization|cookie|set-cookie|x-daex-token)\s*[:=]\s*[^\s"',;]+/gi, '$1=[redacted]'],
  [/\bdaxe_(?:mcp|agent)_[A-Za-z0-9._~+/=-]+/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
];

/**
 * 证据正文来自客户端回报/网络错误，可能夹带请求头或凭据片段。
 * 对外输出和落库前统一脱敏，并限制长度；返回 null 表示没有可展示正文。
 */
export function redactMcpDetail(value: string | null | undefined, maxLength = 300): string | null {
  if (typeof value !== 'string') return null;
  let text = value;
  for (const [pattern, replacement] of SECRET_IN_TEXT) text = text.replace(pattern, replacement);
  text = text.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxLength) : null;
}

/** 对外投影：字段固定，不含令牌、请求头或会话正文。 */
export function publicMcpHealth(snapshot: McpPatrolSnapshot): PublicMcpHealth {
  return {
    state: snapshot.state,
    reason: snapshot.reason,
    summary: snapshot.summary,
    detail: redactMcpDetail(snapshot.detail),
    checkedAt: snapshot.checkedAt,
    evidenceAt: snapshot.evidenceAt,
    evidenceSource: snapshot.evidenceSource,
    toolCount: snapshot.toolCount,
    clientPlatform: snapshot.clientPlatform,
    clientVersion: snapshot.clientVersion,
    clientTools: [...snapshot.clientTools],
    keyToolsMissing: [...snapshot.keyToolsMissing],
    evidenceChannel: snapshot.evidenceChannel,
    suggestedAction: snapshot.suggestedAction,
    nextRetryAt: snapshot.nextRetryAt,
  };
}

/** 受管配置的只读视图；`token` 只在服务内部使用，绝不进入快照。 */
export interface McpConfigEvidence {
  supported: boolean;
  present: boolean;
  matchesEndpoint: boolean;
  disabled: boolean;
  path: string | null;
  endpoint: string | null;
  hasToken: boolean;
  token?: string | null;
}

export type McpCredentialState = 'ok' | 'missing' | 'revoked' | 'expired' | 'invalid' | 'scope_denied' | 'unknown';

export interface McpCredentialEvidence {
  state: McpCredentialState;
  /** 当前本机凭据最近一次通过鉴权并成功执行工具的时间，不含巡检握手。 */
  lastToolCallAt?: string | null;
  detail?: string | null;
  /** M03：凭据到期时间（ISO）；只有 `state=ok` 时用于提前续期。 */
  expiresAt?: string | null;
}

export type McpHandshakeFailure = 'timeout' | 'auth' | 'protocol' | 'tools_missing';

export interface McpHandshakeEvidence {
  ok: boolean;
  tools: readonly string[];
  failure?: McpHandshakeFailure;
  detail?: string | null;
  at: string;
}

export interface McpClientEvidence {
  state: 'ready' | 'error' | 'unavailable' | 'configured' | 'unverified';
  at: string | null;
  toolCount?: number | null;
  detail?: string | null;
  /** M02：客户端身份、版本、工具清单与失败类别；缺失一律按未知处理。 */
  platform?: string | null;
  clientVersion?: string | null;
  tools?: readonly string[] | null;
  keyTools?: readonly string[] | null;
  failure?: string | null;
  sequence?: number | null;
  channel?: 'local' | 'remote' | null;
}

export interface DeriveMcpHealthInput {
  agentId: string;
  trigger: McpPatrolTrigger;
  now: Date;
  ttlMs: number;
  maxAttempts: number;
  retryBaseMs: number;
  repairTtlMs: number;
  attempts: number;
  enabled: boolean;
  exists?: boolean;
  deviceManaged?: boolean;
  /** 远程设备是否在线（租约有效）；仅设备托管时使用。 */
  deviceOnline?: boolean | null;
  supportedAdapter?: boolean;
  /** Agent 的 adapterType，用于识别 mcp__daxe__ 前缀。 */
  agentPlatform?: string | null;
  config?: McpConfigEvidence | null;
  credential?: McpCredentialEvidence | null;
  channel?: 'local' | 'remote' | null;
  handshake?: McpHandshakeEvidence | null;
  client?: McpClientEvidence | null;
  repair?: { at: string; note?: string | null } | null;
}

const MAX_BACKOFF_MS = 15 * 60_000;

function backoffMs(attempts: number, baseMs: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(baseMs * 2 ** exponent, MAX_BACKOFF_MS);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * 分层状态判定（纯函数，便于逐条验收）。
 * 顺序：修复中 → 停用/缺失/设备托管 → 配置 → 凭据 → 客户端回报 → 服务端握手。
 */
export function deriveMcpHealth(input: DeriveMcpHealthInput): McpPatrolSnapshot {
  const nowMs = input.now.getTime();
  const fresh = (at?: string | null): boolean => {
    if (!at) return false;
    const age = nowMs - Date.parse(at);
    return Number.isFinite(age) && age >= 0 && age < input.ttlMs;
  };
  const client = input.client ?? null;
  const clientFresh = Boolean(client && fresh(client.at));
  const agentPlatform = canonicalMcpPlatform(input.agentPlatform) ?? null;
  const platformCapability = agentPlatform ? mcpPlatformForAgent(agentPlatform) : null;
  const exhausted = input.attempts >= input.maxAttempts;
  const retryAt = iso(nowMs + backoffMs(Math.max(input.attempts, 1), input.retryBaseMs));
  const terminal = (
    state: McpPatrolState,
    reason: McpPatrolReason,
    summary: string,
    options: {
      detail?: string | null;
      action?: McpPatrolAction;
      evidenceSource?: McpEvidenceSource;
      evidenceAt?: string | null;
      toolCount?: number | null;
      clientPlatform?: string | null;
      clientVersion?: string | null;
      clientTools?: readonly string[];
      keyToolsMissing?: readonly string[];
      evidenceChannel?: 'local' | 'remote' | null;
      nextRetryAt?: string | null;
    } = {},
  ): McpPatrolSnapshot => ({
    agentId: input.agentId,
    state,
    reason,
    summary,
    detail: options.detail ?? null,
    checkedAt: iso(nowMs),
    evidenceAt: options.evidenceAt ?? null,
    evidenceSource: options.evidenceSource ?? 'none',
    toolCount: options.toolCount ?? null,
    clientPlatform: options.clientPlatform ?? null,
    clientVersion: options.clientVersion ?? null,
    clientTools: [...(options.clientTools ?? [])],
    keyToolsMissing: [...(options.keyToolsMissing ?? [])],
    evidenceChannel: options.evidenceChannel ?? null,
    suggestedAction: options.action ?? 'none',
    nextRetryAt: options.nextRetryAt ?? null,
    attempts: input.attempts,
    trigger: input.trigger,
  });

  /**
   * M02：处理显式客户端回报。这里同时核对平台、版本、
   * 工具前缀与关键工具；任何一项缺失都只降级，不靠固定工具数阈值。
   */
  const clientSnapshot = (channel: 'local' | 'remote'): McpPatrolSnapshot => {
    const evidence = client!;
    const reportedPlatform = canonicalMcpPlatform(evidence.platform) ?? agentPlatform;
    const evidenceCapability = reportedPlatform
      ? mcpPlatformForAgent(reportedPlatform)
      : platformCapability;
    const platformKeyTools = evidenceCapability?.keyTools ?? [];
    // 客户端可按自身授权范围声明“实际应具备”的关键工具，但不能扩到平台默认集合之外。
    const declaredKeyTools = (evidence.keyTools ?? []).filter((key) => platformKeyTools.includes(key));
    const expectedKeyTools = declaredKeyTools.length > 0 ? declaredKeyTools : platformKeyTools;
    const classification =
      reportedPlatform && evidence.tools?.length
        ? classifyPlatformTools(reportedPlatform, evidence.tools, expectedKeyTools)
        : null;
    const toolCount =
      evidence.toolCount ??
      classification?.tools.length ??
      (evidence.state === 'ready' ? input.handshake?.tools.length ?? null : null);
    const clientFields = {
      clientPlatform: reportedPlatform,
      clientVersion: evidence.clientVersion ?? null,
      clientTools: classification?.tools ?? [...(evidence.tools ?? [])],
      keyToolsMissing: classification?.keyToolsMissing ?? [],
      evidenceChannel: channel,
      evidenceSource: 'client_report' as const,
      evidenceAt: evidence.at,
      toolCount,
    };

    // 上传的平台与 Agent 平台不一致时，不能把别家客户端的工具算到它头上。
    if (
      evidence.platform &&
      (!canonicalMcpPlatform(evidence.platform) ||
        (agentPlatform && reportedPlatform !== agentPlatform))
    ) {
      return terminal('unverified', 'tool_scope_mismatch', '客户端回报的平台与智能体类型不一致', {
        ...clientFields,
        detail: `回报 ${evidence.platform}，智能体是 ${input.agentPlatform ?? agentPlatform}`,
        action: 'reload_client',
        nextRetryAt: retryAt,
      });
    }

    const failure = evidence.failure ?? null;
    if (failure === 'auth') {
      return terminal('failed', 'auth_failed', '客户端报告 MCP 鉴权失败', {
        ...clientFields,
        detail: evidence.detail ?? null,
        action: 'reauthorize',
      });
    }
    if (failure === 'timeout') {
      return terminal(
        'failed',
        'timeout',
        exhausted ? '客户端持续报告 MCP 超时，已到重试上限' : '客户端报告 MCP 超时',
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'retry',
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    if (failure === 'protocol') {
      return terminal('failed', 'protocol_error', '客户端报告 MCP 协议错误', {
        ...clientFields,
        detail: evidence.detail ?? null,
        action: 'retry',
        nextRetryAt: exhausted ? null : retryAt,
      });
    }
    if (failure === 'client_unavailable') {
      return terminal(
        'failed',
        'client_unavailable',
        exhausted ? '客户端重试耗尽仍无法连接 MCP 服务' : '客户端无法连接 MCP 服务',
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'retry',
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    if (failure === 'tools_missing') {
      return terminal(
        'awaiting_reload',
        'tools_missing',
        '客户端报告 Daxe 工具为空，需要重新加载 MCP',
        {
          ...clientFields,
          toolCount: 0,
          detail: evidence.detail ?? null,
          action: 'reload_client',
          nextRetryAt: retryAt,
        },
      );
    }
    if (failure === 'version_unsupported') {
      return terminal(
        'unverified',
        'client_version_unsupported',
        '客户端版本过旧或未带版本，不能证明工具可用',
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'reload_client',
          nextRetryAt: retryAt,
        },
      );
    }
    if (failure === 'stale') {
      return terminal('unverified', 'stale_client_evidence', '客户端证据已过期或乱序', {
        ...clientFields,
        detail: evidence.detail ?? null,
        action: 'reload_client',
        nextRetryAt: retryAt,
      });
    }
    if (failure && failure !== 'other') {
      return terminal('failed', 'client_error', '客户端报告 MCP 工具不可用', {
        ...clientFields,
        detail: evidence.detail ?? null,
        action: 'reload_client',
        nextRetryAt: retryAt,
      });
    }

    if (evidence.state === 'ready') {
      // 远程回报必须带客户端版本；旧版/缺字段上报只能停在“尚未验证”。
      if (channel === 'remote' && !evidence.clientVersion) {
        return terminal(
          'unverified',
          'client_version_unsupported',
          '远程回报缺少客户端版本，按旧版证据处理',
          {
            ...clientFields,
            detail: evidence.detail ?? '请在远程设备升级并重新上报版本、检查时间和工具清单',
            action: 'reload_client',
            nextRetryAt: retryAt,
          },
        );
      }
      if (toolCount == null) {
        return terminal(
          'unverified',
          'client_configured',
          '客户端只报告可用，没有工具数量或清单',
          {
            ...clientFields,
            detail: evidence.detail ?? '请让客户端回报 toolCount 或 tools（含关键工具）',
            action: 'reload_client',
            nextRetryAt: retryAt,
          },
        );
      }
      if (toolCount === 0) {
        return terminal(
          'awaiting_reload',
          'tools_missing',
          '客户端报告工具集为空，可能需要重新加载 MCP',
          {
            ...clientFields,
            toolCount: 0,
            detail: evidence.detail ?? '请确认客户端已加载 Daxe MCP 服务',
            action: 'reload_client',
            nextRetryAt: retryAt,
          },
        );
      }
      if (classification) {
        if (!classification.belongsToDaxe) {
          return terminal(
            'unverified',
            'tool_scope_mismatch',
            '客户端工具清单里没有可识别的 Daxe 工具',
            {
              ...clientFields,
              detail: `已回报 ${classification.tools.length} 个工具，但没有 ${evidenceCapability?.toolPrefixes.join(' / ') ?? 'mcp__daxe__'} 前缀或关键工具`,
              action: 'reload_client',
              nextRetryAt: retryAt,
            },
          );
        }
        if (classification.keyToolsMissing.length > 0) {
          return terminal(
            'awaiting_reload',
            'key_tools_missing',
            '客户端缺少应有的关键 Daxe 工具',
            {
              ...clientFields,
              detail: `缺少：${classification.keyToolsMissing.slice(0, 5).join('、')}。工具总数只作故障样本，不作为通过阈值。`,
              action: 'reload_client',
              nextRetryAt: retryAt,
            },
          );
        }
      }
      return terminal(
        'healthy',
        'ok',
        toolCount == null ? '客户端回报工具可用' : `客户端回报 ${toolCount} 个工具可用`,
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'none',
        },
      );
    }
    if (evidence.state === 'error') {
      return terminal(
        'failed',
        'client_error',
        exhausted ? '客户端持续报告 MCP 工具不可用' : '客户端报告 MCP 工具不可用',
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'reload_client',
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    if (evidence.state === 'unavailable') {
      return terminal(
        'failed',
        'client_unavailable',
        exhausted ? '客户端重试耗尽仍无法连接 MCP 服务' : '客户端无法连接 MCP 服务',
        {
          ...clientFields,
          detail: evidence.detail ?? null,
          action: 'retry',
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    return terminal(
      'awaiting_reload',
      'client_configured',
      '客户端已配置但未回报工具，可能需要重载',
      {
        ...clientFields,
        detail: evidence.detail ?? null,
        action: 'reload_client',
        nextRetryAt: retryAt,
      },
    );
  };

  // 1. 修复中：显式登记过恢复操作，且有重试预算。普通会话不受影响。
  if (input.repair) {
    const startedMs = Date.parse(input.repair.at);
    if (Number.isFinite(startedMs) && nowMs - startedMs < input.repairTtlMs) {
      return terminal('repairing', 'repairing', '自动修复中，等待下一次复查', {
        detail: input.repair.note ?? null,
        action: 'wait',
        evidenceSource: 'none',
        evidenceAt: input.repair.at,
        nextRetryAt: iso(startedMs + input.repairTtlMs),
      });
    }
  }

  // 2. 停用 / 删除 / 设备托管：不再由本机巡检。
  if (input.exists === false) {
    return terminal('unverified', 'agent_missing', '智能体已删除，停止巡检', { action: 'none' });
  }
  if (!input.enabled) {
    return terminal('unverified', 'disabled', '智能体已停用，停止巡检', { action: 'enable_agent' });
  }
  if (input.deviceManaged) {
    // 设备断线/租约过期时，上次的工具证据立即失效，不能继续显示正常。
    if (input.deviceOnline === false) {
      return terminal('failed', 'device_offline', '远程设备已断线，不能沿用上次工具证据', {
        detail: '设备租约过期或隧道断开；本机不直接修改远端文件，等待设备重新上线回报',
        action: 'retry',
        evidenceSource: client ? 'client_report' : 'none',
        evidenceAt: client?.at ?? null,
        toolCount: client?.toolCount ?? null,
        clientPlatform: canonicalMcpPlatform(client?.platform) ?? agentPlatform,
        clientVersion: client?.clientVersion ?? null,
        clientTools: [...(client?.tools ?? [])],
        evidenceChannel: 'remote',
        nextRetryAt: retryAt,
      });
    }
    if (clientFresh && client) return clientSnapshot('remote');
    if (input.deviceOnline === null || input.deviceOnline === undefined) {
      return terminal('unverified', 'device_managed', '由远程设备回报工具可见性，等待客户端证据', {
        action: 'reload_client',
        detail: '本机不能代替远程设备发起 MCP 请求',
        evidenceSource: client ? 'client_report' : 'none',
        evidenceAt: client?.at ?? null,
        toolCount: client?.toolCount ?? null,
        evidenceChannel: 'remote',
        nextRetryAt: retryAt,
      });
    }
    return terminal(
      'unverified',
      client ? 'stale_client_evidence' : 'no_client_evidence',
      client ? '远程设备上次回报的工具证据已过期' : '等待远程设备回报工具可见性',
      {
        detail: '本机不直接修改远端文件；请在远程设备升级并重新上报版本、检查时间和工具清单',
        action: 'reload_client',
        evidenceSource: client ? 'client_report' : 'none',
        evidenceAt: client?.at ?? null,
        toolCount: client?.toolCount ?? null,
        evidenceChannel: 'remote',
        nextRetryAt: retryAt,
      },
    );
  }
  if (input.supportedAdapter === false) {
    return terminal('unverified', 'unsupported_adapter', '该平台由客户端自行管理 MCP', {
      action: 'none',
    });
  }

  // 3. 受管配置：不存在 / 地址不符 / 已停用，都是明确失败，不能被“端口可达”掩盖。
  const config = input.config ?? null;
  if (config?.supported) {
    if (config.disabled) {
      return terminal('failed', 'config_disabled', '客户端配置里 Daxe MCP 已停用', {
        detail: config.path,
        action: 'repair_config',
        evidenceSource: 'config',
        evidenceAt: iso(nowMs),
      });
    }
    if (!config.present) {
      return terminal('failed', 'config_missing', '未找到客户端的 Daxe MCP 配置', {
        detail: config.path,
        action: 'repair_config',
        evidenceSource: 'config',
        evidenceAt: iso(nowMs),
      });
    }
    if (!config.matchesEndpoint) {
      return terminal('failed', 'config_mismatch', '客户端 MCP 地址与当前服务不一致', {
        detail: `${config.endpoint ?? '未知'} ≠ ${input.channel === 'remote' ? '公网入口' : '本机入口'}`,
        action: 'repair_config',
        evidenceSource: 'config',
        evidenceAt: iso(nowMs),
      });
    }
  }

  // 4. 凭据：有效期、撤销与授权范围各自独立判定。
  const credential = input.credential ?? null;
  if (credential?.state === 'revoked') {
    return terminal('failed', 'credential_revoked', 'MCP 凭据已撤销，需要重新授权', {
      detail: credential.detail ?? null,
      action: 'reauthorize',
      evidenceSource: 'config',
      evidenceAt: iso(nowMs),
    });
  }
  if (credential?.state === 'expired' || credential?.state === 'invalid') {
    return terminal('failed', 'credential_expired', 'MCP 凭据无效或已过期，需要重新授权', {
      detail: credential.detail ?? null,
      action: 'reauthorize',
      evidenceSource: 'config',
      evidenceAt: iso(nowMs),
    });
  }
  if (credential?.state === 'scope_denied') {
    return terminal('failed', 'scope_denied', 'MCP 凭据缺少该团队的授权范围', {
      detail: credential.detail ?? null,
      action: 'reauthorize',
      evidenceSource: 'config',
      evidenceAt: iso(nowMs),
    });
  }
  if (credential?.state === 'missing') {
    return terminal('unverified', 'credential_missing', '尚未找到可用于握手的 MCP 凭据', {
      detail: credential.detail ?? null,
      action: 'reload_client',
      evidenceSource: config?.supported ? 'config' : 'none',
      evidenceAt: config?.supported ? iso(nowMs) : null,
    });
  }
  // 凭据解析器未注入时不能把“未知”当成通过。
  if (!credential || credential.state === 'unknown') {
    return terminal('unverified', 'no_client_evidence', '尚未核对 MCP 凭据，等待下一次巡检', {
      action: 'retry',
      nextRetryAt: retryAt,
    });
  }

  // 5. 优先使用显式回报，尤其不能用单次调用掩盖缺少关键工具的诊断。
  if (clientFresh && client) return clientSnapshot('local');

  // 6. 服务端握手：只证明“入口 + 凭据 + 工具注册表”在这台机器上可用，不代表客户端已加载。
  const handshake = input.handshake ?? null;
  if (handshake) {
    if (handshake.ok && credential.state === 'ok' && fresh(credential.lastToolCallAt)) {
      return terminal('healthy', 'ok', '本机 MCP 握手通过，已验证实际工具调用', {
        evidenceSource: 'tool_call',
        evidenceAt: credential.lastToolCallAt,
        evidenceChannel: 'local',
        clientPlatform: agentPlatform,
        detail: '当前连接凭据已有成功调用记录，客户端完整工具数量未知',
        action: 'none',
      });
    }
    if (handshake.failure === 'auth') {
      return terminal('failed', 'auth_failed', 'MCP 握手被拒绝，凭据未通过鉴权', {
        detail: handshake.detail ?? null,
        action: 'reauthorize',
        evidenceSource: 'server_handshake',
        evidenceAt: handshake.at,
      });
    }
    if (handshake.failure === 'timeout') {
      return terminal(
        'failed',
        'timeout',
        exhausted ? 'MCP 握手连续超时，已到重试上限' : 'MCP 握手超时，慢客户端未在时限内响应',
        {
          detail: handshake.detail ?? null,
          action: 'retry',
          evidenceSource: 'server_handshake',
          evidenceAt: handshake.at,
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    if (handshake.failure === 'protocol') {
      return terminal(
        'failed',
        'protocol_error',
        exhausted ? 'MCP 协议错误，已到重试上限' : 'MCP 协议错误，握手或工具发现未完成',
        {
          detail: handshake.detail ?? null,
          action: 'retry',
          evidenceSource: 'server_handshake',
          evidenceAt: handshake.at,
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    if (handshake.failure === 'tools_missing') {
      return terminal(
        'failed',
        'tools_missing',
        exhausted ? '握手通过但仍缺少必需工具，已到重试上限' : '握手通过但缺少必需工具',
        {
          detail: handshake.detail ?? null,
          action: 'retry',
          evidenceSource: 'server_handshake',
          evidenceAt: handshake.at,
          // 空工具集是可信观测到的 0，不是未知。
          toolCount: handshake.tools.length,
          nextRetryAt: exhausted ? null : retryAt,
        },
      );
    }
    return terminal(
      'unverified',
      client ? 'stale_client_evidence' : 'no_client_evidence',
      `服务端自测通过（${handshake.tools.length} 个工具），等待客户端回报`,
      {
        detail: '服务端自测不能代替客户端工具可见性',
        action: 'reload_client',
        evidenceSource: 'server_handshake',
        evidenceAt: handshake.at,
        toolCount: handshake.tools.length,
        nextRetryAt: retryAt,
      },
    );
  }

  return terminal(
    'unverified',
    client ? 'stale_client_evidence' : 'no_client_evidence',
    client ? '上次客户端证据已过期' : '尚无客户端工具证据',
    {
      detail: client?.detail ?? null,
      action: 'reload_client',
      evidenceSource: client ? 'client_report' : 'none',
      evidenceAt: client?.at ?? null,
      toolCount: client?.toolCount ?? null,
      nextRetryAt: retryAt,
    },
  );
}

// ---------------------------------------------------------------------------
// 受管配置只读解析：与 app.ts 写入侧使用同一组路径，但不写任何文件。
// ---------------------------------------------------------------------------

const MANAGED_ADAPTERS = new Set(['antigravity', 'claude', 'gemini', 'codex', 'dsh', 'grok', 'trae']);
const BLOCK_BEGIN = '# BEGIN Daxe MCP (managed)';
const BLOCK_END = '# END Daxe MCP (managed)';

export function isManagedMcpAdapter(adapterType: string): boolean {
  return MANAGED_ADAPTERS.has(adapterType);
}

/**
 * M03：Daxe 受管配置的候选路径。恢复服务只备份/回滚这些文件，
 * 不触碰同目录下用户自己的 MCP 配置。
 */
export function managedMcpConfigPaths(
  adapterType: string,
  env: Record<string, string | undefined> = process.env,
  workspace?: string | null,
): string[] {
  return configCandidates(adapterType, env, workspace)?.paths ?? [];
}

function configCandidates(
  adapterType: string,
  env: Record<string, string | undefined>,
  workspace?: string | null,
): {
  kind: 'json' | 'block';
  paths: string[];
  urlField: 'url' | 'serverUrl';
} | null {
  const home = homedir();
  switch (adapterType) {
    case 'antigravity':
      return {
        kind: 'json',
        paths: [join(home, '.gemini', 'antigravity', 'mcp_config.json'), join(home, '.gemini', 'config', 'mcp_config.json')],
        urlField: 'serverUrl',
      };
    case 'claude':
      return { kind: 'json', paths: [join(home, '.claude.json')], urlField: 'url' };
    case 'gemini':
      return { kind: 'json', paths: [join(env['GEMINI_CLI_HOME'] || home, '.gemini', 'settings.json')], urlField: 'url' };
    case 'codex':
      return { kind: 'block', paths: [join(env['CODEX_HOME'] || join(home, '.codex'), 'config.toml')], urlField: 'url' };
    case 'dsh':
      return {
        kind: 'block',
        paths: [join(env['DSH_HOME'] || join(home, '.dsh'), 'profiles', 'desktop', 'cordis.patch.yml')],
        urlField: 'url',
      };
    case 'grok':
      return {
        kind: 'block',
        paths: [join(env['GROK_HOME'] || join(home, '.grok'), 'config.toml')],
        urlField: 'url',
      };
    case 'trae': {
      // TAN-11242：Trae CLI 2.0 / IDE 都会读取项目根目录的 .trae/mcp.json。
      // 该文件依赖智能体的工作区，因此由调用方把已解析的 workspace/cwd 传进来；
      // 同时把用户级 ~/.trae/mcp.json 作为只读候选，兼容手工全局配置。
      const paths: string[] = [];
      const root = workspace?.trim() || env['TRAE_WORKSPACE']?.trim();
      if (root) paths.push(join(root, '.trae', 'mcp.json'));
      const homePath = join(env['TRAE_HOME']?.trim() || join(home, '.trae'), 'mcp.json');
      if (!paths.includes(homePath)) paths.push(homePath);
      return { kind: 'json', paths, urlField: 'url' };
    }
    default:
      return null;
  }
}

function parseManagedBlock(raw: string): { endpoint: string | null; token: string | null; disabled: boolean } {
  const begin = raw.indexOf(BLOCK_BEGIN);
  const end = raw.indexOf(BLOCK_END);
  const block = begin >= 0 && end > begin ? raw.slice(begin, end) : '';
  const token = /Bearer\s+([^\s"']{8,})/.exec(block)?.[1] ?? null;
  const endpoint = /url\s*[:=]\s*"([^"]+)"/.exec(block)?.[1] ?? null;
  const disabled = /^\s*(?:enabled\s*=\s*false|disabled\s*:\s*true)\b/m.test(block);
  return { endpoint, token, disabled };
}

export function readManagedMcpConfig(
  adapterType: string,
  options: {
    env?: Record<string, string | undefined>;
    expectedEndpoint?: string | null;
    workspace?: string | null;
  } = {},
): McpConfigEvidence {
  const candidates = configCandidates(adapterType, options.env ?? {}, options.workspace);
  if (!candidates) {
    return { supported: false, present: false, matchesEndpoint: false, disabled: false, path: null, endpoint: null, hasToken: false };
  }
  let firstPath: string | null = null;
  for (const path of candidates.paths) {
    firstPath ??= path;
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, 'utf8');
      if (candidates.kind === 'json') {
        const parsed = JSON.parse(raw) as { mcpServers?: Record<string, Record<string, unknown>> };
        const entry = parsed.mcpServers?.['daxe'];
        if (!entry) continue;
        const headers = entry['headers'] as { Authorization?: unknown } | undefined;
        const auth = typeof headers?.Authorization === 'string' ? headers.Authorization : null;
        const token = auth?.startsWith('Bearer ') && auth.length > 15 ? auth.slice(7).trim() : null;
        const endpoint = typeof entry[candidates.urlField] === 'string' ? (entry[candidates.urlField] as string) : null;
        const disabled = entry['disabled'] === true || entry['enabled'] === false;
        return {
          supported: true,
          present: true,
          matchesEndpoint: Boolean(options.expectedEndpoint && endpoint === options.expectedEndpoint),
          disabled,
          path,
          endpoint,
          hasToken: Boolean(token),
          token,
        };
      }
      if (!raw.includes(BLOCK_BEGIN)) continue;
      const parsed = parseManagedBlock(raw);
      return {
        supported: true,
        present: true,
        matchesEndpoint: Boolean(options.expectedEndpoint && parsed.endpoint === options.expectedEndpoint),
        disabled: parsed.disabled,
        path,
        endpoint: parsed.endpoint,
        hasToken: Boolean(parsed.token),
        token: parsed.token,
      };
    } catch {
      // 解析失败按“未配置”处理，交给修复动作；不把文件内容写进日志。
      return {
        supported: true,
        present: false,
        matchesEndpoint: false,
        disabled: false,
        path,
        endpoint: null,
        hasToken: false,
      };
    }
  }
  return {
    supported: true,
    present: false,
    matchesEndpoint: false,
    disabled: false,
    path: firstPath,
    endpoint: null,
    hasToken: false,
  };
}

// ---------------------------------------------------------------------------
// 默认握手：只读三件套，不调用任何业务工具。
// ---------------------------------------------------------------------------

export interface McpHandshakeRequest {
  agentId: string;
  endpoint: string;
  token: string;
  timeoutMs: number;
  expectedTools: readonly string[];
  signal?: AbortSignal;
}

type JsonRpcPayload = { result?: unknown; error?: { code?: number; message?: string } };

/**
 * initialize → notifications/initialized → tools/list。
 * 只发送无副作用的协议方法；任何工具调用都不会出现在巡检路径里。
 */
export async function handshakeMcpEndpoint(request: McpHandshakeRequest): Promise<McpHandshakeEvidence> {
  const at = new Date().toISOString();
  const deadline = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([deadline, request.signal]) : deadline;
  const call = async (body: Record<string, unknown>): Promise<{ status: number; text: string }> => {
    const response = await fetch(request.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${request.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    });
    return { status: response.status, text: await response.text() };
  };
  const parse = (text: string): JsonRpcPayload | undefined => {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed) as JsonRpcPayload;
    } catch {
      const event = trimmed.split('\n').find((line) => line.startsWith('data: '));
      if (!event) return undefined;
      try {
        return JSON.parse(event.slice(6)) as JsonRpcPayload;
      } catch {
        return undefined;
      }
    }
  };
  try {
    const init = await call({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'daxe-mcp-patrol', version: '1.0.0' } },
    });
    if (init.status === 401 || init.status === 403) {
      return { ok: false, tools: [], failure: 'auth', detail: `initialize 鉴权失败：HTTP ${init.status}`, at };
    }
    if (init.status >= 400) {
      return { ok: false, tools: [], failure: 'protocol', detail: `initialize 失败：HTTP ${init.status}`, at };
    }
    const initPayload = parse(init.text);
    if (initPayload?.error) {
      return { ok: false, tools: [], failure: 'protocol', detail: initPayload.error.message ?? 'initialize 返回协议错误', at };
    }
    // 通知没有响应体；部分实现直接返回 202/204。鉴权失败仍要暴露出来。
    const initialized = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (initialized.status === 401 || initialized.status === 403) {
      return { ok: false, tools: [], failure: 'auth', detail: `initialized 鉴权失败：HTTP ${initialized.status}`, at };
    }
    if (initialized.status >= 400 && initialized.status !== 405) {
      return { ok: false, tools: [], failure: 'protocol', detail: `initialized 失败：HTTP ${initialized.status}`, at };
    }
    const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    if (list.status === 401 || list.status === 403) {
      return { ok: false, tools: [], failure: 'auth', detail: `tools/list 鉴权失败：HTTP ${list.status}`, at };
    }
    if (list.status >= 400) {
      return { ok: false, tools: [], failure: 'protocol', detail: `tools/list 失败：HTTP ${list.status}`, at };
    }
    const payload = parse(list.text);
    if (payload?.error) {
      return { ok: false, tools: [], failure: 'protocol', detail: payload.error.message ?? 'tools/list 返回协议错误', at };
    }
    const result = payload?.result as { tools?: Array<{ name?: unknown }> } | undefined;
    const tools = (result?.tools ?? [])
      .map((tool) => tool?.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    const missing = request.expectedTools.filter((tool) => !tools.includes(tool));
    if (tools.length === 0 || missing.length > 0) {
      return {
        ok: false,
        tools,
        failure: 'tools_missing',
        detail: tools.length === 0 ? 'tools/list 返回空工具集' : `缺少必需工具：${missing.slice(0, 5).join('、')}`,
        at,
      };
    }
    return { ok: true, tools, at };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError' || request.signal?.aborted) {
      return { ok: false, tools: [], failure: 'timeout', detail: `握手超时（${request.timeoutMs}ms）`, at };
    }
    return {
      ok: false,
      tools: [],
      failure: 'protocol',
      detail: error instanceof Error ? error.message.slice(0, 200) : '握手失败',
      at,
    };
  }
}

// ---------------------------------------------------------------------------
// 巡检服务：去重、限流、退避、启停。
// ---------------------------------------------------------------------------

export interface McpPatrolAgentRow {
  id: string;
  adapterType: string;
  /** Grok/Trae 的运行 adapterType 是 acp，但 MCP 能力/受管配置属于各自平台。 */
  platformId?: string | null;
  deviceId: string | null;
  enabled: boolean;
  teamId: string | null;
  ownerUserId: string | null;
  scope: string;
  version: number;
  /** Trae 的受管配置位于工作区 `.trae/mcp.json`，需要按工作目录读取。 */
  cwd?: string | null;
  /** 仅用于识别 `runtime.mcpChannel === 'none'` 的显式关闭。 */
  adapterConfig?: string | null;
}

export interface McpPatrolLogger {
  debug(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
}

export interface McpPatrolOptions {
  db: () => DbHandle;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  log?: McpPatrolLogger;
  intervalMs?: number;
  ttlMs?: number;
  maxConcurrency?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  repairTtlMs?: number;
  timeoutMs?: number;
  expectedTools?: readonly string[];
  /** 期望的本机 MCP 入口；配置地址必须与它一致。 */
  expectedEndpoint?: () => string | null;
  readConfig?: (adapterType: string, agent?: McpPatrolAgentRow) => McpConfigEvidence;
  /** 凭据校验必须能看到智能体归属，才能核对团队/账号授权范围。 */
  resolveCredential?: (token: string, agent: McpPatrolAgentRow) => McpCredentialEvidence;
  probe?: (request: McpHandshakeRequest) => Promise<McpHandshakeEvidence>;
  /** 巡检适用的适配器；默认与受管写入侧一致。 */
  adapters?: readonly string[];
  /**
   * M03：凭据有效时按需提前续期。钩子必须保持原团队/工具范围，只改有效期；
   * 抛错或返回 null 时巡检继续用旧凭据，不把失败当成已续期。
   */
  renewCredential?: (request: {
    agent: McpPatrolAgentRow;
    token: string;
    expiresAt: string | null;
  }) => { renewed: boolean; expiresAt?: string | null; detail?: string | null } | null;
  /**
   * M03：巡检发现可恢复故障时的自动恢复入口。只登记一次限次修复，
   * 不在这里等待写文件/握手；停用、撤销、远程断线等终止原因由调用方过滤。
   */
  autoRecover?: (snapshot: McpPatrolSnapshot) => void;
}

export interface McpRemoteEvidence {
  /** 设备行在线且租约未过期；两者缺一都不能沿用工具证据。 */
  deviceOnline: boolean;
  client: McpClientEvidence | null;
}

const DEFAULT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 30_000;
const DEFAULT_REPAIR_TTL_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 4_000;
/** 巡检必须确认工具注册表里确有核心工具，不能以“有响应”代替“有工具”。 */
export const DEFAULT_REQUIRED_MCP_TOOLS = ['get_workspace_info', 'search_issues', 'list_agents'] as const;

interface QueuedTask {
  start: () => void;
  cancel: (error: Error) => void;
}

export class McpPatrolService {
  private readonly options: McpPatrolOptions;
  private readonly snapshots = new Map<string, McpPatrolSnapshot>();
  private readonly inflight = new Map<string, Promise<McpPatrolSnapshot>>();
  private readonly attempts = new Map<string, number>();
  private readonly repairs = new Map<string, { at: string; note: string | null }>();
  private readonly queue: QueuedTask[] = [];
  private active = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private ticking = false;
  private readonly abort = new AbortController();

  constructor(options: McpPatrolOptions) {
    this.options = options;
  }

  get intervalMs(): number {
    return this.options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** 当前是否有巡检在队列/执行中（测试与排障用）。 */
  get pending(): number {
    return this.inflight.size;
  }

  get inFlight(): number {
    return this.active;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.tick('interval'); }, this.intervalMs);
    this.timer.unref?.();
    // 启动不等待：下一拍再扫，避免监听钩子里堆慢客户端。
    setImmediate(() => { void this.tick('startup'); });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.abort.abort();
    const queued = this.queue.splice(0, this.queue.length);
    for (const task of queued) task.cancel(new Error('MCP 巡检已停止'));
  }

  /** 手动/事件触发的单智能体检查；同智能体并发只跑一次，其余请求复用同一 Promise。 */
  check(agentId: string, trigger: McpPatrolTrigger = 'manual'): Promise<McpPatrolSnapshot> {
    const existing = this.inflight.get(agentId);
    if (existing) return existing;
    const run = this.enqueue(() => this.run(agentId, trigger)).finally(() => {
      this.inflight.delete(agentId);
    });
    this.inflight.set(agentId, run);
    return run;
  }

  /**
   * M02：客户端证据刚落库时，不能复用“写库前就已开始”的在途检查；
   * 先等它结束，再基于新证据检查一次。
   */
  async checkAfterReport(agentId: string): Promise<McpPatrolSnapshot> {
    const existing = this.inflight.get(agentId);
    if (existing) await existing.catch(() => undefined);
    return this.check(agentId, 'report');
  }

  checkMany(agentIds: Iterable<string>, trigger: McpPatrolTrigger = 'manual'): Promise<McpPatrolSnapshot[]> {
    const ids = [...new Set(agentIds)];
    return Promise.all(ids.map((id) => this.check(id, trigger)));
  }

  /** 定时/启动扫描：启用中的本机与远程智能体都刷新，远程只读设备证据。 */
  async tick(trigger: McpPatrolTrigger = 'interval'): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      const rows = this.listPatrolAgents();
      // 停用/删除后不再保留旧结论，避免“绿色”残留。
      const active = new Set(rows.map((row) => row.id));
      for (const agentId of [...this.snapshots.keys()]) {
        if (!active.has(agentId)) this.forget(agentId);
      }
      await this.checkMany(rows.map((row) => row.id), trigger);
    } catch (error) {
      this.options.log?.warn('MCP 巡检扫描失败', { err: error instanceof Error ? error.message : String(error) });
    } finally {
      this.ticking = false;
    }
  }

  snapshot(agentId: string): McpPatrolSnapshot | undefined {
    return this.snapshots.get(agentId);
  }

  list(): McpPatrolSnapshot[] {
    return [...this.snapshots.values()];
  }

  forget(agentId: string): void {
    this.snapshots.delete(agentId);
    this.attempts.delete(agentId);
    this.repairs.delete(agentId);
  }

  /** M03：登记一次修复，状态在 TTL 内显示“自动修复中”。 */
  markRepairing(agentId: string, note: string | null = null): McpPatrolSnapshot | undefined {
    this.repairs.set(agentId, { at: this.now().toISOString(), note });
    const existing = this.snapshots.get(agentId);
    const next = deriveMcpHealth(this.deriveInput(agentId, {
      enabled: true,
      exists: true,
      attempts: this.attempts.get(agentId) ?? 0,
      trigger: 'repair',
      client: null,
      handshake: null,
      repair: this.repairs.get(agentId) ?? null,
      ...(existing
        ? {}
        : {
            config: null,
            credential: null,
          }),
    }));
    this.snapshots.set(agentId, next);
    return next;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private listPatrolAgents(): McpPatrolAgentRow[] {
    // M02：远程 Worker 也要在定时扫描里刷新，但只读设备通道回报，不在本机握手。
    const adapters = this.options.adapters ?? [...MANAGED_ADAPTERS, 'external'];
    const placeholders = adapters.map(() => '?').join(',');
    const acpPlatforms = ['grok', 'trae'].filter((platform) => adapters.includes(platform));
    const acpPlatformSql = acpPlatforms.length
      ? ` OR (adapter_type = 'acp' AND platform_id IN (${acpPlatforms.map(() => '?').join(',')}))`
      : '';
    try {
      const rows = this.options.db().sqlite.prepare(
        `SELECT id, adapter_type AS adapterType, platform_id AS platformId, device_id AS deviceId, enabled,
                team_id AS teamId, owner_user_id AS ownerUserId, scope, version, cwd,
                adapter_config AS adapterConfig
           FROM agents WHERE enabled = 1 AND (adapter_type IN (${placeholders})${acpPlatformSql})`,
      ).all(...adapters, ...acpPlatforms) as Array<Omit<McpPatrolAgentRow, 'enabled'> & { enabled: number | boolean }>;
      return rows.map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
    } catch {
      return [];
    }
  }

  private loadAgent(agentId: string): McpPatrolAgentRow | undefined {
    try {
      const row = this.options.db().sqlite.prepare(
        `SELECT id, adapter_type AS adapterType, platform_id AS platformId, device_id AS deviceId, enabled,
                team_id AS teamId, owner_user_id AS ownerUserId, scope, version, cwd,
                adapter_config AS adapterConfig
           FROM agents WHERE id = ?`,
      ).get(agentId) as (Omit<McpPatrolAgentRow, 'enabled'> & { enabled: number | boolean }) | undefined;
      return row ? { ...row, enabled: Boolean(row.enabled) } : undefined;
    } catch {
      return undefined;
    }
  }

  /** 显式关闭原生 MCP 通道（runtime.mcpChannel === 'none'）不参与巡检。 */
  private channelDisabled(adapterConfig?: string | null): boolean {
    if (!adapterConfig) return false;
    try {
      const parsed = JSON.parse(adapterConfig) as { runtime?: { mcpChannel?: unknown } };
      return parsed?.runtime?.mcpChannel === 'none';
    } catch {
      return false;
    }
  }

  /** 只读取该智能体在自身设备上的证据，避免远端连接替本机作证。 */
  private readClientEvidence(agentId: string, deviceId = ''): McpClientEvidence | null {
    try {
      const sqlite = this.options.db().sqlite;
      const event = sqlite.prepare(
        `SELECT e.detail AS detail, e.created_at AS at
           FROM agent_connection_events e JOIN agent_connections c ON c.id = e.connection_id
          WHERE c.agent_id = ? AND c.device_id = ? AND e.kind = 'mcp'
          ORDER BY e.created_at DESC LIMIT 1`,
      ).get(agentId, deviceId) as { detail: string; at: string } | undefined;
      const connection = sqlite.prepare(
        `SELECT mcp_state AS state, probed_at AS at FROM agent_connections
          WHERE agent_id = ? AND device_id = ? ORDER BY updated_at DESC LIMIT 1`,
      ).get(agentId, deviceId) as { state: string; at: string | null } | undefined;
      const fromEvent = (() => {
        if (!event) return null;
        try {
          const parsed = JSON.parse(event.detail) as {
            state?: unknown;
            detail?: unknown;
            toolCount?: unknown;
            tools?: unknown;
            platform?: unknown;
            clientVersion?: unknown;
            failure?: unknown;
            sequence?: unknown;
            checkedAt?: unknown;
          };
          const state = typeof parsed.state === 'string' ? parsed.state : '';
          if (!['ready', 'error', 'unavailable', 'configured', 'unverified'].includes(state)) return null;
          const checkedAt = typeof parsed.checkedAt === 'string' && Number.isFinite(Date.parse(parsed.checkedAt))
            ? parsed.checkedAt
            : event.at;
          const tools = Array.isArray(parsed.tools)
            ? parsed.tools.filter((item): item is string => typeof item === 'string').slice(0, 200)
            : null;
          return {
            state: state as McpClientEvidence['state'],
            at: checkedAt,
            detail: redactMcpDetail(typeof parsed.detail === 'string' ? parsed.detail : null),
            toolCount: Number.isInteger(parsed.toolCount) ? (parsed.toolCount as number) : null,
            platform: typeof parsed.platform === 'string' ? parsed.platform : null,
            clientVersion: typeof parsed.clientVersion === 'string' ? parsed.clientVersion : null,
            tools,
            failure: typeof parsed.failure === 'string' ? parsed.failure : null,
            sequence: Number.isInteger(parsed.sequence) ? (parsed.sequence as number) : null,
            channel: deviceId ? 'remote' : 'local',
          } satisfies McpClientEvidence;
        } catch {
          return null;
        }
      })();
      const fromConnection = connection?.at && ['ready', 'error', 'unavailable', 'configured', 'unverified']
        .includes(connection.state)
        ? {
            state: connection.state as McpClientEvidence['state'],
            at: connection.at,
            toolCount: null,
            channel: deviceId ? 'remote' : 'local',
          } satisfies McpClientEvidence
        : null;
      if (!fromEvent) return fromConnection;
      if (!fromConnection) return fromEvent;
      return Date.parse(fromEvent.at) >= Date.parse(fromConnection.at ?? '') ? fromEvent : fromConnection;
    } catch {
      return null;
    }
  }

  /**
   * M02：远程工具证据只从设备通道落库的 capability 表读取。
   * 设备离线、租约过期、旧 schema 或缺少检查时间时都不返回可判正常的客户端证据。
   */
  private readRemoteEvidence(agentId: string): McpRemoteEvidence | null {
    try {
      const nowMs = this.now().getTime();
      const row = this.options.db().sqlite.prepare(
        `SELECT c.mcp_state AS state, c.mcp_tool_count AS toolCount, c.mcp_tools_json AS toolsJson,
                c.mcp_client_version AS clientVersion, c.mcp_checked_at AS checkedAt,
                c.mcp_failure AS failure, c.mcp_sequence AS sequence,
                c.mcp_schema_version AS schemaVersion,
                d.status AS deviceStatus, l.state AS leaseState, l.expires_at AS leaseExpiresAt
           FROM agents a
           JOIN devices d ON d.id = a.device_id
           LEFT JOIN device_agent_capabilities c ON c.agent_id = a.id
           LEFT JOIN device_leases l ON l.device_id = a.device_id
          WHERE a.id = ?
          ORDER BY c.mcp_checked_at DESC
          LIMIT 1`,
      ).get(agentId) as {
        state: string | null;
        toolCount: number | null;
        toolsJson: string | null;
        clientVersion: string | null;
        checkedAt: string | null;
        failure: string | null;
        sequence: number | null;
        schemaVersion: number | null;
        deviceStatus: string | null;
        leaseState: string | null;
        leaseExpiresAt: string | null;
      } | undefined;
      if (!row) return null;
      const leaseFresh = row.leaseState === 'connected' &&
        Boolean(row.leaseExpiresAt && Date.parse(row.leaseExpiresAt) > nowMs);
      const deviceOnline = row.deviceStatus === 'online' && leaseFresh;
      if (!row.state || row.schemaVersion !== 1 || !row.checkedAt ||
          !Number.isFinite(Date.parse(row.checkedAt)) ||
          !['ready', 'error', 'unavailable', 'configured', 'unverified'].includes(row.state)) {
        return { deviceOnline, client: null };
      }
      let tools: string[] | null = null;
      if (row.toolsJson) {
        try {
          const parsed = JSON.parse(row.toolsJson) as unknown;
          if (Array.isArray(parsed)) {
            tools = parsed.filter((item): item is string => typeof item === 'string').slice(0, 200);
          }
        } catch {
          tools = null;
        }
      }
      return {
        deviceOnline,
        client: {
          state: row.state as McpClientEvidence['state'],
          at: row.checkedAt,
          toolCount: Number.isInteger(row.toolCount) ? row.toolCount : null,
          tools,
          clientVersion: row.clientVersion,
          failure: row.failure,
          sequence: Number.isInteger(row.sequence) ? row.sequence : null,
          channel: 'remote',
        },
      };
    } catch {
      // 旧库尚未迁移或表被清理：交给“尚未验证”，绝不推断正常。
      return null;
    }
  }

  /** 从配置里缓存的令牌反查身份：有效期/撤销/范围以 McpAuthService 为准。 */
  private credentialFor(config: McpConfigEvidence, agent: McpPatrolAgentRow): McpCredentialEvidence {
    if (!config.supported) return { state: 'unknown' };
    if (!config.hasToken || !config.token) return { state: 'missing', detail: '受管配置中没有 Daxe MCP 令牌' };
    if (!this.options.resolveCredential) return { state: 'unknown' };
    return this.options.resolveCredential(config.token, agent);
  }

  private deriveInput(agentId: string, extra: Partial<DeriveMcpHealthInput>): DeriveMcpHealthInput {
    return {
      agentId,
      trigger: 'manual',
      now: this.now(),
      ttlMs: this.options.ttlMs ?? DEFAULT_TTL_MS,
      maxAttempts: this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      retryBaseMs: this.options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      repairTtlMs: this.options.repairTtlMs ?? DEFAULT_REPAIR_TTL_MS,
      attempts: 0,
      enabled: true,
      ...extra,
    };
  }

  private async run(agentId: string, trigger: McpPatrolTrigger): Promise<McpPatrolSnapshot> {
    if (this.stopped) {
      return this.record(deriveMcpHealth(this.deriveInput(agentId, {
        trigger,
        enabled: true,
        attempts: this.attempts.get(agentId) ?? 0,
      })));
    }
    // 客户端新回报或实际复查可以结束一次修复；定时/手动检查仍尊重修复预算。
    if (trigger === 'report' || trigger === 'repair' || trigger === 'dispatch') this.repairs.delete(agentId);
    const row = this.loadAgent(agentId);
    const attempts = this.attempts.get(agentId) ?? 0;
    if (!row) {
      this.forget(agentId);
      // 已删除的智能体不保留快照，避免残留的“最近状态”被误读。
      return deriveMcpHealth(this.deriveInput(agentId, {
        trigger,
        enabled: false,
        exists: false,
        attempts,
      }));
    }
    const platform = row.platformId === 'grok' || row.platformId === 'trae'
      ? row.platformId
      : row.adapterType;
    const adapterSupported = isManagedMcpAdapter(platform) &&
      (this.options.adapters ? this.options.adapters.includes(platform) : true) &&
      !this.channelDisabled(row.adapterConfig);
    const deviceManaged = Boolean(row.deviceId) || row.scope !== 'local';
    const config = adapterSupported
      ? (this.options.readConfig?.(platform, row) ?? readManagedMcpConfig(platform, {
          env: this.options.env ?? process.env,
          expectedEndpoint: this.options.expectedEndpoint?.() ?? null,
          workspace: platform === 'trae'
            ? (row.cwd?.trim() || join(dirname(this.options.db().path), 'trae-chat'))
            : undefined,
        }))
      : null;
    let credential = config ? this.credentialFor(config, row) : null;
    // M03：有效凭据在到期前续期；续期失败保留旧失效时间，不改变授权范围。
    if (credential?.state === 'ok' && config?.token && this.options.renewCredential && !deviceManaged) {
      try {
        const renewed = this.options.renewCredential({
          agent: row,
          token: config.token,
          expiresAt: credential.expiresAt ?? null,
        });
        if (renewed?.renewed) {
          credential = {
            ...credential,
            ...(renewed.expiresAt === undefined ? {} : { expiresAt: renewed.expiresAt }),
            ...(renewed.detail === undefined ? {} : { detail: renewed.detail }),
          };
        }
      } catch {
        // 续期不属于巡检主路径：失败只保留旧凭据，等待人工重新授权。
      }
    }
    // M02：设备托管优先读设备通道落库的工具证据；旧连接事件只作兼容回退。
    const remote = deviceManaged ? this.readRemoteEvidence(agentId) : null;
    const client = deviceManaged
      ? (remote?.client ?? this.readClientEvidence(agentId, row.deviceId ?? ''))
      : this.readClientEvidence(agentId, '');
    const canProbe = Boolean(
      !this.stopped && row.enabled && !deviceManaged && config?.supported && config.present && !config.disabled &&
      config.matchesEndpoint && credential?.state === 'ok' && config.token,
    );
    let handshake: McpHandshakeEvidence | null = null;
    if (canProbe && config?.token) {
      const probe = this.options.probe ?? handshakeMcpEndpoint;
      const expectedEndpoint = this.options.expectedEndpoint?.() ?? null;
      handshake = await probe({
        agentId,
        endpoint: expectedEndpoint ?? config.endpoint ?? '',
        token: config.token,
        timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        expectedTools: this.options.expectedTools ?? DEFAULT_REQUIRED_MCP_TOOLS,
        signal: this.abort.signal,
      }).catch((error: unknown): McpHandshakeEvidence => ({
        ok: false,
        tools: [],
        failure: 'protocol',
        detail: error instanceof Error ? error.message.slice(0, 200) : '握手失败',
        at: this.now().toISOString(),
      }));
    }
    const snapshot = deriveMcpHealth(this.deriveInput(agentId, {
      trigger,
      enabled: row.enabled,
      exists: true,
      deviceManaged,
      deviceOnline: remote?.deviceOnline ?? null,
      supportedAdapter: adapterSupported,
      agentPlatform: platform,
      config,
      credential,
      channel: row.scope === 'remote' ? 'remote' : 'local',
      handshake,
      client,
      attempts,
      repair: this.repairs.get(agentId) ?? null,
    }));
    if (snapshot.state === 'healthy') {
      this.attempts.delete(agentId);
      this.repairs.delete(agentId);
    } else if (trigger === 'repair' || snapshot.state === 'repairing') {
      // 修复中的次数由 M03 的重试预算维护，巡检不叠加。
    } else {
      this.attempts.set(agentId, Math.min(attempts + 1, 99));
    }
    if (!this.stopped && snapshot.state !== 'healthy' && snapshot.state !== 'repairing') {
      try {
        this.options.autoRecover?.(snapshot);
      } catch {
        // 自动恢复登记失败不能影响巡检结果落库。
      }
    }
    this.options.log?.debug('MCP 巡检完成', {
      agentId,
      state: snapshot.state,
      reason: snapshot.reason,
      trigger,
      toolCount: snapshot.toolCount,
    });
    return this.record(snapshot);
  }

  private record(snapshot: McpPatrolSnapshot): McpPatrolSnapshot {
    if (!this.stopped) this.snapshots.set(snapshot.agentId, snapshot);
    return snapshot;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.active += 1;
        void task().then(resolve, reject).finally(() => {
          this.active -= 1;
          const next = this.queue.shift();
          if (next) next.start();
        });
      };
      if (this.stopped) {
        reject(new Error('MCP 巡检已停止'));
        return;
      }
      if (this.active < (this.options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)) {
        start();
        // start() 已经推进；返回的 Promise 由 task 决议。
      } else {
        this.queue.push({ start, cancel: reject });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 进程内共享实例：让状态矩阵/路由读取同一份巡检结论，且按数据库隔离。
// ---------------------------------------------------------------------------

let activePatrol: McpPatrolService | undefined;
let activePatrolDbPath: string | undefined;

export function setActiveMcpPatrol(service: McpPatrolService | undefined, dbPath: string | undefined): void {
  activePatrol = service;
  activePatrolDbPath = dbPath;
}

export function getActiveMcpPatrol(dbPath?: string): McpPatrolService | undefined {
  if (!activePatrol) return undefined;
  if (dbPath && activePatrolDbPath && dbPath !== activePatrolDbPath) return undefined;
  return activePatrol;
}

/** 状态矩阵展示用的“最新证据”（含过期判定），避免各处重复实现 TTL。 */
export function isMcpEvidenceFresh(snapshot: McpPatrolSnapshot | undefined, ttlMs: number, now = new Date()): boolean {
  if (!snapshot?.evidenceAt) return false;
  const age = now.getTime() - Date.parse(snapshot.evidenceAt);
  return Number.isFinite(age) && age >= 0 && age < ttlMs;
}
