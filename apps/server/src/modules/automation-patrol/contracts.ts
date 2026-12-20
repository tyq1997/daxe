import { z } from 'zod';
import type { ExecutionTrace } from './activity.ts';
import type { ExecutionLease, HandoffRecord, ReconciliationReport } from './handoff.ts';
import type { AccountRelayAuditEvent } from './account-relay-trajectory.ts';
import type { TestReportSummary } from './test-report.ts';

export const Id = z.string().trim().min(1).max(160);
export const Runner = z.object({
  agentId: Id,
  model: Id.optional(),
  effort: Id.optional(),
  permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('danger-full-access'),
  /** TAN-11216：本次执行/接力选中的账号 Profile（缺省按接力策略自动选择）。 */
  accountProfileId: Id.optional(),
}).strict();

export const Settings = z.object({
  enabled: z.boolean().default(false),
  /** AND-20: target PC for the exclusive patrol execution lease. */
  deviceId: Id.optional(),
  /** AND-20: base interval between patrol rounds; omitted keeps the adaptive interval. */
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  // 并发以人工设置为准；automatic 仅用于显式开启「按设备负载自适应」，默认关闭，
  // 设备 CPU/内存检测只作为参考展示，不参与排队与派单决策。
  capacity: z.object({ automatic: z.boolean().default(false), teamLimit: z.number().int().nonnegative().optional(),
    /** 每台设备（device id / 'local'）的手动并发上限；缺省时按 teamLimit。 */
    devices: z.record(z.string(), z.number().int().nonnegative()).optional() }).strict().optional(),
  dispatch: Runner,
  executor: z.object({
    agentId: Id.optional(),
    agentIds: z.array(Id).max(1000).transform(ids => [...new Set(ids)]).optional(),
    agents: z.array(z.object({
      agentId: Id, model: Id.optional(),
      models: z.array(Id).max(100).transform(ids => [...new Set(ids)]).optional(),
      effort: Id.optional(),
      permission: z.enum(['auto', 'read-only', 'workspace-write', 'danger-full-access']).default('auto'),
    }).strict()).max(1000).refine(agents => new Set(agents.map(({ agentId }) => agentId)).size === agents.length).optional(),
    model: Id.optional(),
    models: z.array(Id).max(100).transform(ids => [...new Set(ids)]).optional(),
    effort: Id.optional(),
    /** 参与本次轮巡的账号 Profile 白名单；缺省/null 表示默认全选全部启用账号并在额度耗尽时自动切换。 */
    accountProfileIds: z.array(Id).max(200).transform(ids => [...new Set(ids)]).nullable().optional(),
  }).strict().default({}),
  reviewer: z.union([z.literal('dispatch'), Runner, z.null()]).default(null),
  escalation: Runner.nullable().default(null),
  projects: z.array(Id).max(1000).nullable().default(null),
  /** AND-20: milestone scope; combined with projects/issueIds as an intersection. */
  milestoneIds: z.array(Id).max(1000).nullable().optional()
    .transform(ids => ids?.length ? [...new Set(ids)] : null),
  issueIds: z.array(Id).max(1000).transform(ids => [...new Set(ids)]).nullable().optional(),
  repositories: z.array(z.object({
    projectId: Id,
    address: z.string().trim().min(1).max(2048).optional(),
    directory: z.string().trim().min(1).max(2048).optional(),
  }).strict().transform(({ projectId, address, directory }) => ({
    projectId, address: address ?? directory ?? '',
  }))).max(1000).default([]),
  issueRoutes: z.array(z.object({
    issueId: Id, agentId: Id, model: Id.optional(), address: z.string().trim().min(1).max(2048).optional(),
  }).strict().refine(route => Boolean(route.address || route.model))).max(1000).refine(routes => new Set(routes.map(r => r.issueId)).size === routes.length).optional(),
  workBuddyPaidOnQuota: z.boolean().optional(),
  /** TAN-11167：原会话无法恢复时的接力策略；默认不自动新建，显式 allow 时在确认停止且对账通过后安全接力。 */
  sessionHandoff: z.enum(['allow', 'forbid']).optional(),
  instructions: z.string().trim().max(4000).optional(),
  syncLinear: z.boolean().default(true),
}).strict();

