/**
 * TAN-11213：账号接力领域契约。
 *
 * 核心原则：Daxe 只管理「Profile 目录隔离」与调度策略，绝不保存、抽取或转发
 * OAuth 令牌。Profile 目录内只允许原生 CLI 自己读写登录态；本模块也不包含任何
 * 凭据字段，从契约层杜绝 Token 进入接口/数据库。
 */
import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.ts';

export const ACCOUNT_PROVIDERS = ['codex', 'antigravity', 'claude', 'api_key'] as const;
export const AccountProviderSchema = z.enum(ACCOUNT_PROVIDERS);
export type AccountProvider = z.infer<typeof AccountProviderSchema>;

export const SESSION_SHARE_MODES = ['shared', 'isolated'] as const;
export const SessionShareModeSchema = z.enum(SESSION_SHARE_MODES);
export type SessionShareMode = z.infer<typeof SessionShareModeSchema>;

export const BILLING_TYPES = ['subscription', 'api_key'] as const;
export const BillingTypeSchema = z.enum(BILLING_TYPES);
export type BillingType = z.infer<typeof BillingTypeSchema>;

export const ACCOUNT_PROFILE_STATES = ['healthy', 'cooling', 'circuit_open'] as const;
export const AccountProfileStateSchema = z.enum(ACCOUNT_PROFILE_STATES);
export type AccountProfileState = z.infer<typeof AccountProfileStateSchema>;

export const RELAY_ORDERING_STRATEGIES = ['cross-tool-first', 'same-tool-first', 'custom'] as const;
export const RelayOrderingStrategySchema = z.enum(RELAY_ORDERING_STRATEGIES);
export type RelayOrderingStrategy = z.infer<typeof RelayOrderingStrategySchema>;

/**
 * 可配置的接力触发错误码。默认只放行 `quota-exhausted` 与 `rate-limited`；
 * `risk-blocked` 等风控信号默认不接力（必须先熔断、人工确认）。
 */
export const RELAY_TRIGGER_ERROR_CODES = [
  'quota-exhausted',
  'rate-limited',
  'auth-expired',
  'model-unavailable',
  'provider-unavailable',
  'timeout',
  'risk-blocked',
] as const;
export const RelayErrorCodeSchema = z.enum(RELAY_TRIGGER_ERROR_CODES);
export type RelayErrorCode = z.infer<typeof RelayErrorCodeSchema>;

/** 默认只允许这两类可恢复错误触发接力。 */
export const DEFAULT_ALLOWED_RELAY_ERROR_CODES: readonly RelayErrorCode[] = [
  'quota-exhausted',
  'rate-limited',
];
export const DEFAULT_MAX_RELAYS_PER_TASK = 3;
export const DEFAULT_MAX_CONCURRENT_PER_VENDOR = 1;
export const DEFAULT_RELAY_ORDERING_STRATEGY: RelayOrderingStrategy = 'cross-tool-first';

/** 消费级订阅同厂商串行锁的强制上限。 */
export const SUBSCRIPTION_MAX_CONCURRENT_PER_VENDOR = 1;

export const RELAY_CANDIDATE_LIMIT = 64;
export const RELAY_ERROR_CODE_LIMIT = 16;
export const MAX_RELAYS_PER_TASK_LIMIT = 20;
export const MAX_CONCURRENT_PER_VENDOR_LIMIT = 16;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Profile 本地目录。这里只做静态格式校验（控制字符、URL、`..` 目录段），
 * 真正的根目录边界（realpath / 软链逃逸）由服务端目录工具按运行时根目录校验。
 */
export const ProfileDirSchema = z
  .string()
  .trim()
  .min(1, 'profileDir 不能为空')
  .max(1024, 'profileDir 过长')
  .refine((value) => !hasControlChars(value), 'profileDir 不能包含控制字符')
  .refine(
    (value) => !value.split(/[\\/]+/).some((segment) => segment === '..'),
    'profileDir 不能包含 .. 目录穿越',
  )
  .refine((value) => !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value), 'profileDir 不能是 URL');

