import { z } from 'zod';

/** 操作人：从 `x-daex-actor-type` / `x-daex-actor-id` 解析，缺省本机用户。 */
export const ActorSchema = z.object({
  type: z.enum(['user', 'agent']).default('user'),
  id: z.string().trim().min(1).max(128).default('local-user'),
});
export type Actor = z.infer<typeof ActorSchema>;

/** TAN-11021：分诊队列状态。NULL（DB）表示不在分诊队列。 */
export const TRIAGE_STATES = ['pending', 'accepted', 'deferred', 'rejected', 'duplicate'] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];

/**
 * TAN-11021 返修：分诊业务状态与操作状态（issues.state）分离。
 *
 * 调度器不能只看操作状态（如 todo）：待分诊/延后/拒绝/重复项的业务分诊尚未完成，
 * 即使操作状态落在「未开始」类别也不允许被认领。
 */
export const TRIAGE_STATE_BEHAVIOR: Record<TriageState, { claimable: boolean; description: string }> = {
  pending: { claimable: false, description: '待分诊：等待人工处理，禁止调度认领' },
  accepted: { claimable: true, description: '已接受：满足其他调度条件后可认领' },
  deferred: { claimable: false, description: '已延后：暂不处理，禁止调度认领' },
  rejected: { claimable: false, description: '已拒绝：不再处理，禁止调度认领' },
  duplicate: { claimable: false, description: '重复项：跟随原事项，禁止调度认领' },
};

/**
 * 调度资格（两个调度入口共用）：
 * - NULL：非分诊项，沿用原有基于操作状态的规则；
 * - accepted：已接受，仍需满足状态类别/指派/并发/阻塞等其他条件才可认领；
 * - 其余分诊状态一律不可认领；未知状态保守拒绝，防止新增状态后被误抢。
 */
export function canClaimTriageState(state: string | null | undefined): boolean {
  if (state === null || state === undefined) return true;
  return TRIAGE_STATE_BEHAVIOR[state as TriageState]?.claimable === true;
}

/** TAN-11021：分诊动作。accept 可同时设置状态/负责人/优先级。 */
export const TRIAGE_ACTIONS = ['enqueue', 'accept', 'defer', 'duplicate', 'reject'] as const;
export type TriageAction = (typeof TRIAGE_ACTIONS)[number];

/** 进入分诊队列的来源，便于团队统计与筛选。 */
export const TRIAGE_SOURCES = ['manual', 'inbox', 'import', 'api', 'agent'] as const;

/** 旧版内置六态；仅用于默认值与无配置时的回退，不再限制团队可配置状态。 */
export const ISSUE_STATES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
] as const;
/** TAN-11004 返修：团队可新增状态，key 只需稳定、可用于 URL/数据库。 */
export const IssueStateKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, '状态 key 需以小写字母开头，仅含小写字母、数字和下划线');
export const ISSUE_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;

export const CreateIssueSchema = z
  .object({
    teamId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(500),
    description: z.string().max(100_000).optional(),
    state: IssueStateKeySchema.optional(),
  sortOrder: z.number().int().min(0).optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    milestoneId: z.string().trim().min(1).max(128).nullable().optional(),
    parentId: z.string().trim().min(1).max(128).nullable().optional(),
    estimate: z.number().int().min(0).max(100).nullable().optional(),
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    /** TAN-11021：创建时指定进入分诊队列的来源；仅在团队开启分诊时生效。 */
    triageSource: z.enum(TRIAGE_SOURCES).optional(),
  })
  .strict()
  .refine((input) => (input.assigneeType == null) === (input.assigneeId == null), {
    message: 'assigneeType 与 assigneeId 必须同时提供或同时为空',
    path: ['assigneeId'],
  });
export type CreateIssueInput = z.infer<typeof CreateIssueSchema>;

export const UpdateIssueSchema = z
  .object({
    version: z.number().int().min(1),
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(100_000).nullable().optional(),
    state: IssueStateKeySchema.optional(),
  sortOrder: z.number().int().min(0).optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    milestoneId: z.string().trim().min(1).max(128).nullable().optional(),
    parentId: z.string().trim().min(1).max(128).nullable().optional(),
    estimate: z.number().int().min(0).max(100).nullable().optional(),
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine(
    (input) => {
      const hasType = input.assigneeType !== undefined;
      const hasId = input.assigneeId !== undefined;
      if (!hasType && !hasId) return true;
      // 任一 assignee 字段出现时必须成对出现，否则会写出 type/id 不一致的行（DDL CHECK 也会拒绝）。
      if (hasType !== hasId) return false;
      return (input.assigneeType == null) === (input.assigneeId == null);
    },
    { message: 'assigneeType 与 assigneeId 必须同时提供或同时为空', path: ['assigneeId'] },
  );
export type UpdateIssueInput = z.infer<typeof UpdateIssueSchema>;

/**
 * TAN-10993 返修：一次拖拽提交受影响列的完整顺序。
 * 每项带 version，服务端在同一事务内整单校验，任一失败全单回滚。
 */
export const ReorderIssuesItemSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    version: z.number().int().min(1),
    state: IssueStateKeySchema,
    sortOrder: z.number().int().min(0).max(1_000_000),
  })
  .strict();
