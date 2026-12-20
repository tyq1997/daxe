import { chatBridgeReady, readRemoteBridgeState } from '../chat/remote-chat.ts';
import { remotePlatformFromConfig, type RemoteBridgePlatform } from '../chat/remote-bridges.ts';
import { readRemoteLoad } from '../chat/remote-load.ts';
import { officialWorkBuddyCli } from '../chat/workbuddy-cli-login.ts';
import { accessSync, constants, statSync } from 'node:fs';
import { resolveExecutable, resolveGrokExecutable, resolveTraeExecutable } from '@daex/adapters';
import { findAgentPlatform } from '@daex/core';
import { and, desc, eq, inArray, isNull, or, ne } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { agents, runs } from '../../db/schema.ts';
import type { MemoryBackend } from '../agent-memory/backend.ts';
import { HonchoMemory } from '../agent-memory/honcho.ts';
import type { AgentCapabilityChecks } from './capability-checks.ts';
import { getActiveMcpPatrol } from '../agent-connections/mcp-patrol.ts';
import { dshProbeEnv, resolveLocalDsh } from './dsh-runtime.ts';
import { parseJson } from './view.ts';

export const HEALTH_DIMENSION_KEYS = [
  'installed',
  'authenticated',
  'sessionReady',
  'taskReady',
  'mcpHealthy',
  'memorySync',
] as const;
export type HealthDimensionKey = (typeof HEALTH_DIMENSION_KEYS)[number];
export type HealthDimensionStatus = 'ok' | 'warn' | 'fail' | 'unknown';
export type HealthAggregateCode = 'ready' | 'partial' | 'login_only' | 'unavailable';

export interface HealthFixAction {
  label: string;
  action:
    | 'install'
    | 'login'
    | 'probe'
    | 'authorize_workspace'
    | 'configure_models'
    | 'configure_mcp'
    | 'configure_memory'
    | 'recheck';
}

export interface AgentHealthDimension {
  key: HealthDimensionKey;
  label: string;
  status: HealthDimensionStatus;
  summary: string;
  detail: string | null;
  lastCheckedAt: string | null;
  fixAction: HealthFixAction | null;
  /** TAN-11171：MCP 维度的分层诊断字段（其他维度不设置）。 */
  reason?: string | null;
  evidenceSource?: string | null;
  toolCount?: number | null;
  nextRetryAt?: string | null;
}

export interface AgentHealthMatrix {
  agentId: string;
  aggregateCode: HealthAggregateCode;
  aggregateLabel: string;
  aggregateTone: 'done' | 'warn' | 'active' | 'blocked';
  allReady: boolean;
  okCount: number;
  totalCount: 6;
  dimensions: AgentHealthDimension[];
  updatedAt: string;
}

export interface AgentHealthFacts {
  agentId: string;
  installed: boolean | 'unknown';
  installedVersion?: string | null;
  installedDetail?: string | null;
  installedCheckedAt?: string | null;
  authenticated: boolean | 'unknown';
  authDetail?: string | null;
  authCheckedAt?: string | null;
  /** TAN-11232：远端 WorkBuddy 未登录时的专属修复按钮文案。 */
  authFixLabel?: string | null;
  sessionReady: boolean | 'warn' | 'unknown';
  sessionLatencyMs?: number | null;
  sessionDetail?: string | null;
  sessionCheckedAt?: string | null;
  enabled: boolean;
  adapterImplemented: boolean;
  deviceOffline?: boolean;
  modelsConfigured: boolean;
  workspaceAuthorized?: boolean;
  taskStatus?: HealthDimensionStatus;
  taskDetail?: string | null;
  taskCheckedAt?: string | null;
  mcpStatus: HealthDimensionStatus;
  mcpToolCount?: number | null;
  mcpDetail?: string | null;
  mcpCheckedAt?: string | null;
  /** 巡检快照带来的补充证据；缺省表示尚未巡检。 */
  mcpEvidence?: {
    reason: string;
    source: string;
    toolCount: number | null;
    nextRetryAt: string | null;
  } | null;
  memoryStatus: HealthDimensionStatus;
  memoryDetail?: string | null;
  memoryCheckedAt?: string | null;
}

/**
 * TAN-11194：6 维分层健康状态派生与防误导聚合。
 * 严禁仅凭「已安装 + 已登录」就把综合状态标为「全部就绪」；
 * 仅当 6 项全部为 `ok` 时，`allReady` 才为 `true`。
 */