export const AccountProfileLabelSchema = z.string().trim().min(1).max(120);
export const AccountProfileFaultCodeSchema = z.string().trim().min(1).max(64).nullable();
export const AccountProfileErrorSummarySchema = z.string().max(2000).nullable();

/**
 * 账号 Profile（对外视图，也是 DB 行的契约形状）。
 * 注意：没有 accessToken / refreshToken / apiKey 字段，且永不新增。
 */
export const AccountProfileSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  agentId: IdSchema,
  provider: AccountProviderSchema,
  label: AccountProfileLabelSchema,
  profileDir: ProfileDirSchema,
  sessionShareMode: SessionShareModeSchema.default('isolated'),
  billingType: BillingTypeSchema.default('subscription'),
  priority: z.number().int().min(0).max(10_000).default(100),
  enabled: z.boolean().default(true),
  state: AccountProfileStateSchema.default('healthy'),
  cooldownUntil: TimestampSchema.nullable().default(null),
  lastFaultCode: AccountProfileFaultCodeSchema.default(null),
  lastErrorSummary: AccountProfileErrorSummarySchema.default(null),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type AccountProfile = z.infer<typeof AccountProfileSchema>;

export const CreateAccountProfileSchema = z
  .strictObject({
    teamId: IdSchema,
    agentId: IdSchema,
    provider: AccountProviderSchema,
    label: AccountProfileLabelSchema,
    profileDir: ProfileDirSchema,
    sessionShareMode: SessionShareModeSchema.default('isolated'),
    billingType: BillingTypeSchema.default('subscription'),
    priority: z.number().int().min(0).max(10_000).default(100),
    enabled: z.boolean().default(true),
  })
  .describe('创建账号 Profile（状态字段由服务端维护，不接受客户端写入）');
export type CreateAccountProfileInput = z.infer<typeof CreateAccountProfileSchema>;

export const UpdateAccountProfileSchema = z
  .strictObject({
    agentId: IdSchema.optional(),
    provider: AccountProviderSchema.optional(),
    label: AccountProfileLabelSchema.optional(),
    profileDir: ProfileDirSchema.optional(),
    sessionShareMode: SessionShareModeSchema.optional(),
    billingType: BillingTypeSchema.optional(),
    priority: z.number().int().min(0).max(10_000).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: '至少提供一个待更新字段' });
export type UpdateAccountProfileInput = z.infer<typeof UpdateAccountProfileSchema>;

export const SetAccountProfileEnabledSchema = z.strictObject({ enabled: z.boolean() });
export type SetAccountProfileEnabledInput = z.infer<typeof SetAccountProfileEnabledSchema>;

/** 手动重置：无论 cooling 还是 circuit_open，都恢复 healthy 并清空故障摘要。 */
export const ResetAccountProfileSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).optional(),
});
export type ResetAccountProfileInput = z.infer<typeof ResetAccountProfileSchema>;

const RelayCandidateListSchema = z
  .array(IdSchema)
  .max(RELAY_CANDIDATE_LIMIT)
  .refine((ids) => new Set(ids).size === ids.length, '候选列表不能包含重复的 profile');

const RelayErrorCodeListSchema = z
  .array(RelayErrorCodeSchema)
  .max(RELAY_ERROR_CODE_LIMIT)
  .refine((codes) => new Set(codes).size === codes.length, '错误码列表不能重复');

const RelayPolicyScopeRefinement = (value: { teamId?: string | null; projectId?: string | null }) =>
  Boolean(value.teamId || value.projectId);

/**
 * 接力策略：团队级（teamId）或项目级（projectId）二选一及以上。
 * `candidates` 按优先级/自定义顺序列出 profile id，可在跨工具、同工具间排序。
 */
