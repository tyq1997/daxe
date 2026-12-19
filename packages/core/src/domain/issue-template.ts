import { z } from 'zod';
import { TEMPLATE_WARNING_ACTIONS } from './issue-template-model.ts';

// 类型与纯函数放在无 zod 的 model 中，Web 可按需引用而不下载 schema 运行时。
// 这里继续导出全部符号，保持既有 `@daex/core/issue-templates` 契约不变。
export * from './issue-template-model.ts';

export const IssueTemplateFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, '字段 key 需以字母开头，仅含字母、数字和下划线');

export const CustomFieldValueSchema = z.union([
  z.string().max(2000),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const TemplateCustomFieldSchema = z
  .object({
    key: IssueTemplateFieldSchema,
    label: z.string().trim().min(1).max(120),
    type: z.enum(['text', 'textarea', 'select', 'number', 'date']),
    required: z.boolean().default(false),
    placeholder: z.string().max(200).optional(),
    options: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    defaultValue: CustomFieldValueSchema.optional(),
    /** 模板字段自身归档：应用时不写入事项，但保留替换提示，便于恢复。 */
    archived: z.boolean().default(false),
    replacedBy: IssueTemplateFieldSchema.optional(),
  })
  .strict()
  .refine((field) => field.type !== 'select' || (field.options?.length ?? 0) > 0, {
    message: 'select 自定义字段必须提供 options',
    path: ['options'],
  });

export const IssueTemplateValuesSchema = z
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
    /** key 为自定义字段 key；null 表示显式清空。 */
    customFieldValues: z.record(z.string(), CustomFieldValueSchema).optional(),
  })
  .strict()
  .refine((values) => (values.assigneeType == null) === (values.assigneeId == null), {
    message: 'assigneeType 与 assigneeId 必须同时提供或同时为空',
    path: ['assigneeId'],
  });

export const ArchivedTemplateFieldSchema = z
  .object({
    key: IssueTemplateFieldSchema,
    replacedBy: IssueTemplateFieldSchema.optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const TeamTemplatePolicySchema = z
  .object({
    /** 团队允许模板预填的字段；自定义字段需显式列入。 */
    allowedFields: z.array(IssueTemplateFieldSchema).min(1).max(100),
    /** 已归档字段：应用中保留可恢复提示，替换字段可自动引导。 */
    archivedFields: z.array(ArchivedTemplateFieldSchema).max(100).default([]),
  })
  .strict();

export const IssueTemplateSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).nullable().default(null),
    /** null = 工作区模板；非 null = 团队模板。 */
    teamId: z.string().trim().min(1).max(128).nullable(),
    isActive: z.boolean().default(true),
    isDefault: z.boolean().default(false),
    values: IssueTemplateValuesSchema.default({}),
    customFields: z.array(TemplateCustomFieldSchema).max(50).default([]),
    createdBy: z.string().trim().min(1).max(128).default('local-user'),
    createdAt: z.string(),
    updatedAt: z.string(),
    version: z.number().int().min(1),
  })
  .strict();

export const TemplateWarningSchema = z
  .object({
    code: z.enum([
      'TEMPLATE_TEAM_MISMATCH',
      'FIELD_ARCHIVED',
      'FIELD_NOT_ALLOWED',
      'TEMPLATE_INACTIVE',
    ]),
    field: z.string().optional(),
    message: z.string(),
    recoverable: z.boolean(),
    hint: z.string(),
    action: z.enum(TEMPLATE_WARNING_ACTIONS).optional(),
    replacedBy: z.string().optional(),
  })
  .strict();

export const TemplateValidationIssueSchema = z
  .object({ field: z.string(), message: z.string() })
  .strict();
