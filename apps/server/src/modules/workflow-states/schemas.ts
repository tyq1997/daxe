import { z } from 'zod';
import { ISSUE_STATES, IssueStateKeySchema } from '../issues/schemas.ts';

/** 旧版内置六态，作为新团队默认配置与旧数据回退；不再是状态 key 的上限。 */
export const LEGACY_ISSUE_STATES = ISSUE_STATES;
export const StateKey = IssueStateKeySchema;
export type WorkflowStateKey = string;

/** Linear 语义的五种状态类别；进度与看板分组按类别而非 key 判断。 */
export const WORKFLOW_STATE_CATEGORIES = [
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
] as const;
export type WorkflowStateCategory = (typeof WORKFLOW_STATE_CATEGORIES)[number];

const TeamId = z.string().trim().min(1).max(128);
const Category = z.enum(WORKFLOW_STATE_CATEGORIES);
const Name = z.string().trim().min(1).max(100);
const Color = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'color 需为 #RRGGBB')
  .optional();

export const ListWorkflowStatesQuerySchema = z.object({
  teamId: TeamId,
});
export type ListWorkflowStatesQuery = z.infer<typeof ListWorkflowStatesQuerySchema>;

export const CreateWorkflowStateSchema = z
  .object({
    teamId: TeamId,
    key: StateKey,
    name: Name,
    category: Category,
    position: z.number().int().min(0).max(10_000),
    color: Color,
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    replacesKey: StateKey.nullable().optional(),
  })
  .strict();
export type CreateWorkflowStateInput = z.infer<typeof CreateWorkflowStateSchema>;

export const UpdateWorkflowStateSchema = z
  .object({
    name: Name.optional(),
    category: Category.optional(),
    position: z.number().int().min(0).max(10_000).optional(),
    color: Color.optional(),
    /** 停用（false）时会把在用事项迁移到 replacesKey 并写活动记录。 */
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    replacesKey: StateKey.nullable().optional(),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0, { message: '至少提供一个待更新字段' });
export type UpdateWorkflowStateInput = z.infer<typeof UpdateWorkflowStateSchema>;

export interface WorkflowStateView {
  id: string;
  teamId: string;
  key: WorkflowStateKey;
  name: string;
  category: WorkflowStateCategory;
  position: number;
  color: string;
  isActive: boolean;
  isDefault: boolean;
  replacesKey: WorkflowStateKey | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** 停用本次迁移的事项摘要（仅停用响应携带）。 */
  transitions?: WorkflowStateTransition[];
}

export interface WorkflowStateTransition {
  issueId: string;
  identifier: string;
  from: WorkflowStateKey;
  to: WorkflowStateKey;
}

export class WorkflowStateServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;

  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR',
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'WorkflowStateServiceError';
    this.code = code;
    this.details = details;
  }
}