export const RelayPolicySchema = z.object({
  id: IdSchema,
  teamId: IdSchema.nullable().default(null),
  projectId: IdSchema.nullable().default(null),
  orderingStrategy: RelayOrderingStrategySchema.default(DEFAULT_RELAY_ORDERING_STRATEGY),
  candidates: RelayCandidateListSchema.default(() => []),
  maxConcurrentPerVendor: z
    .number()
    .int()
    .min(1)
    .max(MAX_CONCURRENT_PER_VENDOR_LIMIT)
    .default(DEFAULT_MAX_CONCURRENT_PER_VENDOR),
  allowedErrorCodes: RelayErrorCodeListSchema.default(() => [...DEFAULT_ALLOWED_RELAY_ERROR_CODES]),
  maxRelaysPerTask: z
    .number()
    .int()
    .min(0)
    .max(MAX_RELAYS_PER_TASK_LIMIT)
    .default(DEFAULT_MAX_RELAYS_PER_TASK),
  enabled: z.boolean().default(true),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type RelayPolicy = z.infer<typeof RelayPolicySchema>;

export const CreateRelayPolicySchema = z
  .strictObject({
    teamId: IdSchema.nullable().optional(),
    projectId: IdSchema.nullable().optional(),
    orderingStrategy: RelayOrderingStrategySchema.default(DEFAULT_RELAY_ORDERING_STRATEGY),
    candidates: RelayCandidateListSchema.default(() => []),
    maxConcurrentPerVendor: z
      .number()
      .int()
      .min(1)
      .max(MAX_CONCURRENT_PER_VENDOR_LIMIT)
      .default(DEFAULT_MAX_CONCURRENT_PER_VENDOR),
    allowedErrorCodes: RelayErrorCodeListSchema.default(() => [
      ...DEFAULT_ALLOWED_RELAY_ERROR_CODES,
    ]),
    maxRelaysPerTask: z
      .number()
      .int()
      .min(0)
      .max(MAX_RELAYS_PER_TASK_LIMIT)
      .default(DEFAULT_MAX_RELAYS_PER_TASK),
    enabled: z.boolean().default(true),
  })
  .refine(RelayPolicyScopeRefinement, { message: '接力策略必须归属团队或项目', path: ['teamId'] });
export type CreateRelayPolicyInput = z.infer<typeof CreateRelayPolicySchema>;

export const UpdateRelayPolicySchema = z
  .strictObject({
    orderingStrategy: RelayOrderingStrategySchema.optional(),
    candidates: RelayCandidateListSchema.optional(),
    maxConcurrentPerVendor: z.number().int().min(1).max(MAX_CONCURRENT_PER_VENDOR_LIMIT).optional(),
    allowedErrorCodes: RelayErrorCodeListSchema.optional(),
    maxRelaysPerTask: z.number().int().min(0).max(MAX_RELAYS_PER_TASK_LIMIT).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: '至少提供一个待更新字段' });
export type UpdateRelayPolicyInput = z.infer<typeof UpdateRelayPolicySchema>;

export const SetRelayPolicyEnabledSchema = z.strictObject({ enabled: z.boolean() });
export type SetRelayPolicyEnabledInput = z.infer<typeof SetRelayPolicyEnabledSchema>;

/** 排序/并发护栏只需要 Profile 的这几个非敏感字段。 */
export interface RelayCandidateProfile {
  id: string;
  provider: AccountProvider;
  priority: number;
  enabled: boolean;
  billingType: BillingType;
  state: AccountProfileState;
  cooldownUntil?: string | null;
}

/**
 * 候选是否可被接力选中：
 * - 停用 / circuit_open 不可选；
 * - cooling 仅在 cooldownUntil 已过期或等于当前时刻后可选；
 * - cooling 但缺少可解析的冷却截止时间时按不可选处理（fail-closed）。
 */
export function isProfileSelectable(
  profile: Pick<RelayCandidateProfile, 'enabled' | 'state' | 'cooldownUntil'>,
  now: Date | string | number = Date.now(),
): boolean {
  if (!profile.enabled) return false;
  if (profile.state === 'healthy') return true;
  if (profile.state !== 'cooling') return false;
  if (!profile.cooldownUntil) return false;
  const until = Date.parse(profile.cooldownUntil);
  const current =
    now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  return Number.isFinite(until) && Number.isFinite(current) && until <= current;
}

/** 错误码是否在策略的白名单内。 */
export function isRelayErrorAllowed(
  policy: { allowedErrorCodes: readonly string[] },
  errorCode: string,
): boolean {
  return policy.allowedErrorCodes.includes(errorCode);
}

/**
 * 护栏总闸：策略启用 + 错误码命中白名单 + 未超过单任务最大接力次数。
 * `relayCount` 是当前任务已经发生的接力次数（首次失败时通常为 0）。
 */
export function mayRelay(
  policy: { enabled: boolean; allowedErrorCodes: readonly string[]; maxRelaysPerTask: number },
  errorCode: string,
  relayCount: number,
): boolean {
  if (!policy.enabled) return false;
  if (!Number.isInteger(relayCount) || relayCount < 0) return false;
  if (relayCount >= policy.maxRelaysPerTask) return false;
  return isRelayErrorAllowed(policy, errorCode);
}

/**
 * 消费级订阅同厂商串行锁：只要策略候选里存在 `subscription` Profile，
 * 该策略的同厂商并发上限强制为 1（无论请求里写了多少）。
 */
export function hasSubscriptionSerialLock(
  policy: { candidates: readonly string[] },
  profiles: readonly Pick<RelayCandidateProfile, 'id' | 'billingType'>[],
): boolean {
  const selected = new Set(policy.candidates);
  return profiles.some(
    (profile) => selected.has(profile.id) && profile.billingType === 'subscription',
  );
}

export function effectiveMaxConcurrentPerVendor(
  policy: { candidates: readonly string[]; maxConcurrentPerVendor: number },
  profiles: readonly Pick<RelayCandidateProfile, 'id' | 'billingType'>[],
): number {
  if (hasSubscriptionSerialLock(policy, profiles)) return SUBSCRIPTION_MAX_CONCURRENT_PER_VENDOR;
  return Math.max(1, policy.maxConcurrentPerVendor);
}

function relayTier(
  strategy: RelayOrderingStrategy,
  profile: RelayCandidateProfile,
  currentProvider: AccountProvider | null | undefined,
): number {
  if (strategy === 'custom') return 0;
  // API Key 按量兜底永远排在订阅账号之后（README：先跨工具 → 再同厂商换号 → 最后兜底 API Key）。
  if (profile.billingType === 'api_key' || profile.provider === 'api_key') return 2;
  if (!currentProvider) return 0;
  const sameTool = profile.provider === currentProvider;
  if (strategy === 'same-tool-first') return sameTool ? 0 : 1;
  return sameTool ? 1 : 0;
}

/**
 * 按策略返回可接力的候选顺序（不修改入参副本）：
 * - `cross-tool-first`：先其他工具，再同厂商换号，最后 API Key 兜底；
 * - `same-tool-first`：先同厂商换号，再其他工具，最后 API Key 兜底；
 * - `custom`：严格按 `policy.candidates` 的声明顺序。
 * 同层内按 Profile 的 `priority` 升序（数字越小越优先），再按候选声明顺序稳定排序。
 */
export function orderRelayCandidates(input: {
  policy: { candidates: readonly string[]; orderingStrategy: RelayOrderingStrategy };
  profiles: readonly RelayCandidateProfile[];
  currentProvider?: AccountProvider | null;
  excludeProfileId?: string | null;
  now?: Date | string | number;
}): RelayCandidateProfile[] {
  const position = new Map<string, number>();
  input.policy.candidates.forEach((id, index) => {
    if (!position.has(id)) position.set(id, index);
  });
  const byId = new Map(input.profiles.map((profile) => [profile.id, profile] as const));
  const candidates: Array<{ profile: RelayCandidateProfile; index: number; tier: number }> = [];
  for (const id of input.policy.candidates) {
    if (id === input.excludeProfileId) continue;
    const profile = byId.get(id);
    if (!profile) continue;
    if (!isProfileSelectable(profile, input.now ?? Date.now())) continue;
    candidates.push({
      profile,
      index: position.get(id) ?? 0,
      tier: relayTier(input.policy.orderingStrategy, profile, input.currentProvider),
    });
  }
  candidates.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier;
    if (
      input.policy.orderingStrategy !== 'custom' &&
      left.profile.priority !== right.profile.priority
    ) {
      return left.profile.priority - right.profile.priority;
    }
    return left.index - right.index;
  });
  return candidates.map((entry) => entry.profile);
}