export type Runner = z.infer<typeof Runner>;
export type ExecutionCandidate = Runner & { models?: string[]; autoPermission?: true };
export type Settings = z.infer<typeof Settings>;
export type PatrolConfig = {
  id: string;
  teamId: string;
  name: string;
  ownerId: string;
  settings: Settings;
  nextAt: number;
  version: number;
  /** TAN-11189：软归档时间；归档轮巡保留历史，但不能接收控制命令。 */
  archivedAt?: string | null;
};
export const PHASES = ['ready', 'working', 'awaiting_review', 'reviewing', 'rework', 'approved', 'merged', 'done', 'blocked'] as const;
export type Phase = (typeof PHASES)[number];
/** 任务阶段必须属于已知枚举：未知阶段不能被扫描当作可派发，否则 process() 空转会持续触发唤醒。 */
export function isPhase(value: unknown): value is Phase {
  return typeof value === 'string' && (PHASES as readonly string[]).includes(value);
}
export type Session = { agentId: string; id: string; directory: string };

/** TAN-11161：合并验证失败的可比较证据。 */
export type MergeFailureStage = 'install' | 'verify' | 'unknown';
export type MergeFailureEvidence = {
  stage: MergeFailureStage;
  command: string;
  testNames: string[];
  errors: Array<{ test: string; text: string; signature: string }>;
  /** 整段失败输出的规范化摘要，供无法解析测试名时兜底比较。 */
  signature: string;
  evidence: string;
};
export type BaselineDiagnosis = {
  /** 仓库 + 基线 SHA + 验证环境的稳定键，同一组合只诊断一次。 */
  key: string;
  repositoryKey: string;
  base: string;
  environment: string;
  outcome: 'green' | 'red' | 'environment';
  evidence?: MergeFailureEvidence;
  cached: boolean;
  at: string;
};
export type MergeDiagnosis = {
  targeted?: boolean;
  verdict: 'baseline' | 'candidate' | 'environment';
  base: string;
  repositoryKey: string;
  key: string;
  command: string;
  matchedTests: string[];
  candidateOnlyTests: string[];
  matchedErrors: number;
  baselineOnlyErrors: number;
  candidate: MergeFailureEvidence;
  baseline: BaselineDiagnosis;
  /** 已聚合的基线修复记录 ID；同一仓库的同类基线错误只会有一条。 */
  baselineIssues: string[];
  at: string;
  retryAt?: string;
};

/**
 * 阻塞原因码。TAN-11160：码面向机器与日志，中文说明面向用户。
 * 新增码必须同时在 recovery.ts 的分类规则里给出可复现的匹配，避免出现只能靠人工猜测的失败。
 */
export const FAILURE_CODES = [
  'repository-invalid',
  'repository-protected',
  'network-transient',
  'rate-limited',
  'quota-exhausted',
  'repository-locked',
  'dependency-waiting',
  'permission-denied',
  'credentials-missing',
  'user-input-required',
  'merge-repair-exhausted',
  'session-interrupted',
  'session-unrecoverable',
  'execution-stalled',
  'session-status-unavailable',
  'storage-full',
  'verification-resource',
  'user-cancelled',
  'duplicate-suspected',
  'unknown',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];