export function deriveAgentHealthMatrix(
  facts: AgentHealthFacts,
  now = new Date(),
): AgentHealthMatrix {
  const installed: AgentHealthDimension =
    facts.installed === true
      ? {
          key: 'installed',
          label: '已安装',
          status: 'ok',
          summary: facts.installedVersion?.trim() || 'CLI 已安装',
          detail: facts.installedDetail ?? null,
          lastCheckedAt: facts.installedCheckedAt ?? null,
          fixAction: null,
        }
      : facts.installed === false
        ? {
            key: 'installed',
            label: '已安装',
            status: 'fail',
            summary: '未检测到可执行文件',
            detail: facts.installedDetail ?? '未在本机找到对应 CLI 或客户端',
            lastCheckedAt: facts.installedCheckedAt ?? null,
            fixAction: { label: '查看安装指引', action: 'install' },
          }
        : {
            key: 'installed',
            label: '已安装',
            status: 'unknown',
            summary: '待检测',
            detail: facts.installedDetail ?? null,
            lastCheckedAt: facts.installedCheckedAt ?? null,
            fixAction: { label: '立即检测', action: 'recheck' },
          };

  const authenticated: AgentHealthDimension =
    facts.authenticated === true
      ? {
          key: 'authenticated',
          label: '已登录',
          status: 'ok',
          summary: '账号已鉴权',
          detail: facts.authDetail ?? null,
          lastCheckedAt: facts.authCheckedAt ?? null,
          fixAction: null,
        }
      : facts.authenticated === false
        ? {
            key: 'authenticated',
            label: '已登录',
            status: 'fail',
            summary: '未登录或凭据无效',
            detail: facts.authDetail ?? '请完成账号登录或配置有效 API Key',
            lastCheckedAt: facts.authCheckedAt ?? null,
          fixAction: { label: facts.authFixLabel?.trim() || '去登录', action: 'login' },
          }
        : {
            key: 'authenticated',
            label: '已登录',
            status: 'unknown',
            summary: '待实测',
            detail: facts.authDetail ?? null,
            lastCheckedAt: facts.authCheckedAt ?? null,
            fixAction: { label: '立即检测', action: 'probe' },
          };

  const sessionReady: AgentHealthDimension =
    facts.sessionReady === true
      ? {
          key: 'sessionReady',
          label: '可以会话',
          status: 'ok',
          summary:
            facts.sessionLatencyMs != null
              ? `探活 ${(facts.sessionLatencyMs / 1000).toFixed(1)}s`
              : '会话探活通过',
          detail: facts.sessionDetail ?? null,
          lastCheckedAt: facts.sessionCheckedAt ?? null,
          fixAction: null,
        }
      : facts.sessionReady === false
        ? {
            key: 'sessionReady',
            label: '可以会话',
            status: 'fail',
            summary: '会话探活失败',
            detail: facts.sessionDetail ?? '无法建立或读取原生会话，请检查登录态与客户端状态',
            lastCheckedAt: facts.sessionCheckedAt ?? null,
            fixAction: { label: '重试探活', action: 'probe' },
          }
        : facts.sessionReady === 'warn'
          ? {
              key: 'sessionReady',
              label: '可以会话',
              status: 'warn',
              summary: '会话受限',
              detail: facts.sessionDetail ?? '会话通道存在警告，建议重新探活',
              lastCheckedAt: facts.sessionCheckedAt ?? null,
              fixAction: { label: '立即探活', action: 'probe' },
            }
          : {
              key: 'sessionReady',
              label: '可以会话',
              status: 'unknown',
              summary: '等待首次回复',
              detail: facts.sessionDetail ?? '在会话中收到回复后会自动更新，无需重复登录',
              lastCheckedAt: facts.sessionCheckedAt ?? null,
              fixAction: { label: '立即探活', action: 'probe' },
            };

  let taskReady: AgentHealthDimension;
  if (!facts.enabled) {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'warn',
      summary: '智能体已停用',
      detail: '当前处于停用/暂停状态，不会自动领取任务',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '重新检测', action: 'recheck' },
    };
  } else if (!facts.adapterImplemented) {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'fail',
      summary: '适配器未就绪',
      detail: facts.taskDetail ?? '当前平台尚未实现可执行适配器',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: null,
    };
  } else if (facts.deviceOffline) {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'fail',
      summary: '绑定设备离线',
      detail: '绑定设备当前离线或租约已失效，无法派单执行',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '重新检测', action: 'recheck' },
    };
  } else if (!facts.modelsConfigured) {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'warn',
      summary: '未配置可用模型',
      detail: facts.taskDetail ?? '请至少配置默认模型或可用模型列表后再派单',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '配置模型', action: 'configure_models' },
    };
  } else if (facts.workspaceAuthorized === false) {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'warn',
      summary: '未授权工作区',
      detail: facts.taskDetail ?? '请配置并授权工作目录，确保智能体可读写目标仓库',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '授权目录', action: 'authorize_workspace' },
    };
  } else if (facts.taskStatus === 'unknown') {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'unknown',
      summary: '待实测',
      detail: facts.taskDetail ?? '尚未验证工作目录与派单权限',
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '立即检测', action: 'recheck' },
    };
  } else if (facts.taskStatus === 'fail' || facts.taskStatus === 'warn') {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: facts.taskStatus,
      summary: facts.taskDetail ?? '执行条件受限',
      detail: facts.taskDetail ?? null,
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: { label: '授权目录', action: 'authorize_workspace' },
    };
  } else {
    taskReady = {
      key: 'taskReady',
      label: '可以执行任务',
      status: 'ok',
      summary: '工作区已授权',
      detail: facts.taskDetail ?? null,
      lastCheckedAt: facts.taskCheckedAt ?? null,
      fixAction: null,
    };
  }

  const baseMcpHealthy: AgentHealthDimension =
    facts.mcpStatus === 'ok'
      ? {
          key: 'mcpHealthy',
          label: 'MCP 正常',
          status: 'ok',
          summary: facts.mcpToolCount != null ? `${facts.mcpToolCount} 工具连通` : 'MCP 工具连通',
          detail: facts.mcpDetail ?? null,
          lastCheckedAt: facts.mcpCheckedAt ?? null,
          fixAction: null,
        }
      : facts.mcpStatus === 'warn'
        ? {
            key: 'mcpHealthy',
            label: 'MCP 正常',
            status: 'warn',
            summary: 'MCP 待验证',
            detail: facts.mcpDetail ?? 'MCP 已配置但尚未收到工具发现回执',
            lastCheckedAt: facts.mcpCheckedAt ?? null,
            fixAction: { label: '检查 MCP', action: 'configure_mcp' },
          }
        : facts.mcpStatus === 'fail'
          ? {
              key: 'mcpHealthy',
              label: 'MCP 正常',
              status: 'fail',
              summary: 'MCP 连接异常',
              detail: facts.mcpDetail ?? 'MCP 工具通道不可用或凭据已失效',
              lastCheckedAt: facts.mcpCheckedAt ?? null,
              fixAction: { label: '修复 MCP', action: 'configure_mcp' },
            }
          : {
              key: 'mcpHealthy',
              label: 'MCP 正常',
              status: 'unknown',
              summary: '尚无工具验证记录',
              detail: facts.mcpDetail ?? '等待客户端确认工具是否可用',
              lastCheckedAt: facts.mcpCheckedAt ?? null,
              fixAction: { label: '写入 MCP', action: 'configure_mcp' },
          };

  // 巡检快照只补充证据字段，不改变“无客户端证据不算正常”的判定。
  const mcpHealthy: AgentHealthDimension = facts.mcpEvidence
    ? {
        ...baseMcpHealthy,
        reason: facts.mcpEvidence.reason,
        evidenceSource: facts.mcpEvidence.source,
        toolCount: facts.mcpEvidence.toolCount,
        nextRetryAt: facts.mcpEvidence.nextRetryAt,
      }
    : baseMcpHealthy;

  const memorySync: AgentHealthDimension =
    facts.memoryStatus === 'ok'
      ? {
          key: 'memorySync',
          label: '记忆同步正常',
          status: 'ok',
          summary: '共享记忆在线',
          detail: facts.memoryDetail ?? null,
          lastCheckedAt: facts.memoryCheckedAt ?? null,
          fixAction: null,
        }
      : facts.memoryStatus === 'warn'
        ? {
            key: 'memorySync',
            label: '记忆同步正常',
            status: 'warn',
            summary: '未实测同步',
            detail: facts.memoryDetail ?? '记忆通道已配置，尚未验证读写连通',
            lastCheckedAt: facts.memoryCheckedAt ?? null,
            fixAction: { label: '一键配置', action: 'configure_memory' },
          }
        : facts.memoryStatus === 'fail'
          ? {
              key: 'memorySync',
              label: '记忆同步正常',
              status: 'fail',
              summary: '同步异常',
              detail: facts.memoryDetail ?? '未绑定团队记忆或 Honcho 通道未就绪',
              lastCheckedAt: facts.memoryCheckedAt ?? null,
              fixAction: { label: '一键配置', action: 'configure_memory' },
            }
          : {
              key: 'memorySync',
              label: '记忆同步正常',
              status: 'unknown',
              summary: '待实测',
              detail: facts.memoryDetail ?? null,
              lastCheckedAt: facts.memoryCheckedAt ?? null,
              fixAction: { label: '立即检测', action: 'configure_memory' },
            };

  const dimensions: AgentHealthDimension[] = [
    installed,
    authenticated,
    sessionReady,
    taskReady,
    mcpHealthy,
    memorySync,
  ];
  const okCount = dimensions.filter((d) => d.status === 'ok').length;
  const allReady = okCount === 6;

  let aggregateCode: HealthAggregateCode;
  let aggregateLabel: string;
  let aggregateTone: AgentHealthMatrix['aggregateTone'];

  if (allReady) {
    aggregateCode = 'ready';
    aggregateLabel = '全部就绪 (6/6)';
    aggregateTone = 'done';
  } else if (
    installed.status === 'fail' ||
    authenticated.status === 'fail' ||
    sessionReady.status === 'fail'
  ) {
    aggregateCode = 'unavailable';
    aggregateLabel = '不可用';
    aggregateTone = 'blocked';
  } else if (sessionReady.status === 'unknown') {
    aggregateCode = 'login_only';
    aggregateLabel = '会话待验证';
    aggregateTone = 'active';
  } else {
    aggregateCode = 'partial';
    aggregateLabel = taskReady.status === 'ok' ? '会话与任务可用' : '可会话 · 任务受限';
    aggregateTone = taskReady.status === 'ok' ? 'active' : 'warn';
  }

  return {
    agentId: facts.agentId,
    aggregateCode,
    aggregateLabel,
    aggregateTone,
    allReady,
    okCount,
    totalCount: 6,
    dimensions,
    updatedAt: now.toISOString(),
  };
}

