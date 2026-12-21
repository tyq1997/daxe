/**
 * TAN-11217：账号池 / 账户用量前端共享类型与纯逻辑。
 *
 * 与服务端 `packages/core/src/domain/account-relay.ts` 的契约对齐；
 * 这里刻意不依赖 zod / 运行时校验包，避免把服务端依赖带进首屏。
 */

export type AccountProvider = 'codex' | 'antigravity' | 'claude' | 'api_key';
export type BillingType = 'subscription' | 'api_key';
export type SessionShareMode = 'shared' | 'isolated';
export type AccountProfileState = 'healthy' | 'cooling' | 'circuit_open';
export type RelayOrderingStrategy = 'cross-tool-first' | 'same-tool-first' | 'custom';

export const ACCOUNT_PROVIDER_LABEL: Record<AccountProvider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  api_key: 'API Key',
};

export const BILLING_TYPE_LABEL: Record<BillingType, string> = {
  subscription: '订阅',
  api_key: 'API Key',
};

export const SESSION_SHARE_MODE_LABEL: Record<SessionShareMode, string> = {
  shared: '共享 sessions/',
  isolated: '独立会话',
};

export const ACCOUNT_STATE_LABEL: Record<AccountProfileState, string> = {
  healthy: '已登录',
  cooling: '冷却中',
  circuit_open: '已熔断',
};

export const RELAY_ORDERING_STRATEGY_LABEL: Record<RelayOrderingStrategy, string> = {
  'cross-tool-first': '先跨工具（推荐）',
  'same-tool-first': '先同厂商',
  custom: '自定义顺序',
};

export type RelayEventMode = 'native-resume' | 'cross-tool-handoff';
export type RelayEventResult = 'succeeded' | 'failed' | 'exhausted';

export const RELAY_EVENT_MODE_LABEL: Record<RelayEventMode, string> = {
  'native-resume': '同工具原生 Resume',
  'cross-tool-handoff': '跨工具 Handoff',
};

export const RELAY_EVENT_RESULT_LABEL: Record<RelayEventResult, string> = {
  succeeded: '接力成功',
  failed: '接力失败',
  exhausted: '全部候选耗尽',
};

export const DEFAULT_ALLOWED_RELAY_ERROR_CODES = ['quota-exhausted', 'rate-limited'] as const;
export const DEFAULT_MAX_RELAYS_PER_TASK = 3;
export const SUBSCRIPTION_SERIAL_CONCURRENCY = 1;

/** 故障码 → 中文摘要；未知错误码原样展示。 */
const FAULT_CODE_LABEL: Record<string, string> = {
  'quota-exhausted': '额度耗尽',
  'rate-limited': '触发限流',
  'auth-expired': '登录已过期',
  'model-unavailable': '模型不可用',
  'provider-unavailable': '服务不可用',
  timeout: '请求超时',
  'risk-blocked': '风控拦截',
  'permission-denied': '403 风控拦截',
  'credentials-missing': '401 登录失效',
};

export function faultCodeLabel(code: string | null | undefined): string {
  if (!code) return '未知故障';
  return FAULT_CODE_LABEL[code] ?? code;
}

