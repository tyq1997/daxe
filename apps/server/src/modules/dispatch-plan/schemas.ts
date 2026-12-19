/**
 * TAN-11028：调度 Agent 的结构化调度输入与输出。
 *
 * 只暴露后端真实存在的字段：事项的 state/priority/assignee/project/label、
 * issue_relations 的阻塞与重复关系、dispatch_jobs/runs 的在途状态、issues.version。
 * 不引入 Linear 有而 Daxe 没有的概念（如 estimate 之外的规划字段、外部优先级映射）。
 */
import { z } from 'zod';
import { ISSUE_PRIORITIES, IssueStateKeySchema } from '../issues/schemas.ts';

const Id = z.string().trim().min(1).max(128);

/** 计划内的操作类型。归档可恢复；永久删除另行要求显式权限。 */
export const DISPATCH_OPERATION_KINDS = ['create', 'update', 'archive', 'restore', 'delete'] as const;
export type DispatchOperationKind = (typeof DISPATCH_OPERATION_KINDS)[number];

/** 计划状态：planned 只做分析，apply 之后变为 applied/partially_applied/failed/no_op。 */
export const DISPATCH_PLAN_STATES = ['planned', 'applied', 'partially_applied', 'failed', 'no_op'] as const;
export type DispatchPlanState = (typeof DISPATCH_PLAN_STATES)[number];

/** 单条操作的应用结果。deduplicated 表示命中建单台账，未新建事项。 */
export const DISPATCH_OPERATION_STATUSES = [
  'applied',
  'deduplicated',
  'conflict',
  'blocked',
  'failed',
] as const;
export type DispatchOperationStatus = (typeof DISPATCH_OPERATION_STATUSES)[number];

/** 筛选出局原因，全部来自真实数据判定。 */
export const DISPATCH_SKIP_REASONS = [
  'archived',
  'completed',
  'blocked',
  'duplicate',
  'duplicate_relation',
  'not_claimable',
  'state_not_claimable',
  'in_flight',
  'limit_exceeded',
] as const;
export type DispatchSkipReason = (typeof DISPATCH_SKIP_REASONS)[number];

/** 操作层面的拒绝原因（不是事项筛选原因）。 */
export const DISPATCH_OPERATION_REASONS = [
  'permanent_delete_requires_permission',
  'permanent_delete_flag_required',
  'cross_team',
  'version_conflict',
  'missing_issue',
  'invalid_target',
  'service_error',
] as const;
export type DispatchOperationReason = (typeof DISPATCH_OPERATION_REASONS)[number];

const assigneePairRefine = <T extends { assigneeType?: unknown; assigneeId?: unknown }>(input: T): boolean =>
  (input.assigneeType == null) === (input.assigneeId == null);

/**
 * 目标筛选条件。所有条件都是 AND 关系；未给的条件不参与筛选。
 * 归档、终态、阻塞、重复、在途一律不因条件放宽而被选中。
 */
export const DispatchSelectionSchema = z
  .strictObject({
    /** 只考察这些状态；不传则考察团队内全部状态。 */
    states: z.array(IssueStateKeySchema).max(30).optional(),
    priorities: z.array(z.enum(ISSUE_PRIORITIES)).max(5).optional(),
    assigneeType: z.enum(['user', 'agent']).optional(),
    assigneeId: Id.optional(),
    projectId: Id.optional(),
    /** 命中任一标签即可（与「按标签领取」语义一致）。 */
    labelIds: z.array(Id).max(20).optional(),
    /** 标题包含匹配（大小写不敏感），用于把目标限定到某个主题。 */
    query: z.string().trim().min(1).max(200).optional(),
    /** 是否把已归档事项也纳入分析（仅用于分析展示，仍不会被选中）。 */
    includeArchived: z.boolean().optional(),
  })
  .refine(assigneePairRefine, { message: 'assigneeType 与 assigneeId 必须同时提供', path: ['assigneeId'] });
export type DispatchSelection = z.infer<typeof DispatchSelectionSchema>;

/** 新建事项的字段，与 CreateIssueSchema 对齐（不含分诊入队来源）。 */
export const DispatchDraftSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(500),
    description: z.string().max(100_000).nullable().optional(),
    state: IssueStateKeySchema.optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: Id.nullable().optional(),
    projectId: Id.nullable().optional(),
    milestoneId: Id.nullable().optional(),
    labelIds: z.array(Id).max(50).optional(),
  })
  .refine(assigneePairRefine, { message: 'assigneeType 与 assigneeId 必须同时提供', path: ['assigneeId'] });
export type DispatchDraft = z.infer<typeof DispatchDraftSchema>;

/** 修改事项的字段，与 UpdateIssueSchema 对齐；version 由 expectedVersion 单独表达。 */
export const DispatchPatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(100_000).nullable().optional(),
    state: IssueStateKeySchema.optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: Id.nullable().optional(),
    projectId: Id.nullable().optional(),
    milestoneId: Id.nullable().optional(),
    labelIds: z.array(Id).max(50).optional(),
  })
  .refine(assigneePairRefine, { message: 'assigneeType 与 assigneeId 必须同时提供', path: ['assigneeId'] })
  .refine((input) => Object.keys(input).length > 0, { message: 'patch 至少要有一个字段' });
export type DispatchPatch = z.infer<typeof DispatchPatchSchema>;