export const AGENT_STATUSES = ['offline', 'idle', 'working', 'error', 'paused'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export interface AgentStatusSnapshot {
  agentId: string;
  name: string;
  adapterType?: string;
  teamId?: string | null;
  deviceId?: string | null;
  localAgentId?: string | null;
  status: AgentStatus;
  enabled: boolean;
  chatBridgeReady?: boolean;
  remoteLoad?: ReturnType<typeof readRemoteLoad>;
  /** 桌面库上报的可选模型与默认模型（设备 Agent）。 */
  models?: string[];
  defaultModel?: string | null;
  activeRuns: number;
  queuedRuns: number;
  currentRunId: string | null;
  currentIssueId: string | null;
  /** 当前任务的 DCL 编号（join issues）。 */
  currentIssueIdentifier: string | null;
  /** 自动处理模式（由 enabled 派生）。 */
  autoMode: 'off' | 'assigned';
  lastHeartbeatAt: string | null;
  localCliAvailable?: boolean;
  lastError: string | null;
  progress: number | null;
  message: string | null;
  updatedAt: string;
  healthMatrix?: AgentHealthMatrix;
}

export interface AgentStatusRow {
  id: string;
  name: string;
  command?: string | null;
  platformId?: string | null;
  deviceId?: string | null;
  /** AND-4：绑定设备的租约状态；设备离线/解绑时，智能体不得显示为可用。 */
  deviceState?: 'online' | 'offline' | 'revoked' | null;
  scope?: string;
  args?: string;
  env?: string;
  cwd?: string | null;
  installedVersion?: string | null;
  updatedAt?: string | null;
  localCliAvailable?: boolean;
  adapterType?: string;
  adapterConfig?: string | null;
  platformConfig?: string | null;
  teamId?: string | null;
  localAgentId?: string | null;
  enabled: boolean | number;
  health: string;
  healthDetail: string | null;
  connectionState?: string;
  availableModels?: string;
  version?: number;
  modelRef?: string | null;
  chatBridgeReady?: boolean | number;
  lastHeartbeatAt: string | null;
}

export function isLocalWorkBuddyCli(
  row: Pick<AgentStatusRow, 'adapterType' | 'scope' | 'deviceId' | 'command'>,
): boolean {
  return row.adapterType === 'workbuddy' && row.scope === 'local' && !row.deviceId;
}

/** TAN-11232/11237/11244：远端桥接平台通过 adapterConfig.remotePlatform 显式标记。 */
function remotePlatformOfRow(
  row: Pick<AgentStatusRow, 'adapterType' | 'adapterConfig' | 'platformConfig'>,
): RemoteBridgePlatform | null {
  if (row.adapterType !== 'external') return null;
  return remotePlatformFromConfig(row.adapterConfig ?? null, row.platformConfig ?? null);
}

export interface RunLite {
  id: string;
  issueId: string | null;
  status: string;
  errorMessage: string | null;
}

export interface AgentStatusThresholds {
  /** 心跳超过该值视为陈旧（默认 60s）。 */
  staleMs?: number;
  /** 心跳超过该值视为离线（默认 120s）。 */
  offlineMs?: number;
}

const DEFAULT_STALE_MS = 60_000;
const DEFAULT_OFFLINE_MS = 120_000;

function healthBlocksCli(health: string): boolean {
  return ['missing', 'unauthenticated', 'offline', 'revoked'].includes(health);
}

function safeModels(raw: string): string[] {
  return parseJson<string[]>(raw, []).filter((model): model is string => typeof model === 'string');
}

/** 纯状态判定：working > paused > error > idle > offline。 */
export function deriveAgentStatus(
  row: AgentStatusRow,
  active: RunLite[],
  lastError: string | null,
  now = new Date(),
  thresholds: AgentStatusThresholds = {},
): AgentStatusSnapshot {
  const staleMs = thresholds.staleMs ?? DEFAULT_STALE_MS;
  const offlineMs = thresholds.offlineMs ?? DEFAULT_OFFLINE_MS;
  const heartbeat = row.lastHeartbeatAt ? Date.parse(row.lastHeartbeatAt) : Number.NaN;
  const age = Number.isFinite(heartbeat) ? now.getTime() - heartbeat : Number.POSITIVE_INFINITY;
  const running = active.filter((run) => run.status === 'running');
  const queued = active.filter((run) => run.status === 'queued');
  const current = running[0] ?? queued[0] ?? null;

  let status: AgentStatus;
  if (!row.enabled) status = 'paused';
  // 绑定设备的 Agent 先看电脑租约：电脑离线/解绑时，智能体不能继续显示 working/idle。
  else if (row.deviceId && row.deviceState !== 'online') status = 'offline';
  // external 等远程类型必须同时有真实桥接在线依据，设备在线也不能凭心跳显示可用。
  else if (
    row.deviceId &&
    row.adapterType === 'external' &&
    row.chatBridgeReady !== true &&
    row.chatBridgeReady !== 1
  )
    status = 'offline';
  else if (running.length > 0) status = 'working';
  else if (
    row.adapterType === 'dsh' &&
    row.scope === 'local' &&
    !row.deviceId &&
    healthBlocksCli(row.health)
  )
    status = 'offline';
  // 本机 CLI 按需启动，空闲期间没有常驻 Worker 上报心跳。
  else if (row.localCliAvailable !== undefined) {
    if (!row.localCliAvailable || healthBlocksCli(row.health)) status = 'offline';
    else status = row.health === 'error' || lastError ? 'error' : 'idle';
  }
  // 常驻 Worker 心跳超时后回到 offline。
  else if (!Number.isFinite(heartbeat) || age > offlineMs) status = 'offline';
  else if (row.health === 'error' || lastError) status = 'error';
  else if (healthBlocksCli(row.health)) status = 'offline';
  else if (age <= staleMs || row.health === 'connected') status = 'idle';
  else status = 'idle';

  return {
    agentId: row.id,
    name: row.name,
    ...(row.adapterType ? { adapterType: row.adapterType } : {}),
    ...(row.teamId !== undefined ? { teamId: row.teamId } : {}),
    ...(row.deviceId !== undefined ? { deviceId: row.deviceId } : {}),
    ...(row.localAgentId !== undefined ? { localAgentId: row.localAgentId } : {}),
    status,
    enabled: Boolean(row.enabled),
    ...(row.adapterType === 'external' ? { chatBridgeReady: Boolean(row.chatBridgeReady) } : {}),
    models: row.availableModels ? safeModels(row.availableModels) : [],
    defaultModel: row.modelRef ?? null,
    activeRuns: running.length,
    queuedRuns: queued.length,
    currentRunId: current?.id ?? null,
    currentIssueId: current?.issueId ?? null,
    currentIssueIdentifier: null,
    autoMode: row.enabled ? 'assigned' : 'off',
    lastHeartbeatAt: row.lastHeartbeatAt,
    ...(row.localCliAvailable !== undefined ? { localCliAvailable: row.localCliAvailable } : {}),
    lastError,
    progress: null,
    message: null,
    updatedAt: now.toISOString(),
  };
}

export interface AgentStatusServiceOptions extends AgentStatusThresholds {
  capabilities?: AgentCapabilityChecks;
  /** TAN-11226：当前有效记忆后端；缺省保持旧 env Honcho 判定。 */
  memory?: () => MemoryBackend;
  now?: () => Date;
  checkLocalCli?: boolean;
  /** 心跳超过该值则对账僵尸 run（默认 120s）。 */
  reconcileAfterMs?: number;
}

/**
 * 状态聚合：从 agents/runs 读取，心跳写入由 heartbeat 路由负责。
 *
 * reconcile() 由 app 的状态服务首次访问触发（懒初始化，避免 /health 等基础路由建库），
 * 不是数据库启动钩子；服务重启后第一次访问 /api/agents/status|stream 即完成对账。
 */
export class AgentStatusService {
  private readonly handle: DbHandle;
  private readonly options: AgentStatusServiceOptions;
  private readonly heartbeats = new Map<
    string,
    { runId?: string; progress?: number; message?: string; at: string }
  >();

  constructor(handle: DbHandle, options: AgentStatusServiceOptions = {}) {
    this.handle = handle;
    this.options = options;
  }

  /** 补 issue 的 DCL 编号（快照 UI 显示用）。 */
  private withIdentifier<T extends AgentStatusSnapshot>(snapshot: T, agent: AgentStatusRow): T {
    const catalog = this.options.capabilities?.catalog(agent.id, agent.version);
    if (agent.enabled && agent.scope === 'local' && !agent.deviceId && catalog?.models.length &&
        !['missing', 'unauthenticated'].includes(agent.health)) {
      // 实时 ACP/CLI 模型目录优先于创建时的默认候选；探测失败时 catalog 为空，保留已存候选。
      snapshot.models = [...catalog.models];
      if (!snapshot.defaultModel && catalog.defaultModel && snapshot.models.includes(catalog.defaultModel)) {
        snapshot.defaultModel = catalog.defaultModel;
      }
    }
    // 设备绑定 Agent 的桥接状态来自桌面快照；本机 external 才用服务端真实轮询记录。
    if (snapshot.adapterType === 'external' && !snapshot.deviceId) {
      snapshot.chatBridgeReady = chatBridgeReady(this.handle, snapshot.agentId);
      snapshot.remoteLoad = readRemoteLoad(this.handle, snapshot.agentId, this.now().getTime());
    }
    if (!snapshot.currentIssueId) return snapshot;
    const row = this.handle.sqlite
      .prepare('select identifier from issues where id = ?')
      .get(snapshot.currentIssueId) as { identifier: string } | undefined;
    return { ...snapshot, currentIssueIdentifier: row?.identifier ?? null };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private row(agentId: string): AgentStatusRow | undefined {
    return this.handle.db
      .select({
        id: agents.id,
        name: agents.name,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
        platformConfig: agents.platformConfig,
        platformId: agents.platformId,
        command: agents.command,
        deviceId: agents.deviceId,
        scope: agents.scope,
        args: agents.args,
        env: agents.env,
        cwd: agents.cwd,
        installedVersion: agents.installedVersion,
        updatedAt: agents.updatedAt,
        teamId: agents.teamId,
        localAgentId: agents.localAgentId,
        enabled: agents.enabled,
        health: agents.health,
        healthDetail: agents.healthDetail,
        connectionState: agents.connectionState,
        availableModels: agents.availableModels,
        version: agents.version,
        modelRef: agents.modelRef,
        chatBridgeReady: agents.chatBridgeReady,
        lastHeartbeatAt: agents.lastHeartbeatAt,
      })
      .from(agents)
      .where(
        and(eq(agents.id, agentId), or(isNull(agents.seedSource), ne(agents.seedSource, 'seed'))!),
      )
      .get() as AgentStatusRow | undefined;
  }

  private localDshAvailable(row: AgentStatusRow, force: boolean): boolean {
    if (!row.command?.trim()) return false;
    const env = dshProbeEnv(parseJson<Record<string, string>>(row.env ?? '', {}));
    const { binary } = resolveLocalDsh(
      { command: row.command, args: parseJson<string[]>(row.args ?? '', []) },
      env,
      { force, lastHeartbeatAt: row.lastHeartbeatAt },
    );
    return Boolean(binary);
  }

  /** AND-4：设备租约状态；没有租约行或已过期一律 offline，解绑为 revoked。 */
  private deviceState(deviceId: string): AgentStatusRow['deviceState'] {
    const row = this.handle.sqlite
      .prepare(
        `SELECT d.revoked_at AS revokedAt, l.state AS leaseState, l.expires_at AS expiresAt
           FROM devices d LEFT JOIN device_leases l ON l.device_id = d.id
          WHERE d.id = ?`,
      )
      .get(deviceId) as
      { revokedAt: string | null; leaseState: string | null; expiresAt: string | null } | undefined;
    if (!row) return 'offline';
    if (row.revokedAt) return 'revoked';
    const active =
      row.leaseState === 'connected' &&
      row.expiresAt !== null &&
      Date.parse(row.expiresAt) > this.now().getTime();
    return active ? 'online' : 'offline';
  }

  private withDeviceState(row: AgentStatusRow): AgentStatusRow {
    if (!row.deviceId) return row;
    return { ...row, deviceState: this.deviceState(row.deviceId) };
  }

  private withLocalCliAvailability(row: AgentStatusRow, forceDshProbe = false): AgentStatusRow {
    if (!this.options.checkLocalCli || row.deviceId) return row;
    if (row.adapterType === 'dsh' && row.scope === 'local') {
      if (!row.enabled || healthBlocksCli(row.health)) return row;
      return { ...row, localCliAvailable: this.localDshAvailable(row, forceDshProbe) };
    }
    const localGrok = row.platformId === 'grok' && row.scope === 'local';
    if (localGrok && row.health !== 'connected') return row;
    const localTrae = row.platformId === 'trae' && row.scope === 'local';
    const localWorkBuddy = isLocalWorkBuddyCli(row);
    if (localWorkBuddy && !row.command?.trim()) {
      if (
        !row.enabled ||
        row.health !== 'connected' ||
        !process.env['LOCALAPPDATA'] ||
        row.connectionState !== 'connected'
      )
        return row;
      return {
        ...row,
        localCliAvailable:
          statSync(officialWorkBuddyCli(process.env).entry, { throwIfNoEntry: false })?.isFile() ===
          true,
      };
    }
    if (localWorkBuddy && (!row.enabled || row.health !== 'connected')) return row;
    const localAgy = row.adapterType === 'antigravity' && row.scope === 'local';
    if (row.adapterType !== 'codex' && !localWorkBuddy && !localAgy && !localGrok && !localTrae) return row;
    if (localAgy && (row.health !== 'connected' || !row.command?.trim())) {
      return { ...row, localCliAvailable: false };
    }
    if (localTrae && (row.health !== 'connected' || !row.command?.trim())) {
      return { ...row, localCliAvailable: false };
    }
    let localCliAvailable = false;
    try {
      const path = localTrae
        ? resolveTraeExecutable(row.command?.trim() || 'traecli')
        : localGrok
          ? resolveGrokExecutable(row.command?.trim() || undefined)
          : resolveExecutable(row.command?.trim() || 'codex');
      if (path && statSync(path).isFile()) {
        accessSync(path, constants.X_OK);
        localCliAvailable = true;
      }
    } catch {
      /* 可执行文件已移除或当前账号无法访问。 */
    }
    return { ...row, localCliAvailable };
  }

  private activeRuns(agentId: string): RunLite[] {
    return this.handle.db
      .select({
        id: runs.id,
        issueId: runs.issueId,
        status: runs.status,
        errorMessage: runs.errorMessage,
      })
      .from(runs)
      .where(and(eq(runs.agentId, agentId), inArray(runs.status, ['queued', 'running'])))
      .all() as RunLite[];
  }

  /** 最后一次终态 run 失败才算 error；后续成功 run 会清掉 error 状态。 */
  private lastError(agentId: string): string | null {
    const row = this.handle.db
      .select({ status: runs.status, errorMessage: runs.errorMessage })
      .from(runs)
      .where(
        and(eq(runs.agentId, agentId), inArray(runs.status, ['succeeded', 'failed', 'canceled'])),
      )
      .orderBy(desc(runs.updatedAt))
      .limit(1)
      .get() as { status: string; errorMessage: string | null } | undefined;
    return row?.status === 'failed' ? (row.errorMessage ?? 'run failed') : null;
  }

  get(agentId: string, options: { forceDshProbe?: boolean } = {}): AgentStatusSnapshot {
    const row = this.row(agentId);
    if (!row) throw new Error(`agent 不存在：${agentId}`);
    const snapshot = this.withIdentifier(
      deriveAgentStatus(
        this.withLocalCliAvailability(this.withDeviceState(row), options.forceDshProbe),
        this.activeRuns(agentId),
        this.lastError(agentId),
        this.now(),
        this.options,
      ),
      row,
    );
    const enriched = { ...snapshot, healthMatrix: this.buildHealthMatrixForRow(row, snapshot) };
    const heartbeat = this.heartbeats.get(agentId);
    if (heartbeat && enriched.lastHeartbeatAt === heartbeat.at) {
      return {
        ...enriched,
        ...(heartbeat.progress === undefined ? {} : { progress: heartbeat.progress }),
        ...(heartbeat.message === undefined ? {} : { message: heartbeat.message }),
      };
    }
    return enriched;
  }

  private buildHealthMatrixForRow(row: AgentStatusRow, snapshot: AgentStatusSnapshot): AgentHealthMatrix {
    const modelsConfigured = Boolean(
      (snapshot.models && snapshot.models.length > 0) || snapshot.defaultModel,
    );
    const platform = row.platformId ? findAgentPlatform(row.platformId) : undefined;
    const adapterImplemented = platform ? platform.adapterImplemented : true;

    const sql = this.handle.sqlite;
    const conn = sql.prepare(`
      SELECT probe_status AS probeStatus, probe_detail AS probeDetail, probed_at AS probedAt,
             mcp_state AS mcp, honcho_state AS honcho, state, cwd
        FROM agent_connections WHERE agent_id = ? AND device_id = ?
       ORDER BY updated_at DESC LIMIT 1`).get(row.id, row.deviceId ?? '') as {
        probeStatus: string; probeDetail: string | null; probedAt: string | null;
        mcp: string; honcho: string; state: string; cwd: string;
      } | undefined;
    const evidence = sql.prepare(`
      SELECT (SELECT replied_at FROM agent_native_replies r JOIN agents a
               ON a.id = r.agent_id AND a.version = r.agent_version WHERE r.agent_id = ?) AS replyAt,
             (SELECT updated_at FROM runs WHERE agent_id = ? AND status = 'succeeded'
               ORDER BY updated_at DESC LIMIT 1) AS runAt,
             EXISTS(SELECT 1 FROM agent_worker_keys WHERE agent_id = ?) AS hasWorkerKey`)
      .get(row.id, row.id, row.id) as { replyAt: string | null; runAt: string | null; hasWorkerKey: number };
    const mcpConn = sql.prepare(`
      SELECT w.expires_at AS expiresAt, w.revoked_at AS revokedAt
        FROM mcp_connections c LEFT JOIN mcp_worker_credentials w
          ON w.connection_id = c.id AND w.agent_id = c.agent_id
       WHERE c.agent_id = ? AND c.revoked_at IS NULL ORDER BY c.created_at DESC LIMIT 1`)
      .get(row.id) as { expiresAt: string | null; revokedAt: string | null } | undefined;
    const now = this.now().getTime();
    const fresh = (at?: string | null) => {
      const age = now - Date.parse(at ?? '');
      return age >= 0 && age < 24 * 60 * 60_000;
    };
    const remoteOffline = Boolean(row.deviceId || row.adapterType === 'external') && snapshot.status === 'offline';
    const recentReply = !row.deviceId && row.scope === 'local' && fresh(evidence.replyAt);
    const failedProbe = ['error', 'failed', 'unavailable'].includes(conn?.probeStatus ?? '') &&
      fresh(conn?.probedAt) && (!recentReply || Date.parse(conn?.probedAt ?? '') >= Date.parse(evidence.replyAt ?? ''));

    // 1. 已安装
    const installed: boolean | 'unknown' =
      row.health === 'missing'
        ? false
        : snapshot.localCliAvailable !== undefined
          ? snapshot.localCliAvailable
          : row.installedVersion || row.health === 'connected' || row.health === 'unauthenticated'
            ? true
            : 'unknown';

    // 会话回执独立于 CLI 探测。未探测或可选服务未配置均不能推断用户已退出。
    const authRejected = row.health === 'unauthenticated' &&
      !(recentReply && Date.parse(evidence.replyAt ?? '') > Date.parse(row.updatedAt ?? ''));
    let authenticated: boolean | 'unknown' = authRejected ? false
      : recentReply || snapshot.chatBridgeReady || (row.health === 'connected' && row.adapterType !== 'external')
        ? true : 'unknown';
    let authDetail: string | null = row.healthDetail;
    let authFixLabel: string | undefined;
    let remoteAuthCheckedAt: string | null = null;
    const remotePlatform = remotePlatformOfRow(row);
    if (remotePlatform && remotePlatform !== 'dsh') {
      const remoteAuth = readRemoteBridgeState(this.handle, row.id, remotePlatform);
      if (remoteAuth.authState === 'signed-in') {
        authenticated = true;
        authDetail = remotePlatform === 'workbuddy'
          ? '远端 WorkBuddy 已登录（signed-in）'
          : remotePlatform === 'codex'
            ? '远端 Codex 已登录（signed-in）'
            : remotePlatform === 'antigravity'
              ? '远端 Antigravity 已登录，已复用远端桌面端 agy 登录态（signed-in）'
              : '远端 Trae 已登录（signed-in）';
        remoteAuthCheckedAt = remoteAuth.updatedAt;
      } else if (remoteAuth.authState === 'signed-out' || remoteAuth.authState === 'missing') {
        authenticated = false;
        if (remotePlatform === 'workbuddy') {
          authDetail = remoteAuth.authState === 'missing'
            ? '未检测到远端 WorkBuddy CLI，点击远程扫码登录'
            : '远端 WorkBuddy 未登录，点击远程扫码登录';
          authFixLabel = '远程扫码登录';
        } else if (remotePlatform === 'codex') {
          authDetail = remoteAuth.authState === 'missing'
            ? '未检测到远端 Codex CLI，请在远端安装后点击远程设备码登录'
            : '远端 Codex 未登录，点击远程设备码登录并输入设备码';
          authFixLabel = '远程设备码登录';
        } else if (remotePlatform === 'antigravity') {
          authDetail = remoteAuth.authState === 'missing'
            ? '未检测到远端 Antigravity CLI（agy），请在远端安装后执行 agy login'
            : '远端 Antigravity 未登录，请在远端终端执行 agy login 完成 Google 授权';
          authFixLabel = '查看 agy 登录指引';
        } else {
          authDetail = remoteAuth.authState === 'missing'
            ? '未检测到远端 Trae CLI（traecli），请在远端安装 TRAE CLI 2.0 并执行 traecli login'
            : '远端 Trae 未登录，请在远端终端执行 traecli login 完成登录';
          authFixLabel = '查看 Trae 登录引导';
        }
        remoteAuthCheckedAt = remoteAuth.updatedAt;
      } else if (remoteAuth.authState === 'installing') {
        authenticated = 'unknown';
        authDetail = '远端 WorkBuddy CLI 正在自动安装，完成后会自动检测登录态';
        remoteAuthCheckedAt = remoteAuth.updatedAt;
      } else {
        authenticated = 'unknown';
        const platformLabel = remotePlatform === 'workbuddy' ? 'WorkBuddy'
          : remotePlatform === 'codex' ? 'Codex'
            : remotePlatform === 'antigravity' ? 'Antigravity' : 'Trae';
        authDetail = `等待远端 ${platformLabel} 上报登录状态`;
        remoteAuthCheckedAt = remoteAuth.updatedAt;
      }
    }
    let sessionReady: boolean | 'unknown' = 'unknown';
    let sessionCheckedAt = conn?.probedAt ?? null;
    let sessionDetail = conn?.probeDetail ?? null;
    if (remoteOffline || authRejected || failedProbe || conn?.state === 'canceled') {
      sessionReady = false;
      if (remoteOffline) sessionDetail = '请在远程设备启动桥接服务，等待心跳恢复';
    } else if (recentReply) {
      sessionReady = true;
      sessionCheckedAt = evidence.replyAt;
      sessionDetail = '已收到原生会话回复';
    } else if (snapshot.chatBridgeReady || (conn?.probeStatus === 'ready' && fresh(conn.probedAt)) ||
               (row.connectionState === 'connected' && row.adapterType === 'workbuddy')) {
      sessionReady = true;
    } else if (fresh(evidence.runAt)) {
      sessionReady = true;
      sessionCheckedAt = evidence.runAt;
      sessionDetail = '最近执行成功';
    }

    // 配置和授权只能说明已接入，不能证明原生工具可用。
    let mcpStatus: HealthDimensionStatus = 'unknown';
    let mcpDetail: string | null = null;
    if (mcpConn?.revokedAt || (mcpConn?.expiresAt && Date.parse(mcpConn.expiresAt) <= now)) {
      mcpStatus = 'fail';
      mcpDetail = 'MCP 凭据已过期或撤销，请重新授权';
    } else if (conn?.mcp === 'ready' && fresh(conn.probedAt) && !remoteOffline) {
      mcpStatus = 'ok';
      mcpDetail = '原生 MCP 工具通道已连通';
    } else if (conn && ['unavailable', 'error', 'failed'].includes(conn.mcp)) {
      mcpStatus = 'fail';
      mcpDetail = 'MCP 工具巡检失败';
    } else if (mcpConn || evidence.hasWorkerKey || conn?.mcp === 'configured') {
      mcpStatus = 'warn';
      mcpDetail = '已配置，尚未确认客户端能否调用工具';
    }

    // TAN-11171：巡检快照是更细的分层证据；只有比连接探测更新时才覆盖。
    let mcpCheckedAt = conn?.probedAt ?? null;
    let mcpEvidence: AgentHealthFacts['mcpEvidence'] = null;
    // 停用后不再展示旧巡检结论，避免残留“正常”。
    const patrol = row.enabled ? getActiveMcpPatrol(this.handle.path)?.snapshot(row.id) : undefined;
    if (patrol) {
      const patrolAt = Date.parse(patrol.evidenceAt ?? patrol.checkedAt ?? '');
      const currentAt = Date.parse(conn?.probedAt ?? '');
      const newer = Number.isFinite(patrolAt) && (!Number.isFinite(currentAt) || patrolAt >= currentAt);
      if (newer) {
        // 状态、原因、证据字段必须来自同一份较新结论，避免“状态 ok、原因 timeout”互相矛盾。
        mcpEvidence = {
          reason: patrol.reason,
          source: patrol.evidenceSource,
          toolCount: patrol.toolCount,
          nextRetryAt: patrol.nextRetryAt,
        };
        mcpStatus = patrol.state === 'healthy'
          ? 'ok'
          : patrol.state === 'failed'
            ? 'fail'
            : patrol.state === 'unverified'
              ? 'unknown'
              : 'warn';
        mcpDetail = patrol.summary;
        mcpCheckedAt = patrol.evidenceAt ?? patrol.checkedAt;
      }
    }

    // 6. 记忆同步正常
    const bindings = this.options.capabilities?.connections;
    const binding = bindings?.view(row.id);
    const check = binding?.lastCheck;
    const memoryBackend = row.teamId ? this.options.memory?.()?.status(row.teamId) : undefined;
    const builtinMemory = memoryBackend?.engine === 'sqlite-fts5';
    const builtinMemoryOnline = memoryBackend?.message ?? '内置轻量记忆引擎 · 在线';
    let memoryCheckedAt = conn?.probedAt ?? null;
    let memoryStatus: HealthDimensionStatus = 'unknown';
    let memoryDetail: string | null = null;
    if (binding && bindings && !row.deviceId && row.scope === 'local') {
      memoryCheckedAt = check?.at ?? null;
      const scope = row.teamId ? '团队' : '个人';
      if (binding.state !== 'connected' || binding.consent !== 'granted') {
        memoryDetail = binding.state !== 'connected' ? '共享记忆已停用' : '共享记忆授权已撤回';
      } else if (!binding.configured) {
        memoryDetail = '未开启 Honcho 服务，服务就绪后将自动连接';
      } else {
        try {
          bindings.assertAllowed({ id: row.id, teamId: binding.teamId });
          const age = now - Date.parse(check?.at ?? '');
          if (builtinMemory && !(check && age >= 0 && age < 600_000 && check.status !== 'ok')) {
            // 内置 SQLite 引擎在本进程内可立即验证，无需等 Honcho 连通探测。
            memoryStatus = 'ok';
            memoryDetail = builtinMemoryOnline;
            memoryCheckedAt = new Date(now).toISOString();
          } else if (check && age >= 0 && age < 600_000) {
            memoryStatus = check.status === 'ok' ? 'ok' : 'fail';
            memoryDetail = {
              ok: scope + '记忆查询验证通过' + (binding.writePolicy === 'read_only' ? '（只读）' : ''),
              timeout: '连接 Honcho 超时，将自动重试',
              permission: 'Honcho 拒绝访问，请检查授权',
              error: '连接 Honcho 失败，将自动重试',
            }[check.status];
          } else {
            memoryStatus = 'warn';
            memoryDetail = scope + '记忆已绑定，等待自动检测';
          }
        } catch {
          memoryStatus = 'fail';
          memoryDetail = '记忆绑定已失效，请重新绑定';
        }
      }
    } else if (!row.teamId) {
      memoryStatus = 'unknown';
      memoryDetail = '未绑定团队记忆';
    } else if (conn?.honcho === 'ready' && fresh(conn.probedAt)) {
      memoryStatus = 'ok';
      memoryDetail = '团队记忆在线';
    } else if (conn && ['unavailable', 'error', 'failed'].includes(conn.honcho)) {
      memoryStatus = 'fail';
      memoryDetail = '记忆同步连接异常';
    } else if (builtinMemory) {
      memoryStatus = 'ok';
      memoryDetail = builtinMemoryOnline;
    } else if (binding?.configured ?? this.options.memory?.().status(row.teamId).configured ??
        new HonchoMemory(process.env).status(row.teamId).configured) {
      memoryStatus = 'warn';
      memoryDetail = 'Honcho 已配置，待实测连通';
    } else {
      memoryStatus = 'unknown';
      memoryDetail = '未开启 Honcho 记忆同步';
    }

    const checkedAt = conn?.probedAt ?? row.lastHeartbeatAt ?? row.updatedAt ?? null;
    return deriveAgentHealthMatrix(
      {
        agentId: row.id,
        installed,
        installedVersion: row.installedVersion ?? null,
        installedDetail: row.healthDetail,
        installedCheckedAt: checkedAt,
        authenticated,
        authDetail,
        authFixLabel: authFixLabel ?? null,
        authCheckedAt: remoteAuthCheckedAt ?? (recentReply && !authRejected ? evidence.replyAt : checkedAt),
        sessionReady,
        sessionDetail,
        sessionCheckedAt,
        enabled: Boolean(row.enabled),
        adapterImplemented,
        deviceOffline: remoteOffline,
        modelsConfigured,
        workspaceAuthorized: Boolean(row.cwd?.trim() || conn?.cwd?.trim() || row.scope === 'remote'),
        taskCheckedAt: checkedAt,
        mcpStatus,
        mcpDetail,
        mcpCheckedAt,
        mcpEvidence,
        mcpToolCount: mcpEvidence?.toolCount ?? undefined,
        memoryStatus,
        memoryDetail,
        memoryCheckedAt,
      },
      this.now(),
    );
  }

  healthMatrix(agentId: string): AgentHealthMatrix {
    const row = this.row(agentId);
    if (!row) throw new Error(`agent 不存在：${agentId}`);
    const snapshot = this.get(agentId);
    return snapshot.healthMatrix ?? this.buildHealthMatrixForRow(row, snapshot);
  }

  healthMatrices(): AgentHealthMatrix[] {
    return this.list().map((snapshot) => snapshot.healthMatrix!).filter(Boolean);
  }

  list(): AgentStatusSnapshot[] {
    const rows = this.handle.db
      .select({
        id: agents.id,
        name: agents.name,
        adapterType: agents.adapterType,
        platformId: agents.platformId,
        command: agents.command,
        deviceId: agents.deviceId,
        scope: agents.scope,
        args: agents.args,
        env: agents.env,
        cwd: agents.cwd,
        installedVersion: agents.installedVersion,
        updatedAt: agents.updatedAt,
        teamId: agents.teamId,
        localAgentId: agents.localAgentId,
        enabled: agents.enabled,
        health: agents.health,
        healthDetail: agents.healthDetail,
        connectionState: agents.connectionState,
        availableModels: agents.availableModels,
        version: agents.version,
        modelRef: agents.modelRef,
        chatBridgeReady: agents.chatBridgeReady,
        lastHeartbeatAt: agents.lastHeartbeatAt,
      })
      .from(agents)
      .where(isNull(agents.seedSource))
      .all() as AgentStatusRow[];
    return rows.map((row) => {
      const snapshot = this.withIdentifier(
        deriveAgentStatus(
          this.withLocalCliAvailability(this.withDeviceState(row)),
          this.activeRuns(row.id),
          this.lastError(row.id),
          this.now(),
          this.options,
        ),
        row,
      );
      const enriched = { ...snapshot, healthMatrix: this.buildHealthMatrixForRow(row, snapshot) };
      const heartbeat = this.heartbeats.get(row.id);
      return heartbeat && enriched.lastHeartbeatAt === heartbeat.at
        ? {
            ...enriched,
            ...(heartbeat.progress === undefined ? {} : { progress: heartbeat.progress }),
            ...(heartbeat.message === undefined ? {} : { message: heartbeat.message }),
          }
        : enriched;
    });
  }

  counts(): Record<AgentStatus, number> {
    const counts: Record<AgentStatus, number> = {
      offline: 0,
      idle: 0,
      working: 0,
      error: 0,
      paused: 0,
    };
    for (const item of this.list()) counts[item.status] += 1;
    return counts;
  }

  /** 心跳：更新 last_heartbeat_at + health；progress/message 放内存，供状态流读取。 */
  heartbeat(
    agentId: string,
    input: { runId?: string; progress?: number; message?: string },
  ): AgentStatusSnapshot {
    const row = this.row(agentId);
    if (!row) throw new Error(`agent 不存在：${agentId}`);
    const at = this.now().toISOString();
    this.handle.db
      .update(agents)
      .set({
        lastHeartbeatAt: at,
        health: 'connected',
        ...(input.message ? { healthDetail: input.message.slice(0, 500) } : {}),
        updatedAt: at,
      })
      .where(eq(agents.id, agentId))
      .run();
    this.heartbeats.set(agentId, {
      at,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.progress === undefined ? {} : { progress: input.progress }),
      ...(input.message ? { message: input.message } : {}),
    });
    return this.get(agentId);
  }

  /**
   * 启动对账：活跃 run 的 agent 心跳已超过阈值（或 run 已跑过阈值且从无心跳）时，
   * 把 run 标 failed/AGENT_OFFLINE，避免服务重启后永久 working。
   */
  reconcile(): number {
    const now = this.now();
    const offlineMs = this.options.reconcileAfterMs ?? this.options.offlineMs ?? DEFAULT_OFFLINE_MS;
    const cutoff = now.getTime() - offlineMs;
    const active = this.handle.db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        status: runs.status,
        startedAt: runs.startedAt,
      })
      .from(runs)
      .where(inArray(runs.status, ['queued', 'running']))
      .all() as Array<{ id: string; agentId: string; status: string; startedAt: string | null }>;

    let reconciled = 0;
    for (const run of active) {
      if (run.id.startsWith('external-')) continue; // 外部运行由派单租约回收。
      const agent = this.row(run.agentId);
      const heartbeat = agent?.lastHeartbeatAt ? Date.parse(agent.lastHeartbeatAt) : Number.NaN;
      const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
      const stale = Number.isFinite(heartbeat)
        ? heartbeat < cutoff
        : Number.isFinite(started)
          ? started < cutoff
          : true;
      if (!stale) continue;
      this.handle.db
        .update(runs)
        .set({
          status: 'failed',
          finishedAt: now.toISOString(),
          errorCode: 'AGENT_OFFLINE',
          errorMessage: '启动对账：agent 心跳超时，回收僵尸 run',
          updatedAt: now.toISOString(),
        })
        .where(and(eq(runs.id, run.id), inArray(runs.status, ['queued', 'running'])))
        .run();
      reconciled += 1;
    }
    return reconciled;
  }
}
