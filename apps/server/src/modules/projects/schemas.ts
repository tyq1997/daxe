import { z } from 'zod';

export const ProjectStateSchema = z.enum(['planned', 'in_progress', 'completed', 'canceled']);
export const ProjectPrioritySchema = z.enum(['none', 'low', 'medium', 'high', 'urgent']);
export const ProjectHealthSchema = z.enum(['on_track', 'at_risk', 'off_track']);
/** AND-6：项目成员角色沿用团队角色词表。 */
export const ProjectMemberRoleSchema = z.enum(['owner', 'admin', 'member', 'viewer']);

export const CreateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug 只能是小写字母、数字与连字符'),
    description: z.string().max(10_000).optional(),
    state: ProjectStateSchema.optional(),
    priority: ProjectPrioritySchema.optional(),
    health: ProjectHealthSchema.optional(),
    leadId: z.string().trim().min(1).max(128).nullable().optional(),
    startAt: z.string().datetime({ offset: true }).nullable().optional(),
    targetAt: z.string().datetime({ offset: true }).nullable().optional(),
    /** 主团队；省略时取 teamIds 第一项。 */
    teamId: z.string().trim().min(1).max(128).nullable().optional(),
    /** 完整团队归属集合；省略时只使用 teamId。 */
    teamIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    /** TAN-11015：初始项目标签，须为可见且作用域允许的项目标签。 */
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    /** TAN-11014：创建时保存的人类项目成员；负责人会自动加入。 */
    memberIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  })
  .strict();

export const UpdateProjectSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(10_000).nullable().optional(),
    state: ProjectStateSchema.optional(),
    priority: ProjectPrioritySchema.optional(),
    health: ProjectHealthSchema.optional(),
    leadId: z.string().trim().min(1).max(128).nullable().optional(),
    startAt: z.string().datetime({ offset: true }).nullable().optional(),
    targetAt: z.string().datetime({ offset: true }).nullable().optional(),
    teamId: z.string().trim().min(1).max(128).nullable().optional(),
    teamIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    /** 移除仍有事项的团队时必须显式确认解绑，避免静默丢失关联。 */
    detachRemovedTeamIssues: z.boolean().optional(),
    /** TAN-11015：覆盖可编辑的项目标签；停用/不可见关联保留（不传则保留原值）。 */
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    /** TAN-11015：归档 / 取消归档。 */
    archived: z.boolean().optional(),
  })
  .strict();

export const CreateMilestoneSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(10_000).nullable().optional(),
    targetAt: z.string().datetime({ offset: true }).nullable().optional(),
    state: z.enum(['open', 'done', 'canceled']).optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

export const UpdateMilestoneSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(10_000).nullable().optional(),
    targetAt: z.string().datetime({ offset: true }).nullable().optional(),
    state: z.enum(['open', 'done', 'canceled']).optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

/** TAN-11019：重排必须给出本项目全部里程碑，且顺序不能重复。 */
export const ReorderMilestonesSchema = z
  .object({
    ids: z.array(z.string().trim().min(1).max(128)).min(1).max(200),
  })
  .strict();

export interface ProjectView {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  state: string;
  priority: string;
  health: string;
  leadId: string | null;
  startAt: string | null;
  targetAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** TAN-11020：最近一次人工更新的时间；列表与详情共用，不各自推导。 */
  lastUpdateAt: string | null;
  /** 超过 14 天没有人工更新且项目仍在进行中。 */
  healthStale: boolean;
  /** 目标日已过、项目未完成且完成率不足 100%。 */
  dueReminder: boolean;
  issueCounts: { total: number; done: number; canceled: number };
  startedIssueCount: number;
  progressPercent: number;
  /** 兼容字段：主团队，等于 primaryTeamId。 */
  teamId: string | null;
  primaryTeamId: string | null;
  /** 项目可见的全部团队 ID（同一项目在多个团队中保持同一 ID）。 */
  teamIds: string[];
  teamNames: Record<string, string>;
  /** TAN-11015：项目标签摘要（独立于事项标签）。 */
  labels: Array<{ id: string; name: string; color: string; teamId: string | null }>;
  labelIds: string[];
  archivedAt: string | null;
  defaultAgentId: string | null;
  autoAssignNewIssues: boolean;
  /** 项目智能体摘要（列表卡片展示头像/状态/当前任务数）。 */
  agents: Array<{ id: string; name: string; role: string; status: string; activeRuns: number }>;
  /** TAN-11014：已保存的人类项目成员，与 Agent 成员池分开。 */
  memberIds: string[];
  /** TAN-11018：当前身份是否可调整项目日期；列表与详情按团队角色下发。 */
  canEditDates?: boolean;
}

export interface ProjectMemberView {
  userId: string;
  name: string;
  email: string | null;
  /** 该用户在项目参与团队中的团队 ID；为空表示已离队。 */
  teams: string[];
  isLead: boolean;
  /** AND-6：项目内角色；负责人默认 owner。 */
  role: string;
  /** AND-6：成员行版本，角色变更用。 */
  version: number;
}

export interface ProjectMemberCandidate {
  userId: string;
  name: string;
  email: string | null;
  teams: string[];
}

export interface ProjectMembersView {
  projectId: string;
  leadId: string | null;
  items: ProjectMemberView[];
  candidates: ProjectMemberCandidate[];
  agents: Array<{ agentId: string; name: string; role: 'lead' | 'member'; status: string; activeRuns: number }>;
}