/**
 * 单个操作。expectedVersion 是计划生成时看到的事项版本：
 * 应用前若事项已被改动，该操作记为 version_conflict 且不写入，计划可重算后再应用。
 */
export const DispatchOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('create'),
    draft: DispatchDraftSchema,
    /**
     * 建单去重键。缺省时按规范化标题派生，保证同一计划重放或同一标题的后续计划
     * 不会重复建单；标题确实需要重复时由调用方显式给不同的 dedupeKey。
     */
    dedupeKey: z.string().trim().min(1).max(200).optional(),
  }),
  z.strictObject({
    kind: z.literal('update'),
    issueId: Id,
    expectedVersion: z.number().int().min(1).optional(),
    patch: DispatchPatchSchema,
  }),
  /** 归档：默认可恢复（写 archived_at），可再用 restore 撤销。 */
  z.strictObject({
    kind: z.literal('archive'),
    issueId: Id,
    expectedVersion: z.number().int().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('restore'),
    issueId: Id,
    expectedVersion: z.number().int().min(1).optional(),
  }),
  /** 永久删除：必须 permanent=true 且 plan.permissions.permanentDelete=true。 */
  z.strictObject({
    kind: z.literal('delete'),
    issueId: Id,
    expectedVersion: z.number().int().min(1).optional(),
    permanent: z.boolean().optional(),
  }),
]);
export type DispatchOperation = z.infer<typeof DispatchOperationSchema>;

export const DispatchPlanInputSchema = z.strictObject({
  teamId: Id,
  objective: z.strictObject({
    /** 目标原文，写入分析依据便于回溯；不参与筛选计算。 */
    goal: z.string().trim().min(1).max(2000),
    selection: DispatchSelectionSchema.optional(),
  }),
  limits: z
    .strictObject({
      /** 本轮最多选中多少条可执行事项（1–50，默认 20）。 */
      maxItems: z.number().int().min(1).max(50).optional(),
    })
    .optional(),
  operations: z.array(DispatchOperationSchema).max(50).optional(),
  permissions: z
    .strictObject({
      /** 只有显式置 true 才允许 delete 操作永久删除事项。 */
      permanentDelete: z.boolean().optional(),
    })
    .optional(),
  /** 冲突重算：指向被重算的旧计划，便于追溯「同一目标、新版本」的替换关系。 */
  recomputeOf: Id.optional(),
});
export type DispatchPlanInput = z.infer<typeof DispatchPlanInputSchema>;

export const DispatchApplyInputSchema = z.strictObject({
  /** 应用时显式声明永久删除权限；与计划内 permissions 同时生效，缺一即拒绝。 */
  permissions: z.strictObject({ permanentDelete: z.boolean().optional() }).optional(),
});
export type DispatchApplyInput = z.infer<typeof DispatchApplyInputSchema>;

export interface DispatchSelectedItem {
  issueId: string;
  identifier: string;
  title: string;
  state: string;
  priority: string;
  version: number;
  /** 选中依据：真实字段与已解除的阻塞，便于人工复核。 */
  rationale: string;
}

export interface DispatchSkippedItem {
  issueId: string;
  identifier: string;
  title: string;
  state: string;
  reason: DispatchSkipReason;
  /** 阻塞方/重复对象的 identifier，便于直接跳转。 */
  detail?: string;
  relatedIdentifiers?: string[];
}

export interface DispatchAnalysis {
  scanned: number;
  considered: number;
  selected: DispatchSelectedItem[];
  skipped: DispatchSkippedItem[];
  /** 客观计数，用于一眼判断筛选是否生效。 */
  counts: {
    blocked: number;
    completed: number;
    duplicate: number;
    archived: number;
    notClaimable: number;
    stateNotClaimable: number;
    inFlight: number;
    limitExceeded: number;
  };
  /** 实际生效的筛选条件与考察范围。 */
  scope: {
    teamId: string;
    teamKey: string | null;
    states: string[] | null;
    priorities: string[] | null;
    query: string | null;
    maxItems: number;
  };
  /** 团队状态规则来源，说明「未开始 / 终态」判定依据。 */
  stateRules: { claimKeys: string[]; terminalKeys: string[] };
  analyzedAt: string;
}

export interface DispatchOperationResult {
  /** 操作在计划内的稳定下标，重放同一计划时用于跳过已完成项。 */
  opId: string;
  kind: DispatchOperationKind;
  status: DispatchOperationStatus;
  reason?: DispatchOperationReason;
  issueId?: string;
  identifier?: string;
  /** create 实际使用的去重键。 */
  dedupeKey?: string;
  /** 冲突时给出当前版本，便于重算。 */
  currentVersion?: number;
  detail?: string;
}

export interface DispatchPlanView {
  id: string;
  teamId: string;
  planKey: string;
  state: DispatchPlanState;
  objective: DispatchPlanInput['objective'];
  analysis: DispatchAnalysis;
  operations: DispatchOperation[];
  /** 计划生成时的预校验结果（不写库）：只有 conflict / blocked 两种状态。 */
  preview: DispatchOperationResult[];
  /** 应用后的真实结果；planned 状态下为空。 */
  results: DispatchOperationResult[];
  recomputeOf: string | null;
  createdAt: string;
  appliedAt: string | null;
  version: number;
}
