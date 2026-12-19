import { z } from 'zod';
import { IdSchema, RichTextSchema, TimestampSchema } from './common.ts';

/**
 * Issue 状态机。
 *
 * Linear 风格六态；迁移表是唯一事实来源，服务端与 UI 都调用 `canTransition`，
 * 避免两边各写一套判断导致状态漂移。
 */
export const ISSUE_STATES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
] as const;

export const IssueStateSchema = z.enum(ISSUE_STATES);
export type IssueState = z.infer<typeof IssueStateSchema>;

/** 合法迁移表：key 为当前状态，value 为允许进入的状态。 */
export const ISSUE_STATE_TRANSITIONS: Record<IssueState, readonly IssueState[]> = {
  backlog: ['todo', 'canceled'],
  todo: ['backlog', 'in_progress', 'canceled'],
  in_progress: ['todo', 'in_review', 'canceled'],
  in_review: ['in_progress', 'done', 'canceled'],
  done: ['in_review'],
  canceled: ['backlog'],
};

export function canTransition(from: IssueState, to: IssueState): boolean {
  if (from === to) return false;
  return ISSUE_STATE_TRANSITIONS[from].includes(to);
}

/** 非法迁移直接抛错，message 里带出 from/to，方便定位。 */
export function assertTransition(from: IssueState, to: IssueState): void {
  if (!canTransition(from, to)) {
    throw new Error(`非法 Issue 状态迁移: ${from} -> ${to}`);
  }
}

export const IssuePrioritySchema = z.enum(['none', 'low', 'medium', 'high', 'urgent']);
export type IssuePriority = z.infer<typeof IssuePrioritySchema>;

/** 多态 assignee：人（user）或智能体（agent）。 */
export const AssigneeTypeSchema = z.enum(['user', 'agent']);
export type AssigneeType = z.infer<typeof AssigneeTypeSchema>;

export const AssigneeSchema = z.object({
  type: AssigneeTypeSchema,
  id: IdSchema,
});
export type Assignee = z.infer<typeof AssigneeSchema>;

export const IssueSchema = z.object({
  id: IdSchema,
  identifier: z.string().min(1).max(32), // TAN-123
  title: z.string().min(1).max(500),
  description: RichTextSchema.optional(),
  state: IssueStateSchema,
  priority: IssuePrioritySchema.default('none'),
  assignee: AssigneeSchema.nullable().default(null),
  creator: AssigneeSchema,
  teamId: IdSchema,
  projectId: IdSchema.nullable().default(null),
  milestoneId: IdSchema.nullable().default(null),
  cycleId: IdSchema.nullable().default(null),
  parentId: IdSchema.nullable().default(null),
  labelIds: z.array(IdSchema).default([]),
  estimate: z.number().int().min(0).max(100).nullable().default(null),
  dueAt: TimestampSchema.nullable().default(null),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  archivedAt: TimestampSchema.nullable().default(null),
});
export type Issue = z.infer<typeof IssueSchema>;

export const CreateIssueInputSchema = IssueSchema.pick({
  title: true,
  description: true,
  teamId: true,
  priority: true,
  assignee: true,
  projectId: true,
  milestoneId: true,
  parentId: true,
  labelIds: true,
  dueAt: true,
}).partial({
  description: true,
  priority: true,
  assignee: true,
  projectId: true,
  milestoneId: true,
  parentId: true,
  labelIds: true,
  dueAt: true,
});
export type CreateIssueInput = z.infer<typeof CreateIssueInputSchema>;

export const UpdateIssueInputSchema = CreateIssueInputSchema.partial().extend({
  state: IssueStateSchema.optional(),
});
export type UpdateIssueInput = z.infer<typeof UpdateIssueInputSchema>;