export const ReplaceProjectMembersSchema = z
  .object({
    memberIds: z.array(z.string().trim().min(1).max(128)).max(100),
    leadId: z.string().trim().min(1).max(128).nullable().optional(),
    /** AND-6：按 userId 指定成员角色；未指定的保留原角色（新成员默认 member）。 */
    roles: z.record(z.string().trim().min(1).max(128), ProjectMemberRoleSchema).optional(),
  })
  .strict();

export const AddProjectMemberSchema = z
  .object({
    userId: z.string().trim().min(1).max(128),
    role: ProjectMemberRoleSchema.optional(),
  })
  .strict();

export const UpdateProjectMemberRoleSchema = z
  .object({
    role: ProjectMemberRoleSchema,
    /** 提供时做乐观锁校验；冲突返回 409 与 latestVersion。 */
    version: z.number().int().min(1).optional(),
  })
  .strict();

export const UpdateProjectLeadSchema = z
  .object({ leadId: z.string().trim().min(1).max(128).nullable() })
  .strict();

export type ReplaceProjectMembersInput = z.infer<typeof ReplaceProjectMembersSchema>;

export const ProjectDependencyDirectionSchema = z.enum(['blocks', 'blocked_by']);

/** TAN-11016：direction 从当前项目视角描述关系。 */
export interface ProjectDependencyView {
  id: string;
  /** 当前项目 ID。 */
  projectId: string;
  /** 对端项目 ID。 */
  relatedProjectId: string;
  direction: 'blocks' | 'blocked_by';
  name: string;
  slug: string;
  state: string;
  priority: string;
  health: string;
  startAt: string | null;
  targetAt: string | null;
  /** completed/canceled 视作已归档，仅展示不参与新规划。 */
  archived: boolean;
  createdAt: string;
}

export interface ProjectDependencyList {
  items: ProjectDependencyView[];
  blockedBy: ProjectDependencyView[];
  blocks: ProjectDependencyView[];
}

export const CreateProjectDependencySchema = z
  .object({
    relatedProjectId: z.string().trim().min(1).max(128),
    direction: ProjectDependencyDirectionSchema,
  })
  .strict();

export type CreateProjectDependencyInput = z.infer<typeof CreateProjectDependencySchema>;


export const CreateProjectUpdateSchema = z
  .object({
    body: z.string().trim().min(1).max(10_000),
    health: ProjectHealthSchema.optional(),
    /** 是否记录选定通知对象（项目成员与负责人，不含作者）；不触发实际投递。显式 false 时为空列表。 */
    notify: z.boolean().optional(),
    /** TAN-11090：可选关联目标，必须是当前项目内、发布者有权访问的事项。 */
    issueId: z.string().trim().min(1).max(128).optional(),
    /** TAN-11090：可选关联目标，必须是当前项目内的里程碑。 */
    milestoneId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type CreateProjectUpdateInput = z.infer<typeof CreateProjectUpdateSchema>;

/** TAN-11020：编辑是追加更正事件，不覆盖原更新；version 指向被编辑事件。 */
export const EditProjectUpdateSchema = z
  .object({
    version: z.number().int().min(1),
    body: z.string().trim().min(1).max(10_000),
    health: ProjectHealthSchema.optional(),
    notify: z.boolean().optional(),
  })
  .strict();

export type EditProjectUpdateInput = z.infer<typeof EditProjectUpdateSchema>;

/** TAN-11020：撤销同样追加事件，并保留原更新与全部历史。 */
export const RevokeProjectUpdateSchema = z
  .object({
    version: z.number().int().min(1),
    reason: z.string().trim().max(1_000).optional(),
    notify: z.boolean().optional(),
  })
  .strict();

export type RevokeProjectUpdateInput = z.infer<typeof RevokeProjectUpdateSchema>;

export interface ProjectUpdateView {
  id: string;
  projectId: string;
  body: string;
  health: string;
  /** TAN-11016：update 为人工更新，dependency_* 为依赖变更；TAN-11020：update_edited / update_revoked。 */
  kind: string;
  authorId: string | null;
  /** 用户姓名由服务端 join，缺失时回退为 ID 或系统。 */
  authorName: string | null;
  /** 编辑/撤销事件指向的原事件 ID。 */
  supersedesId: string | null;
  /** 本次选定的通知对象（用户 ID），不含作者；仅保存对象，不代表已投递。 */
  selectedRecipientIds: string[];
  /** TAN-11090：关联目标的稳定 ID；详情字段按访问身份过滤后下发。 */
  milestoneId: string | null;
  milestoneName: string | null;
  milestoneAvailable: boolean;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  issueTeamId: string | null;
  issueArchived: boolean;
  issueAvailable: boolean;
  /** TAN-11090：none / available / archived / missing / forbidden，供界面给出可返回状态。 */
  issueState: 'none' | 'available' | 'archived' | 'missing' | 'forbidden';
  milestoneState: 'none' | 'available' | 'missing';
  createdAt: string;
  updatedAt: string;
  version: number;
  /** 是否可编辑/撤销：只读用户与作者之外的普通成员由前端据此隐藏操作。 */
  editable: boolean;
}

export interface MilestoneView {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  targetAt: string | null;
  state: string;
  position: number;
  version: number;
  issueCounts: { total: number; done: number };
  startedIssueCount: number;
  progressPercent: number;
  /** 目标日已过且未完成。 */
  overdue: boolean;
}

export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;
export type UpdateProjectInput = z.infer<typeof UpdateProjectSchema>;
export type CreateMilestoneInput = z.infer<typeof CreateMilestoneSchema>;
export type UpdateMilestoneInput = z.infer<typeof UpdateMilestoneSchema>;
export type ReorderMilestonesInput = z.infer<typeof ReorderMilestonesSchema>;