export interface AccountProfile {
  id: string;
  teamId: string;
  agentId: string;
  provider: AccountProvider;
  label: string;
  profileDir: string;
  sessionShareMode: SessionShareMode;
  billingType: BillingType;
  priority: number;
  enabled: boolean;
  state: AccountProfileState;
  cooldownUntil: string | null;
  lastFaultCode: string | null;
  lastErrorSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RelayPolicy {
  id: string;
  teamId: string | null;
  projectId: string | null;
  orderingStrategy: RelayOrderingStrategy;
  candidates: string[];
  maxConcurrentPerVendor: number;
  allowedErrorCodes: string[];
  maxRelaysPerTask: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  subscriptionSerialLocked?: boolean;
}

/** 账号接力日志（由 patrol `账号接力` 日志的 detail JSON 解析而来）。 */
export interface AccountRelayEvent {
  id: string | number;
  at: string;
  teamId?: string | null;
  patrolId?: string | null;
  issueId?: string | null;
  issueIdentifier?: string | null;
  sourceProfileId?: string | null;
  sourceProfileLabel: string;
  sourceProvider?: string | null;
  targetProfileId?: string | null;
  targetProfileLabel: string | null;
  targetProvider?: string | null;
  faultCode: string;
  mode: RelayEventMode;
  result: RelayEventResult;
  earliestResetAt: string | null;
  detail?: string;
}

export interface AccountAgentRef {
  id: string;
  name: string;
  adapterType?: string | null;
  platformId?: string | null;
  teamId?: string | null;
  teamIds?: string[];
}

export interface ProfileStatusCounts {
  healthy: number;
  enabled: number;
  cooling: number;
  circuitOpen: number;
  total: number;
}

/** 智能体的平台 → Profile provider（未知平台按通用 API Key 兜底）。 */
export function accountProviderForAgent(
  agent: Pick<AccountAgentRef, 'adapterType' | 'platformId'>,
): AccountProvider {
  const adapter = (agent.adapterType ?? '').toLowerCase();
  if (adapter === 'codex') return 'codex';
  if (adapter === 'antigravity' || adapter === 'anti-gravity') return 'antigravity';
  if (adapter === 'claude') return 'claude';
  const platform = (agent.platformId ?? '').toLowerCase();
  if (platform === 'codex') return 'codex';
  if (platform === 'anti-gravity' || platform === 'antigravity') return 'antigravity';
  if (platform === 'claude' || platform === 'claude-code') return 'claude';
  return 'api_key';
}

export function defaultBillingForProvider(provider: AccountProvider): BillingType {
  return provider === 'api_key' ? 'api_key' : 'subscription';
}

/** 按 priority 升序（数字越小越主力），同优先级按标签稳定排序。 */
export function compareProfiles(left: AccountProfile, right: AccountProfile): number {
  return (
    left.priority - right.priority ||
    left.label.localeCompare(right.label, 'zh-CN') ||
    left.id.localeCompare(right.id)
  );
}

export function sortProfilesByPriority<T extends AccountProfile>(profiles: readonly T[]): T[] {
  return [...profiles].sort(compareProfiles);
}

/** 状态筛选 / 页面分组使用的统一排序：先按智能体，再按 priority。 */
export function sortProfilesForTable<T extends AccountProfile>(profiles: readonly T[]): T[] {
  return [...profiles].sort(
    (left, right) => left.agentId.localeCompare(right.agentId) || compareProfiles(left, right),
  );
}

export function profileStatusCounts(
  profiles: readonly AccountProfile[],
  usage?: Readonly<Record<string, { loggedIn: boolean }>>,
): ProfileStatusCounts {
  let healthy = 0;
  let enabled = 0;
  let cooling = 0;
  let circuitOpen = 0;
  for (const profile of profiles) {
    if (profile.enabled) enabled += 1;
    if (profile.enabled && profile.state === 'healthy' && (!usage || usage[profile.id]?.loggedIn === true)) healthy += 1;
    if (profile.state === 'cooling') cooling += 1;
    if (profile.state === 'circuit_open') circuitOpen += 1;
  }
  return { healthy, enabled, cooling, circuitOpen, total: profiles.length };
}

/** 卡片圆点：熔断（红）优先于冷却（琥珀）。 */
export function accountPoolIndicator(
  profiles: readonly AccountProfile[],
): 'circuit_open' | 'cooling' | null {
  if (profiles.some((profile) => profile.state === 'circuit_open')) return 'circuit_open';
  if (profiles.some((profile) => profile.state === 'cooling')) return 'cooling';
  return null;
}

/** 最早恢复时间（仅统计 cooling 且有可解析 cooldownUntil 的账号）。 */
export function earliestCooldownUntil(
  profiles: readonly AccountProfile[],
): string | null {
  let earliest: { iso: string; ms: number } | null = null;
  for (const profile of profiles) {
    if (profile.state !== 'cooling' || !profile.cooldownUntil) continue;
    const ms = Date.parse(profile.cooldownUntil);
    if (!Number.isFinite(ms)) continue;
    if (!earliest || ms < earliest.ms) earliest = { iso: profile.cooldownUntil, ms };
  }
  return earliest?.iso ?? null;
}

/** 距离某个时刻的毫秒数；无效时间返回 null，已过期返回 0。 */
export function remainingMs(until: string | null | undefined, now: number): number | null {
  if (!until) return null;
  const parsed = Date.parse(until);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed - now);
}