/** auto=按退避自动重试；waiting=等待外部依赖/资源后重试；manual=直接提示人工处理。 */
export type RecoveryMode = 'auto' | 'waiting' | 'manual';
export type FailureRecord = {
  code: FailureCode;
  mode: RecoveryMode;
  /** 已脱敏的原始证据摘要。 */
  summary: string;
  suggestion: string;
  at: string;
  /** 当前连续失败序号，从 1 开始。 */
  attempt: number;
  /** 服务端明确要求的等待时间（限流时），优先于本地退避。 */
  retryAfterMs?: number;
};
export type PatrolRecovery = {
  code: FailureCode;
  mode: RecoveryMode;
  attempts: number;
  first: FailureRecord;
  last: FailureRecord;
  nextRetryAt?: string;
  exhausted?: boolean;
};
export type Blocker = {
  reason: string; suggestion: string; resume: Exclude<Phase, 'blocked'>; at: string; manualArchiveKey?: string;
  code?: FailureCode; mode?: RecoveryMode; attempts?: number; nextRetryAt?: string;
};
export type Resolution = { text: string; images: string[]; names: string[]; archiveConfirmed?: boolean; auto?: boolean };
export type Task = {
  issueId: string;
  /** TAN-11189：任务所属轮巡，用于日志/提醒按轮巡隔离；旧任务缺省时按轮巡范围反查。 */
  patrolId?: string;
  projectId: string;
  identifier: string;
  title: string;
  projectName: string;
  phase: Phase;
  repairs: number;
  escalated?: boolean;
  runner?: Runner;
  /** TAN-11193：负责人回写因离线被拒时保留待写值，后续扫描在状态恢复后补写。 */
  assigneePending?: Runner;
  agentName?: string;
  startedAt?: string;
  activity?: { agentName: string; runner: Runner; startedAt?: string; sessionId?: string; kind?: 'merge_repair' };
  session?: Session;
  pastSessions?: Session[];
  repository?: string;
  worktree?: string;
  base?: string;
  head?: string;
  reviewed?: { base: string; head: string; verdict: 'pass' | 'rework'; summary: string };
  mergedSha?: string;
  /** TAN-11195：合并时间与操作者，供交付追溯接口直接返回。 */
  mergedAt?: string;
  mergedBy?: string;
  /** TAN-11195：最近一次合并验证的结构化报告（命令/退出码/耗时/用例数/失败摘录）。 */
  testReport?: TestReportSummary;
  mergeRepair?: { head: string; base: string; files: string[]; reason: string; attempts: number; pending: boolean; lastFailure?: string };
  /** TAN-11161：最近一次合并验证失败的基线对照结论；verdict=baseline 时关闭自动返修。 */
  mergeDiagnosis?: MergeDiagnosis;
  archived?: string[];
  pendingArchive?: string;
  archiveRetried?: boolean;
  linearDone?: boolean;
  feedback?: string;
  blocker?: Blocker;
  remoteWait?: string;
  remoteRecoveryPaused?: boolean;
  /** 最近一次阻塞的失败分类、原始失败与最近一次失败；旧记录没有此字段时按阻塞原因补算。 */
  recovery?: PatrolRecovery;
  /** TAN-11162：接收、首个响应、有效进展、验证子进程、停止确认等执行证据。 */
  trace?: ExecutionTrace;
  /** TAN-11167：独占执行租约，防止旧执行器迟到回写。 */
  lease?: ExecutionLease;
  /** TAN-11167：最小交接记录（原会话无法恢复时生成，脱敏且保留原工作树事实）。 */
  handoff?: HandoffRecord;
  /** TAN-11167：自动安全接力累计次数，防止重启或连续故障引发重复接力。 */
  handoffCount?: number;
  /** TAN-11216：当前/最近一次执行选中的账号 Profile。 */
  accountProfileId?: string;
  /** TAN-11216：账号额度耗尽触发的自动接力累计次数（按任务，跨重启持久化）。 */
  accountRelayCount?: number;
  /** TAN-11216：最近一次账号接力结果，供阻塞/等待与界面观测。 */
  accountRelay?: {
    count?: number;
    lastFaultCode?: string | null;
    lastMode?: 'native-resume' | 'cross-tool-handoff';
    earliestResetAt?: string | null;
    lastEvent?: AccountRelayAuditEvent;
  };
  /** TAN-11199：一键切换备用模型后的单事项模型覆盖，避免改动整条轮巡配置。 */
  modelOverride?: { agentId: string; model: string; at: string };
  /** TAN-11167：最近一次恢复前对账结论。 */
  reconciliation?: ReconciliationReport;
  resolution?: Resolution;
  autoResolve?: number;
  resolutionSession?: Session;
  /**
   * TAN-11189：手机提交阻塞后的可核对回执。
   * submitted → reviewing → resolved / failed；archiveConfirmed 只记录用户明确同意的归档。
   */
  resolutionReceipt?: {
    status: 'submitted' | 'reviewing' | 'resolved' | 'failed';
    queuedAt: string;
    submittedAt?: string;
    receivedAt?: string;
    reviewingAt?: string;
    completedAt?: string;
    resolvedAt?: string;
    failedAt?: string;
    failure?: string;
    archiveConfirmed?: boolean;
  };
  planning?: { signature: string; session: Session; choice?: Pick<Runner, 'model' | 'effort'> & Partial<Pick<Runner, 'agentId' | 'permission'>> };
  attemptedAt?: string;
  capacityWait?: string;
  /** TAN-11200：预算超限暂停派单时记录当前周期标识；审批解锁后自动清除。 */
  budgetHold?: string;
  /** 已记录过的非法阶段值，避免每轮扫描重复写日志。 */
  invalidPhase?: string;
};

export type Issue = {
  id: string;
  identifier: string;
  projectId: string;
  projectName: string;
  title: string;
  description: string | null;
  priority: string;
  state: string;
  assigneeType: string | null;
  assigneeId: string | null;
  version: number;
};

export const Review = z.object({
  head: z.string(),
  base: z.string(),
  verdict: z.enum(['pass', 'rework', 'blocked']),
  summary: z.string().trim().min(1).max(8000),
}).strict();
