import { z } from 'zod';
import {
  ArchivedTemplateFieldSchema,
  CustomFieldValueSchema,
  IssueTemplateFieldSchema,
  IssueTemplateValuesSchema,
  TemplateCustomFieldSchema,
  type IssueTemplate,
  type TeamTemplatePolicy,
  type TemplateWarning,
} from '@daex/core/issue-templates';

export const TemplateScopeSchema = z.enum(['effective', 'team', 'workspace']);
export type TemplateScope = z.infer<typeof TemplateScopeSchema>;

const IdSchema = z.string().trim().min(1).max(128);
const BooleanStringSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1');

export const ListIssueTemplatesQuerySchema = z
  .object({
    teamId: IdSchema.optional(),
    scope: TemplateScopeSchema.default('effective'),
    includeInactive: BooleanStringSchema.optional(),
    query: z.string().trim().max(120).optional(),
  })
  .strict();
export type ListIssueTemplatesQuery = z.infer<typeof ListIssueTemplatesQuerySchema>;

export const CreateIssueTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).nullable().optional(),
    teamId: IdSchema.nullable().optional(),
    values: IssueTemplateValuesSchema.default({}),
    customFields: z.array(TemplateCustomFieldSchema).max(50).default([]),
    isActive: z.boolean().default(true),
    isDefault: z.boolean().default(false),
  })
  .strict();
export type CreateIssueTemplateInput = z.infer<typeof CreateIssueTemplateSchema>;

export const UpdateIssueTemplateSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).nullable().optional(),
    values: IssueTemplateValuesSchema.optional(),
    customFields: z.array(TemplateCustomFieldSchema).max(50).optional(),
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();
export type UpdateIssueTemplateInput = z.infer<typeof UpdateIssueTemplateSchema>;

export const CopyIssueTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** 省略 = 保持源作用域；null = 复制到工作区；字符串 = 复制到目标团队。 */
    teamId: IdSchema.nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
  })
  .strict();
export type CopyIssueTemplateInput = z.infer<typeof CopyIssueTemplateSchema>;

export const VersionBodySchema = z.object({ version: z.number().int().min(1) }).strict();

/** 应用模板时的项目上下文/当前表单值；不与 refined 基础 schema 叠加 .partial()。 */
export const ApplyContextSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(100_000).optional(),
    state: z.string().trim().min(1).max(64).optional(),
    priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
    assigneeType: z.enum(['user', 'agent']).nullable().optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    estimate: z.number().int().min(0).max(100).nullable().optional(),
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    customFieldValues: z.record(z.string(), CustomFieldValueSchema).optional(),
    teamId: IdSchema.optional(),
  })
  .strict();
export type ApplyContext = z.infer<typeof ApplyContextSchema>;

export const ApplyIssueTemplateSchema = z
  .object({
    teamId: IdSchema,
    projectContext: ApplyContextSchema.optional(),
    current: ApplyContextSchema.optional(),
    editedFields: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  })
  .strict();
export type ApplyIssueTemplateInput = z.infer<typeof ApplyIssueTemplateSchema>;

export const TeamTemplatePolicyUpdateSchema = z
  .object({
    allowedFields: z.array(IssueTemplateFieldSchema).min(1).max(100),
    archivedFields: z.array(ArchivedTemplateFieldSchema).max(100).default([]),
  })
  .strict();
export type TeamTemplatePolicyUpdate = z.infer<typeof TeamTemplatePolicyUpdateSchema>;

export const ArchiveTemplateFieldSchema = z
  .object({
    replacedBy: IssueTemplateFieldSchema.optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type ArchiveTemplateFieldInput = z.infer<typeof ArchiveTemplateFieldSchema>;

export interface IssueTemplateView extends IssueTemplate {
  source: 'team' | 'workspace' | 'inherited';
}

export interface IssueTemplateMutationResult {
  template: IssueTemplateView;
  warnings: TemplateWarning[];
}

export interface TeamPolicyResult {
  teamId: string;
  policy: TeamTemplatePolicy;
}

export class IssueTemplateServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;

  constructor(code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR', message: string, details?: unknown) {
    super(message);
    this.name = 'IssueTemplateServiceError';
    this.code = code;
    this.details = details;
  }
}
