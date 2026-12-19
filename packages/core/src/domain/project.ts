import { z } from 'zod';
import { IdSchema, RichTextSchema, SlugSchema, TimestampSchema } from './common.ts';
import { IssuePrioritySchema, IssueStateSchema } from './issue.ts';

export const LabelSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(64),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, '颜色必须是 #RRGGBB')
    .default('#6B6B72'),
  description: z.string().max(500).optional(),
  teamId: IdSchema.nullable().default(null),
});
export type Label = z.infer<typeof LabelSchema>;

export const MilestoneSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  description: RichTextSchema.optional(),
  targetDate: TimestampSchema.nullable().default(null),
  progress: z.number().min(0).max(1).default(0),
  projectId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Milestone = z.infer<typeof MilestoneSchema>;

export const CycleSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  number: z.number().int().positive(),
  startsAt: TimestampSchema,
  endsAt: TimestampSchema,
  teamId: IdSchema,
  progress: z.number().min(0).max(1).default(0),
});
export type Cycle = z.infer<typeof CycleSchema>;

/**
 * 项目：支持默认智能体与智能体池。
 *
 * `inheritAgentOnNewIssue` 为 true 时，新建 issue 自动继承 `defaultAgentId`；
 * 为 false 则留空等人指派——这是产品明确要求的开关，不要让 UI 自己推断。
 */
export const ProjectSchema = z
  .object({
    id: IdSchema,
    name: z.string().min(1).max(120),
    slug: SlugSchema,
    description: RichTextSchema.optional(),
    state: z.enum(['planned', 'in_progress', 'completed', 'canceled']).default('planned'),
    defaultAgentId: IdSchema.nullable().default(null),
    agentPool: z.array(IdSchema).default([]),
    inheritAgentOnNewIssue: z.boolean().default(true),
    leadId: IdSchema.nullable().default(null),
    startAt: TimestampSchema.nullable().default(null),
    targetAt: TimestampSchema.nullable().default(null),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .refine((p) => p.defaultAgentId === null || p.agentPool.includes(p.defaultAgentId), {
    message: 'defaultAgentId 必须在 agentPool 中',
    path: ['defaultAgentId'],
  })
  .refine((p) => p.defaultAgentId === null || p.inheritAgentOnNewIssue !== undefined, {
    message: '设置了 defaultAgentId 就必须明确 inheritAgentOnNewIssue',
    path: ['inheritAgentOnNewIssue'],
  });
export type Project = z.infer<typeof ProjectSchema>;

/** 新建 Issue 时按项目规则解析默认 assignee。 */
export function resolveDefaultAssignee(project: Pick<Project, 'defaultAgentId' | 'inheritAgentOnNewIssue'>): {
  type: 'agent';
  id: string;
} | null {
  if (!project.inheritAgentOnNewIssue || !project.defaultAgentId) return null;
  return { type: 'agent', id: project.defaultAgentId };
}

export const TeamSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  key: z
    .string()
    .min(2)
    .max(8)
    .regex(/^[A-Z][A-Z0-9]*$/, 'team key 必须是大写字母开头的大写字母/数字'),
  icon: z.string().max(8).optional(),
  createdAt: TimestampSchema,
});
export type Team = z.infer<typeof TeamSchema>;

/** 状态计数视图：项目/里程碑页的聚合，避免前端自己 reduce 出错。 */
export const IssueStateCountSchema = z.record(IssueStateSchema, z.number().int().min(0));
export type IssueStateCount = z.infer<typeof IssueStateCountSchema>;

export const IssueStatsSchema = z.object({
  projectId: IdSchema.nullable(),
  milestoneId: IdSchema.nullable(),
  counts: IssueStateCountSchema,
  priorityCounts: z.record(IssuePrioritySchema, z.number().int().min(0)),
  updatedAt: TimestampSchema,
});
export type IssueStats = z.infer<typeof IssueStatsSchema>;