/** 冷却剩余时长：`Xh Ym` / `Ym` / `Xs`。 */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return '即将恢复';
  const totalSeconds = Math.ceil(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${totalSeconds}s`;
}

/** 状态徽章文案：`健康` / `冷却中 · 剩余 Xh Ym` / `已熔断`。 */
export function profileStatusLabel(
  profile: Pick<AccountProfile, 'state' | 'cooldownUntil'>,
  now: number,
): string {
  if (profile.state === 'cooling') {
    const remaining = remainingMs(profile.cooldownUntil, now);
    if (remaining === null) return '冷却中';
    return remaining <= 0 ? '冷却中 · 即将恢复' : `冷却中 · 剩余 ${formatRemaining(remaining)}`;
  }
  return ACCOUNT_STATE_LABEL[profile.state];
}

/** 冷却到期时间的人类可读文案（用于异常区「预计恢复时间」）。 */
export function formatResetTime(iso: string | null | undefined): string {
  if (!iso) return '待探测确认';
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return iso;
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatEventDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * 接力链节点：已勾选候选按保存顺序在前，其余 Profile 按 priority 排在后面（未纳入）。
 * 节点启停开关 = 是否在 `candidateIds` 中。
 */
export function relayChainNodes(
  candidateIds: readonly string[],
  profiles: readonly AccountProfile[],
): Array<{ profile: AccountProfile; enabled: boolean; order: number | null }> {
  const sorted = sortProfilesByPriority(profiles);
  const byId = new Map(sorted.map((profile) => [profile.id, profile] as const));
  const nodes: Array<{ profile: AccountProfile; enabled: boolean; order: number | null }> = [];
  const seen = new Set<string>();
  let order = 0;
  for (const id of candidateIds) {
    const profile = byId.get(id);
    if (!profile || seen.has(id)) continue;
    seen.add(id);
    order += 1;
    nodes.push({ profile, enabled: true, order });
  }
  for (const profile of sorted) {
    if (seen.has(profile.id)) continue;
    nodes.push({ profile, enabled: false, order: null });
  }
  return nodes;
}

/** 没有已保存策略时的默认候选：所有启用中的 Profile，按 priority 升序。 */
export function defaultCandidateIds(
  profiles: readonly AccountProfile[],
  policy: RelayPolicy | null,
): string[] {
  if (policy) {
    const known = new Set(profiles.map((profile) => profile.id));
    return policy.candidates.filter((id) => known.has(id));
  }
  return sortProfilesByPriority(profiles)
    .filter((profile) => profile.enabled)
    .map((profile) => profile.id);
}

/** 在候选（已勾选）序列中上移/下移一个节点；越界时原样返回副本。 */
export function moveRelayCandidate(
  candidates: readonly string[],
  id: string,
  direction: -1 | 1,
): string[] {
  const copy = [...candidates];
  const index = copy.indexOf(id);
  if (index < 0) return copy;
  const next = index + direction;
  if (next < 0 || next >= copy.length) return copy;
  [copy[index], copy[next]] = [copy[next]!, copy[index]!];
  return copy;
}

/** 候选含消费级订阅 → 同厂商并发强制为 1（与后端 effectiveMaxConcurrentPerVendor 对齐）。 */
export function subscriptionSerialLocked(
  candidates: readonly string[],
  profiles: readonly AccountProfile[],
): boolean {
  const selected = new Set(candidates);
  return profiles.some(
    (profile) => selected.has(profile.id) && profile.billingType === 'subscription',
  );
}

/** 根据策略草稿计算实际锁定的同厂商并发。 */
export function effectiveConcurrency(
  candidates: readonly string[],
  profiles: readonly AccountProfile[],
): number {
  return subscriptionSerialLocked(candidates, profiles) ? SUBSCRIPTION_SERIAL_CONCURRENCY : 1;
}

/** 「设为主力」：把该 Profile priority 调整到当前最小值之前。 */
export function nextPrimaryPriority(
  profile: Pick<AccountProfile, 'priority' | 'id'>,
  profiles: readonly Pick<AccountProfile, 'priority' | 'id'>[],
): number {
  const others = profiles.filter((item) => item.id !== profile.id);
  const min = others.reduce((value, item) => Math.min(value, item.priority), profile.priority);
  return Math.max(0, min - 1);
}

/** 默认隔离目录建议：相对 profilesRoot，由服务端解析并做边界校验。 */
export function suggestProfileDir(
  agentId: string,
  provider: AccountProvider,
  existingDirs: readonly string[],
): string {
  const agentKey = agentId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'agent';
  const existing = new Set(existingDirs.map((dir) => dir.replace(/\\/g, '/')));
  for (let index = 1; index <= 999; index += 1) {
    const candidate = `accounts/${provider}/${agentKey}-${index}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `accounts/${provider}/${agentKey}-${Date.now()}`;
}

