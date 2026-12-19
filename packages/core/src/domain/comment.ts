import { z } from 'zod';
import { IdSchema, RichTextSchema, TimestampSchema } from './common.ts';
import { AssigneeSchema } from './issue.ts';

export const CommentSchema = z.object({
  id: IdSchema,
  issueId: IdSchema,
  author: AssigneeSchema,
  body: RichTextSchema,
  parentId: IdSchema.nullable().default(null),
  editedAt: TimestampSchema.nullable().default(null),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Comment = z.infer<typeof CommentSchema>;

/** 活动流：字段级变更审计，UI 用它渲染「谁把状态从 A 改成 B」。 */
export const ActivityKindSchema = z.enum([
  'issue.created',
  'issue.updated',
  'issue.state_changed',
  'issue.priority_changed',
  'issue.assignee_changed',
  'issue.commented',
  'issue.linked',
  'issue.deleted',
  'run.started',
  'run.finished',
  'approval.requested',
  'approval.decided',
]);
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

export const FieldChangeSchema = z.object({
  field: z.string().min(1).max(64),
  from: z.unknown().nullable(),
  to: z.unknown().nullable(),
});
export type FieldChange = z.infer<typeof FieldChangeSchema>;

export const ActivitySchema = z.object({
  id: IdSchema,
  kind: ActivityKindSchema,
  actor: AssigneeSchema,
  issueId: IdSchema.nullable().default(null),
  changes: z.array(FieldChangeSchema).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: TimestampSchema,
});
export type Activity = z.infer<typeof ActivitySchema>;

export const RelationTypeSchema = z.enum([
  'blocks',
  'blocked_by',
  'relates_to',
  'duplicates',
  'duplicated_by',
]);
export type RelationType = z.infer<typeof RelationTypeSchema>;

/** 反向关系：写入一条关系时同时维护对向，避免只查一半。 */
export const REVERSE_RELATION: Record<RelationType, RelationType> = {
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  relates_to: 'relates_to',
  duplicates: 'duplicated_by',
  duplicated_by: 'duplicates',
};

export const RelationSchema = z.object({
  id: IdSchema,
  type: RelationTypeSchema,
  issueId: IdSchema,
  relatedIssueId: IdSchema,
  createdBy: AssigneeSchema,
  createdAt: TimestampSchema,
});
export type Relation = z.infer<typeof RelationSchema>;