export const ReorderIssuesSchema = z
  .object({ items: z.array(ReorderIssuesItemSchema).min(1).max(500) })
  .strict();
export type ReorderIssuesInput = z.infer<typeof ReorderIssuesSchema>;

export const ListIssuesQuerySchema = z.object({
  teamId: z.string().trim().min(1).max(128).optional(),
  state: IssueStateKeySchema.optional(),
  assigneeType: z.enum(['user', 'agent']).optional(),
  assigneeId: z.string().trim().min(1).max(128).optional(),
  /** 只看某个父 issue 的子 issue（M1-4 详情面板）。 */
  parentId: z.string().trim().min(1).max(128).optional(),
  /** TAN-11008：按编号或标题搜索，供事项选择器使用。 */
  search: z.string().trim().min(1).max(200).optional(),
  includeArchived: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((value) => value === true || value === 'true' || value === '1')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListIssuesQuery = z.infer<typeof ListIssuesQuerySchema>;

/** TAN-11008：关系列表可含反向边，供详情两端展示一致。 */
export const ListRelationsQuerySchema = z.object({
  includeReverse: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((value) => value === true || value === 'true' || value === '1')
    .optional(),
});
export type ListRelationsQuery = z.infer<typeof ListRelationsQuerySchema>;

/** 数据库行（camelCase），路由直接返回，避免再包一层 map。 */
export interface IssueRowView {
  id: string;
  identifier: string;
  teamId: string;
  title: string;
  description: string | null;
  state: string;
  priority: string;
  assigneeType: string | null;
  assigneeId: string | null;
  creatorType: string;
  creatorId: string;
  projectId: string | null;
  milestoneId: string | null;
  parentId: string | null;
  cycleId: string | null;
  estimate: number | null;
  dueAt: string | null;
  archivedAt: string | null;
  /** TAN-11021：分诊状态（NULL=非分诊项）。 */
  triageState: string | null;
  /** TAN-11021：进入来源。 */
  triageSource: string | null;
  /** TAN-11021：最近一次分诊动作原因。 */
  triageReason: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** 看板列内手动顺序（TAN-9829）；0 表示默认。 */
  sortOrder: number;
}

export interface IssueView extends IssueRowView {
  labelIds: string[];
}

export interface ActivityView {
  id: string;
  kind: string;
  actorType: string;
  actorId: string;
  issueId: string | null;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
  /** TAN-11004：状态停用迁移等活动原因，供前端展示可追溯信息。 */
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface IssuePage {
  items: IssueView[];
  nextCursor: string | null;
}

export class IssueServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;

  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR',
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'IssueServiceError';
    this.code = code;
    this.details = details;
  }
}

export const TriageInputSchema = z
  .object({
    version: z.number().int().min(1),
    action: z.enum(TRIAGE_ACTIONS),
    /** 操作原因（记录到活动与 issue.triage_reason）。 */
    reason: z.string().trim().min(1).max(2000).optional(),
    /** 进入来源（enqueue 时记录）。 */
    source: z.enum(TRIAGE_SOURCES).optional(),
    /** accept 时可覆盖的状态。 */
    state: IssueStateKeySchema.optional(),
    /** accept 时可覆盖的优先级。 */
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    /** accept 时可覆盖的负责人；assigneeType/assigneeId 必须成对。 */
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    /** duplicate 动作时指向的原事项 id。 */
    duplicateOfId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .refine((input) => (input.assigneeType == null) === (input.assigneeId == null), {
    message: 'assigneeType 与 assigneeId 必须同时提供或同时为空',
    path: ['assigneeId'],
  });
export type TriageInput = z.infer<typeof TriageInputSchema>;

/** relation 四种类型（与 UI 的 blocks / blocked_by / related / duplicate 对齐）。 */
export const RELATION_TYPES = ['blocks', 'blocked_by', 'related', 'duplicate'] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

export const RelationInputSchema = z.object({
  type: z.enum(RELATION_TYPES),
  relatedIssueId: z.string().trim().min(1).max(128),
});

export interface RelationView {
  id: string;
  /** 从当前事项视角看到的规范化类型（反向边已取反）。 */
  type: RelationType;
  /** 当前事项 id。 */
  issueId: string;
  /** 对端事项 id。 */
  relatedIssueId: string;
  relatedIdentifier: string;
  relatedTitle: string;
  /** TAN-11008：outgoing=本事项发出，incoming=对方发出。 */
  direction: 'outgoing' | 'incoming';
  createdAt: string;
}

export const CommentInputSchema = z.object({
  body: z.string().trim().min(1).max(10_000),
});

export interface CommentView {
  id: string;
  issueId: string;
  authorType: string;
  authorId: string;
  body: string;
  createdAt: string;
}