/** 登录引导：隔离目录下的原生 CLI 命令，不经过 Daxe 反代 OAuth。 */
export function loginGuide(profile: Pick<AccountProfile, 'profileDir' | 'provider' | 'billingType' | 'label'>): {
  title: string;
  command: string | null;
  hint: string;
} {
  if (profile.billingType === 'api_key') {
    return {
      title: 'API Key 账号',
      command: null,
      hint: '密钥通过「编辑」提交，AES-256-GCM 加密保存，接口只回显掩码。',
    };
  }
  if (profile.provider === 'codex') {
    return {
      title: 'Codex 原生登录（隔离 CODEX_HOME）',
      command: `CODEX_HOME=${profile.profileDir} codex login`,
      hint: '登录态只写入该隔离目录；Daxe 不读取、不代存 OAuth 令牌。',
    };
  }
  if (profile.provider === 'antigravity') {
    return {
      title: 'Antigravity 原生登录（隔离配置目录）',
      command: `ANTIGRAVITY_CONFIG_DIR=${profile.profileDir}/.gemini/antigravity-cli agy login`,
      hint: '若本机 agy 不支持该环境变量，请先切换到对应 Profile 配置目录后执行 `agy login`。',
    };
  }
  if (profile.provider === 'claude') {
    return {
      title: 'Claude 原生登录（隔离 CLAUDE_CONFIG_DIR）',
      command: `CLAUDE_CONFIG_DIR=${profile.profileDir} claude login`,
      hint: 'Daxe 只管理 Profile 目录，不读取、不转发登录凭据。',
    };
  }
  return {
    title: '原生 CLI 网页登录',
    command: null,
    hint: '请直接点击「打开网页登录」，由本机 Daxe 自动初始化隔离目录并弹出浏览器完成 OAuth 登录。',
  };
}

export function planModeLabel(mode: string): string {
  return RELAY_EVENT_MODE_LABEL[mode as RelayEventMode] ?? mode;
}

export function eventResultLabel(result: string): string {
  return RELAY_EVENT_RESULT_LABEL[result as RelayEventResult] ?? result;
}
