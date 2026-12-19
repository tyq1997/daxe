/**
 * TAN-11174（M04）：把 M01/M02/M03 的 MCP 快照投影成工作台可渲染的视图。
 *
 * 约束（与 docs/design/mcp-health/README.md 对齐）：
 * - 只有客户端回报（且工具清单可用）才算“正常”；
 * - `toolCount: null` 表示未知，界面必须显示“未知”，不能降级成 0；
 * - 远程设备只展示设备通道回报及其时间，不把本机握手当远端证据；
 * - 任何操作都只发出请求，状态以服务端下一次返回为准，不在前端乐观改成成功。
 */

export type McpApiState = 'healthy' | 'repairing' | 'awaiting_reload' | 'failed' | 'unverified';
export type McpEvidenceSource = 'client_report' | 'tool_call' | 'server_handshake' | 'config' | 'none';
export type McpHealthState = 'ready' | 'repairing' | 'reload' | 'failed' | 'unknown';
export type McpEvidenceStatus = 'pass' | 'fail' | 'unknown' | 'busy';
export type McpActionKind = 'repair' | 'authorize' | 'guide';

export interface McpLayerEvidence {
  status: McpEvidenceStatus;
  note: string;
}

export interface McpApiHealth {
  state: McpApiState;
  reason: string;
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
  suggestedAction: string;
  nextRetryAt: string | null;
}

export interface McpApiRecovery {
  status: 'idle' | 'repairing' | 'awaiting_evidence' | 'recovered' | 'blocked';
  reason: string;
  message: string;
  nextStep: string;
  attempts: number;
  maxAttempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  nextRetryAt: string | null;
  evidenceAt: string | null;
  evidenceSource: McpEvidenceSource | null;
  backupPath: string | null;
  credentialRenewed: boolean;
}

export interface McpApiClientCapability {
  platform?: string;
  label?: string;
  runtimeToolQuery?: 'client_report' | 'config_only' | 'unsupported';
  runtimeToolQueryNote?: string;
  onDemandInjection?: boolean;
  onDemandInjectionNote?: string;
  safeReload?: 'restart_profile' | 'new_session' | 'reload_client' | 'unsupported';
  safeReloadNote?: string;
  verification?: 'client_report_required' | 'config_only' | 'unsupported';
  unverifiedReason?: string;
}

export interface McpApiAgent {
  id: string;
  name?: string;
  teamName?: string | null;
  kind?: 'managed' | 'native' | 'worker' | null;
  state?: string;
  health?: McpApiHealth;
  recovery?: McpApiRecovery | null;
  client?: McpApiClientCapability | null;
}

export interface McpViewAgentSource {
  id: string;
  name: string;
  enabled?: boolean;
  deviceId?: string | null;
  scope?: string;
  teamId?: string | null;
}

export interface McpViewStatusSource {
  status?: string;
  lastHeartbeatAt?: string | null;
  healthMatrix?: {
    dimensions: Array<{ key: string; status: string; summary?: string; detail?: string | null }>;
  } | null;
}

export interface McpViewAction {
  kind: McpActionKind;
  label: string;
}

export interface McpAgentView {
  id: string;
  name: string;
  initials: string;
  device: string;
  remote: boolean;
  online: boolean | null;
  health: McpHealthState;
  tools: number | null;
  checked: string;
  checkedAt: string | null;
  evidenceAt: string | null;
  evidenceAtLabel: string;
  evidenceSource: McpEvidenceSource;
  evidenceSourceLabel: string;
  evidenceChannel: 'local' | 'remote' | null;
  memory: string;
  healthSummary: string;
  summary: string;
  reason: string;
  reasonCode: string;
  diagnostic: string;
  recovery: McpApiRecovery | null;
  capability: McpApiClientCapability | null;
  action?: McpViewAction;
  nextStep: string;
  evidence: [McpLayerEvidence, McpLayerEvidence, McpLayerEvidence, McpLayerEvidence];
}

export const MCP_STATE_LABELS: Record<McpHealthState, string> = {
  ready: '正常',
  repairing: '自动修复中',
  reload: '等待重新加载',
  failed: '连接失败',
  unknown: '尚未验证',
};

export const MCP_EVIDENCE_LABELS = ['连接配置', '授权凭据', '服务握手', '原生工具'] as const;
export const MCP_EVIDENCE_STATE_LABELS: Record<McpEvidenceStatus, string> = {
  pass: '通过',
  fail: '异常',
  unknown: '未验证',
  busy: '处理中',
};

const SOURCE_LABELS: Record<McpEvidenceSource, string> = {
  client_report: '客户端回报',
  tool_call: '实际工具调用',
  server_handshake: '服务端握手',
  config: '本机配置',
  none: '暂无证据',
};

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[^\s"',;]+/gi, 'Bearer [已隐藏]'],
  [/\b(authorization|cookie|set-cookie|x-daex-token)\s*[:=]\s*[^\s"',;]+/gi, '$1=[已隐藏]'],
  [/\$1=\[redacted\]/g, '[已隐藏]'],
  [/\bdaxe_(?:mcp|agent)_[A-Za-z0-9._~+/=-]+/g, '[已隐藏]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已隐藏]'],
];

/** 接口已脱敏；前端再兜底一次，避免历史事件或自定义错误把令牌带进 DOM。 */
export function redactMcpText(value: string | null | undefined, maxLength = 600): string {
  if (typeof value !== 'string') return '';
  let text = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.trim().slice(0, maxLength);
}

export function formatMcpRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '尚未检查';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '时间未知';
  const diff = Math.max(0, now - parsed);
  if (diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatMcpAbsolute(iso: string | null | undefined): string {
  if (!iso) return '无';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '时间未知';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function mcpEvidenceSourceLabel(source: McpEvidenceSource): string {
  return SOURCE_LABELS[source] ?? '暂无证据';
}

export function mcpHealthState(state: McpApiState | undefined): McpHealthState {
  switch (state) {
    case 'healthy':
      return 'ready';
    case 'repairing':
      return 'repairing';
    case 'awaiting_reload':
      return 'reload';
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

export function mcpFilterGroup(health: McpHealthState): 'ready' | 'attention' | 'unknown' {
  if (health === 'ready') return 'ready';
  if (health === 'unknown') return 'unknown';
  return 'attention';
}

/** `null` 表示未知，`0` 只在客户端确实回报 0 时才展示。 */
export function mcpToolCountLabel(tools: number | null): string {
  if (tools === null) return '工具数未知';
  return `${tools} 个工具`;
}

export function mcpInitials(name: string): string {
  const text = name.trim();
  if (!text) return '?';
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase();
  return Array.from(text.slice(0, 2)).join('').toUpperCase();
}

function isCredentialReason(reason: string): boolean {
  return ['credential_revoked', 'credential_expired', 'scope_denied', 'auth_failed'].includes(reason);
}

function isConfigReason(reason: string): boolean {
  return ['config_missing', 'config_mismatch', 'config_disabled'].includes(reason);
}

function recoveryActive(recovery: McpApiRecovery | null | undefined): boolean {
  return recovery?.status === 'repairing' || recovery?.status === 'awaiting_evidence';
}

function buildEvidence(
  health: McpApiHealth | undefined,
  view: Pick<
    McpAgentView,
    'health' | 'tools' | 'evidenceSource' | 'evidenceChannel' | 'recovery' | 'capability'
  >,
): [McpLayerEvidence, McpLayerEvidence, McpLayerEvidence, McpLayerEvidence] {
  const reason = health?.reason ?? 'no_client_evidence';
  const checked = Boolean(health?.checkedAt);
  const source = health?.evidenceSource ?? 'none';
  const remote = view.evidenceChannel === 'remote';
  const repairing = view.health === 'repairing' || recoveryActive(view.recovery);
  const noNativeMcp =
    view.capability?.runtimeToolQuery === 'unsupported' ||
    view.capability?.verification === 'unsupported';
  const credential = health?.reason ?? '';
  const detail = redactMcpText(health?.detail, 180);

  let config: McpLayerEvidence;
  if (!health || !checked) {
    config = { status: 'unknown', note: '尚未巡检，未读取受管配置' };
  } else if (repairing) {
    config = { status: 'busy', note: '恢复操作已登记，等待复查' };
  } else if (reason === 'agent_missing' || reason === 'disabled') {
    config = { status: 'fail', note: reason === 'disabled' ? '智能体已停用，巡检已停止' : '智能体已删除' };
  } else if (reason === 'unsupported_adapter' || noNativeMcp) {
    config = { status: 'unknown', note: '该平台由客户端自行管理 MCP，Daxe 没有本机受管配置' };
  } else if (remote || reason === 'device_managed' || reason === 'device_offline') {
    config = { status: 'unknown', note: '远程设备托管，本机不读取、也不改写远端配置' };
  } else if (isConfigReason(reason)) {
    config = {
      status: 'fail',
      note: reason === 'config_missing'
        ? '未找到当前客户的 Daxe MCP 配置'
        : reason === 'config_disabled'
          ? '客户端配置里 Daxe MCP 已停用'
          : '客户端 MCP 地址与当前服务不一致',
    };
  } else {
    config = { status: 'pass', note: '已核对本机受管配置，地址与当前服务一致' };
  }

  let credentialLayer: McpLayerEvidence;
  if (!health || !checked) {
    credentialLayer = { status: 'unknown', note: '尚未核对授权凭据' };
  } else if (repairing) {
    credentialLayer = { status: 'busy', note: '等待恢复后的鉴权结果' };
  } else if (isCredentialReason(reason) || credential === 'credential_missing') {
    credentialLayer = {
      status: 'fail',
      note:
        reason === 'credential_revoked'
          ? '连接授权已被撤销，需要重新授权'
          : reason === 'credential_expired'
            ? '凭据无效或已过期'
            : reason === 'scope_denied'
              ? '凭据缺少当前团队/工具范围'
              : reason === 'auth_failed'
                ? '服务端鉴权未通过'
                : '尚未找到可用于握手的 MCP 凭据',
    };
  } else if (isConfigReason(reason)) {
    credentialLayer = { status: 'unknown', note: '配置未通过，未进入授权核对' };
  } else if (reason === 'device_offline' || reason === 'device_managed') {
    credentialLayer = { status: 'unknown', note: '远端凭据由设备通道校验，本机无法核验' };
  } else if (source === 'none') {
    credentialLayer = { status: 'unknown', note: '尚无授权证据' };
  } else {
    credentialLayer = { status: 'pass', note: '凭据在有效期内，授权范围匹配' };
  }

  let handshake: McpLayerEvidence;
  if (!health || !checked) {
    handshake = { status: 'unknown', note: '尚未发起服务握手' };
  } else if (repairing) {
    handshake = { status: 'busy', note: '等待新的握手结果' };
  } else if (reason === 'timeout') {
    handshake = { status: 'fail', note: detail || '服务端握手超时' };
  } else if (reason === 'protocol_error') {
    handshake = { status: 'fail', note: detail || '初始化或工具发现未完成' };
  } else if (reason === 'auth_failed') {
    handshake = { status: 'fail', note: detail || '握手被拒绝，凭据未通过鉴权' };
  } else if (reason === 'tools_missing' && source === 'server_handshake') {
    handshake = { status: 'fail', note: detail || '握手成功但工具表为空' };
  } else if (noNativeMcp) {
    handshake = { status: 'unknown', note: '该平台不提供原生 MCP 握手入口' };
  } else if (source === 'server_handshake' || source === 'tool_call') {
    handshake = {
      status: 'pass',
      note: `initialize / tools/list 成功${health.toolCount === null ? '' : `，服务端发现 ${health.toolCount} 个工具`}`,
    };
  } else if (source === 'client_report') {
    handshake = { status: 'unknown', note: '客户端回报未包含服务端握手结果' };
  } else if (isConfigReason(reason)) {
    handshake = { status: 'unknown', note: '配置未通过，未发起握手' };
  } else {
    handshake = { status: 'unknown', note: detail || '尚无服务端握手证据' };
  }

  let native: McpLayerEvidence;
  if (!health || !checked) {
    native = { status: 'unknown', note: '尚无原生客户端工具回报' };
  } else if (repairing) {
    native = { status: 'busy', note: '等待客户端重新回报工具' };
  } else if (reason === 'tools_missing' || reason === 'key_tools_missing') {
    native = {
      status: 'fail',
      note:
        reason === 'key_tools_missing'
          ? `客户端缺少关键工具${health.keyToolsMissing.length ? `：${health.keyToolsMissing.join('、')}` : ''}`
          : detail || '客户端可信观测到 0 个 Daxe 工具',
    };
  } else if (reason === 'tool_scope_mismatch') {
    native = { status: 'fail', note: detail || '客户端工具清单里没有可识别的 Daxe 工具' };
  } else if (source === 'tool_call') {
    native = { status: 'pass', note: '已验证当前连接成功调用 Daxe 工具，未上报完整工具清单' };
  } else if (source === 'client_report' && health.toolCount === null) {
    native = { status: 'unknown', note: '客户端只报告了状态，没有工具数量或清单' };
  } else if (source === 'client_report' && health.toolCount === 0) {
    native = { status: 'fail', note: '客户端可信观测到 0 个工具' };
  } else if (source === 'client_report') {
    native = {
      status: 'pass',
      note: `客户端回报 ${health.toolCount} 个工具${view.evidenceChannel === 'remote' ? '（远程设备通道）' : ''}`,
    };
  } else if (noNativeMcp) {
    native = { status: 'unknown', note: '该平台没有原生 MCP 工具清单入口，不能推断正常' };
  } else if (source === 'server_handshake') {
    native = {
      status: 'unknown',
      note: `只有服务端工具表（${health.toolCount ?? 0} 个），不能证明客户端可见`,
    };
  } else {
    native = { status: 'unknown', note: detail || '尚无原生客户端工具证据' };
  }

  return [config, credentialLayer, handshake, native];
}

function chooseAction(
  health: McpApiHealth | undefined,
  recovery: McpApiRecovery | null | undefined,
  capability: McpApiClientCapability | null | undefined,
  view: Pick<McpAgentView, 'health' | 'remote' | 'evidenceChannel'>,
): McpViewAction | undefined {
  if (!health || view.health === 'ready' || recoveryActive(recovery)) return undefined;
  const reason = health.reason;
  const suggested = health.suggestedAction;
  const needsAuthorize =
    isCredentialReason(reason) || suggested === 'reauthorize' || recovery?.reason === 'credential_revoked';
  if (needsAuthorize) {
    return { kind: 'authorize', label: '查看重新授权步骤' };
  }
  if (!health.checkedAt) {
    return { kind: 'guide', label: '查看验证方法' };
  }
  const safeReload = capability?.safeReload;
  const canRepairLocally =
    !view.remote &&
    view.evidenceChannel !== 'remote' &&
    safeReload !== 'unsupported' &&
    (isConfigReason(reason) ||
      reason === 'credential_missing' ||
      suggested === 'repair_config' ||
      suggested === 'retry' ||
      reason === 'tools_missing' ||
      reason === 'key_tools_missing' ||
      reason === 'client_error' ||
      reason === 'client_unavailable');
  if (canRepairLocally) {
    return { kind: 'repair', label: '尝试安全修复' };
  }
  return { kind: 'guide', label: '查看验证与重载方法' };
}

export function mcpGuidanceFor(view: McpAgentView): {
  title: string;
  items: string[];
  href?: string;
  hrefLabel?: string;
} {
  const capability = view.capability;
  const recovery = view.recovery;
  if (view.action?.kind === 'authorize') {
    return {
      title: '重新授权 Daxe MCP',
      items: [
        '在「设置 → MCP 连接」中确认账号与团队，再重新授权该连接。',
        '授权范围不会因为本次操作自动扩大；撤销后的旧凭据保持失效。',
        view.evidenceChannel === 'remote'
          ? '远程设备需要在对应设备上完成授权，本机不会下发配置文件。'
          : '完成后回到这里复查；只有客户端新回报工具清单才会显示正常。',
      ],
      href: '#/settings/connection',
      hrefLabel: '打开 MCP 连接设置',
    };
  }
  if (view.action?.kind === 'guide') {
    const items: string[] = [];
    if (view.evidenceChannel === 'remote') {
      items.push('在对应设备启动桥接服务并等待设备重新上线，远程证据只来自设备通道回报。');
    }
    if (capability?.safeReloadNote) items.push(capability.safeReloadNote);
    if (capability?.runtimeToolQueryNote) items.push(capability.runtimeToolQueryNote);
    if (recovery?.nextStep) items.push(recovery.nextStep);
    if (!items.length) {
      items.push('在原生客户端打开已接入的会话，检查可用工具里是否有 Daxe 工具。');
      items.push('客户端不能回报结果时，状态会保持「尚未验证」，不会推定为正常。');
    }
    return {
      title: '安全重载与验证',
      items: items.slice(0, 4),
      href: '#/settings/connection',
      hrefLabel: '查看 MCP 连接配置',
    };
  }
  return {
    title: '安全恢复说明',
    items: [
      '恢复只改 Daxe 自己的配置段，写入前备份、失败回滚，不重启运行中的客户端。',
      '恢复后必须拿到新的运行时证据才会变为正常；仅有配置写入成功不算恢复。',
      recovery?.message ?? '如果失败，将保留原任务并等待人工处理。',
    ],
  };
}

export function buildMcpView(
  agent: McpViewAgentSource,
  status: McpViewStatusSource | undefined,
  entry: McpApiAgent | undefined,
  now = Date.now(),
): McpAgentView {
  const health = entry?.health;
  const rawRecovery = entry?.recovery ?? null;
  // 健康快照已由客户端新证据判为 healthy 时，旧的“等证据”恢复态不再作为当前状态展示。
  const recovery = health?.state === 'healthy' && recoveryActive(rawRecovery) ? null : rawRecovery;
  const remote = Boolean(agent.deviceId) || agent.scope === 'remote';
  const memoryDimension = status?.healthMatrix?.dimensions.find((dim) => dim.key === 'memorySync');
  const online =
    agent.enabled === false ? false : status ? status.status !== 'offline' : null;
  const baseHealth = mcpHealthState(health?.state);
  // 恢复登记后，若还没有新的 healthy 证据，才显示修复中；healthy 本身已满足 M03 的新证据要求。
  const healthState = recoveryActive(recovery) && baseHealth !== 'ready' ? 'repairing' : baseHealth;
  const repairing = healthState === 'repairing';
  const tools =
    health?.evidenceSource === 'client_report' && health.toolCount !== null
      ? health.toolCount
      : null;
  const reason = redactMcpText(
    (repairing ? recovery?.message || recovery?.nextStep : '') ||
      health?.detail ||
      (recovery?.status === 'blocked' ? recovery.message : '') ||
      health?.summary ||
      (agent.enabled === false ? '智能体已停用，未进入 MCP 巡检。' : '尚未收到 MCP 巡检结果。'),
  );
  const diagnosticParts = [
    `原因代码：${health?.reason ?? 'no_client_evidence'}`,
    `证据来源：${mcpEvidenceSourceLabel(health?.evidenceSource ?? 'none')}（${
      health?.evidenceChannel === 'remote' ? '远程设备通道' : health?.evidenceChannel === 'local' ? '本机会话' : '无通道'
    }）`,
    `检查时间：${formatMcpAbsolute(health?.checkedAt)}`,
    `证据时间：${formatMcpAbsolute(health?.evidenceAt)}`,
    `客户端：${health?.clientPlatform ?? '未知'}${health?.clientVersion ? ` ${health.clientVersion}` : '（无版本）'}`,
    `客户端工具：${health?.clientTools.length ? health.clientTools.slice(0, 12).join('、') : '无清单'}`,
    health?.keyToolsMissing.length ? `关键工具缺失：${health.keyToolsMissing.join('、')}` : '',
    recovery
      ? `恢复：${recovery.status} · 第 ${recovery.attempts}/${recovery.maxAttempts} 次 · ${recovery.message}`
      : '',
    recovery?.backupPath ? `备份：${recovery.backupPath}` : '',
    redactMcpText(health?.detail),
  ].filter(Boolean) as string[];
  const rawDevice = agent.deviceId || (remote ? '远程 Worker' : '本机');
  const device =
    remote && /^[0-9a-f-]{20,}$/i.test(rawDevice) ? `远程设备 ${rawDevice.slice(0, 8)}…` : rawDevice;
  const view: McpAgentView = {
    id: agent.id,
    name: agent.name,
    initials: mcpInitials(agent.name),
    device,
    remote,
    online,
    health: healthState,
    tools,
    checked: formatMcpRelative(health?.checkedAt, now),
    checkedAt: health?.checkedAt ?? null,
    evidenceAt: health?.evidenceAt ?? null,
    evidenceAtLabel: health?.evidenceAt ? formatMcpAbsolute(health.evidenceAt) : '尚无证据时间',
    evidenceSource: health?.evidenceSource ?? 'none',
    evidenceSourceLabel: mcpEvidenceSourceLabel(health?.evidenceSource ?? 'none'),
    evidenceChannel: health?.evidenceChannel ?? null,
    memory: memoryDimension
      ? memoryDimension.status === 'ok'
        ? '正常'
        : memoryDimension.summary || memoryDimension.detail || '尚未验证'
      : '尚未验证',
    healthSummary: health?.summary ?? (agent.enabled === false ? '智能体已停用' : '尚未巡检'),
    summary: repairing
      ? '正在自动修复，等待新的运行时证据'
      : health?.summary ?? (agent.enabled === false ? '智能体已停用' : '等待 MCP 证据'),
    reason,
    reasonCode: health?.reason ?? 'no_client_evidence',
    diagnostic: diagnosticParts.join('\n'),
    recovery,
    capability: entry?.client ?? null,
    nextStep:
      recovery?.nextStep ||
      (healthState === 'ready'
        ? '依赖 MCP 的任务可以继续。'
        : '依赖 MCP 的派单暂缓；普通会话不受影响。'),
    evidence: undefined as unknown as McpAgentView['evidence'],
  };
  view.evidence = buildEvidence(health, view);
  view.action = chooseAction(health, recovery, entry?.client ?? null, view);
  return view;
}

/** 合并 `/check` 或 `/recover` 返回的健康字段，保留原有的 client/recovery。 */
const HEALTH_KEYS: ReadonlyArray<keyof McpApiHealth> = [
  'state',
  'reason',
  'summary',
  'detail',
  'checkedAt',
  'evidenceAt',
  'evidenceSource',
  'toolCount',
  'clientPlatform',
  'clientVersion',
  'clientTools',
  'keyToolsMissing',
  'evidenceChannel',
  'suggestedAction',
  'nextRetryAt',
];

export function mergeMcpHealth(
  existing: McpApiAgent | undefined,
  id: string,
  patch: Partial<McpApiHealth> & { recovery?: McpApiRecovery | null },
): McpApiAgent {
  const recovery = patch.recovery;
  const healthPatch: Partial<McpApiHealth> = {};
  for (const key of HEALTH_KEYS) {
    if (patch[key] !== undefined) (healthPatch as Record<string, unknown>)[key] = patch[key];
  }
  return {
    ...(existing ?? { id }),
    id,
    health: {
      ...(existing?.health ?? {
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
      }),
      ...healthPatch,
      state: healthPatch.state ?? existing?.health?.state ?? 'unverified',
      reason: healthPatch.reason ?? existing?.health?.reason ?? 'no_client_evidence',
      summary: healthPatch.summary ?? existing?.health?.summary ?? '尚未巡检',
    },
    ...(recovery === undefined ? {} : { recovery }),
  };
}

export function mcpCheckableIds(items: readonly { id: string; mcp: McpAgentView }[], limit = 50): string[] {
  return items
    .filter((item) => item.mcp.health !== 'repairing')
    .map((item) => item.id)
    .slice(0, limit);
}
