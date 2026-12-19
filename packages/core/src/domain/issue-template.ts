import { z } from 'zod';

/**
 * TAN-11012：团队/工作区事项模板的共享领域模型。
 *
 * 服务端负责持久化与权限，Web 负责应用/切换模板；两端的字段合并与可恢复提示
 * 必须走同一份纯函数，避免「管理页可见」与「建单弹窗可用」出现口径漂移。
 */
export const ISSUE_TEMPLATE_STANDARD_FIELDS = [
  'title',
  'description',
  'state',
  'priority',
  'assigneeType',
  'assigneeId',
  'labelIds',
  'projectId',
  'estimate',
  'dueAt',
] as const;

export type IssueTemplateStandardField = (typeof ISSUE_TEMPLATE_STANDARD_FIELDS)[number];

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
export type CustomFieldValue = z.infer<typeof CustomFieldValueSchema>;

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
export type TemplateCustomField = z.infer<typeof TemplateCustomFieldSchema>;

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
export type IssueTemplateValues = z.infer<typeof IssueTemplateValuesSchema>;

export const ArchivedTemplateFieldSchema = z
  .object({
    key: IssueTemplateFieldSchema,
    replacedBy: IssueTemplateFieldSchema.optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();
export type ArchivedTemplateField = z.infer<typeof ArchivedTemplateFieldSchema>;

export const TeamTemplatePolicySchema = z
  .object({
    /** 团队允许模板预填的字段；自定义字段需显式列入。 */
    allowedFields: z.array(IssueTemplateFieldSchema).min(1).max(100),
    /** 已归档字段：应用中保留可恢复提示，替换字段可自动引导。 */
    archivedFields: z.array(ArchivedTemplateFieldSchema).max(100).default([]),
  })
  .strict();
export type TeamTemplatePolicy = z.infer<typeof TeamTemplatePolicySchema>;

export function defaultTeamTemplatePolicy(): TeamTemplatePolicy {
  return {
    allowedFields: [...ISSUE_TEMPLATE_STANDARD_FIELDS],
    archivedFields: [],
  };
}

export function normalizeTeamTemplatePolicy(input: unknown): TeamTemplatePolicy {
  const parsed = TeamTemplatePolicySchema.safeParse(input);
  if (!parsed.success) return defaultTeamTemplatePolicy();
  const archived = new Set(parsed.data.archivedFields.map((field) => field.key));
  return {
    allowedFields: [...new Set(parsed.data.allowedFields)].filter((key) => !archived.has(key)),
    archivedFields: parsed.data.archivedFields,
  };
}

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
export type IssueTemplate = z.infer<typeof IssueTemplateSchema>;

export const TEMPLATE_WARNING_ACTIONS = [
  'copy-to-team',
  'restore-field',
  'update-team-policy',
] as const;
export type TemplateWarningAction = (typeof TEMPLATE_WARNING_ACTIONS)[number];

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
export type TemplateWarning = z.infer<typeof TemplateWarningSchema>;

export const TemplateValidationIssueSchema = z
  .object({ field: z.string(), message: z.string() })
  .strict();
export type TemplateValidationIssue = z.infer<typeof TemplateValidationIssueSchema>;

export interface IssueTemplateApplication {
  templateId: string;
  templateName: string;
  teamId: string;
  values: IssueTemplateValues;
  customFields: TemplateCustomField[];
  warnings: TemplateWarning[];
  errors: TemplateValidationIssue[];
  canSubmit: boolean;
}

export type IssueTemplateContext = Partial<IssueTemplateValues> & { teamId?: string };

export interface ApplyIssueTemplateInput {
  template: IssueTemplate;
  policy: TeamTemplatePolicy;
  teamId: string;
  /** 项目上下文优先于模板预填；用户已编辑字段优先于项目上下文。 */
  projectContext?: IssueTemplateContext;
  current?: IssueTemplateContext;
  editedFields?: string[];
}

function customFieldLabel(fields: TemplateCustomField[], key: string): string {
  return fields.find((field) => field.key === key)?.label ?? key;
}

function isFilled(value: CustomFieldValue | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function archivedHint(field: ArchivedTemplateField): string {
  const replacement = field.replacedBy ? `请改用「${field.replacedBy}」，或恢复字段配置` : '请恢复字段配置或编辑模板';
  const reason = field.reason ? `（${field.reason}）` : '';
  return `字段「${field.key}」已归档${reason}；${replacement}。`;
}

function warn(
  warnings: TemplateWarning[],
  warning: Omit<TemplateWarning, 'recoverable'> & { recoverable?: boolean },
): void {
  warnings.push({ recoverable: true, ...warning });
}

/**
 * 应用/切换模板：
 * - 合并优先级：用户已编辑字段 > 项目上下文 > 模板预填；
 * - 仅保留当前团队允许且未归档的字段；
 * - 字段被归档、换团队、字段不在允许清单时都给出可恢复提示；
 * - 标题与自定义表单必填项给出可定位的错误，阻止静默建单。
 */
export function applyIssueTemplate(input: ApplyIssueTemplateInput): IssueTemplateApplication {
  const policy = normalizeTeamTemplatePolicy(input.policy);
  const archived = new Map(policy.archivedFields.map((field) => [field.key, field]));
  const allowed = new Set(policy.allowedFields.filter((key) => !archived.has(key)));
  const edited = new Set(input.editedFields ?? []);
  const projectContext = input.projectContext ?? {};
  const current = input.current ?? {};
  const merged: Record<string, unknown> = { ...input.template.values };

  for (const key of ISSUE_TEMPLATE_STANDARD_FIELDS) {
    const contextValue = projectContext[key];
    if (contextValue !== undefined) merged[key] = contextValue;
    const currentValue = current[key];
    if (edited.has(key) && currentValue !== undefined) merged[key] = currentValue;
  }

  const customValues: Record<string, CustomFieldValue> = {
    ...(input.template.values.customFieldValues ?? {}),
  };
  for (const [key, value] of Object.entries(projectContext.customFieldValues ?? {})) {
    customValues[key] = value;
  }
  for (const [key, value] of Object.entries(current.customFieldValues ?? {})) {
    if (edited.has(`custom:${key}`)) customValues[key] = value;
  }
  if (edited.has('customFieldValues') && current.customFieldValues !== undefined) {
    for (const [key, value] of Object.entries(current.customFieldValues)) customValues[key] = value;
  }
  merged['customFieldValues'] = customValues;

  const warnings: TemplateWarning[] = [];
  const warned = new Set<string>();
  if (input.template.teamId && input.template.teamId !== input.teamId) {
    warn(warnings, {
      code: 'TEMPLATE_TEAM_MISMATCH',
      message: `模板属于另一个团队（${input.template.teamId}），已按当前团队字段规则应用`,
      hint: '把模板复制到当前团队并补齐字段，即可恢复完整预填内容。',
      action: 'copy-to-team',
    });
  }
  if (!input.template.isActive) {
    warn(warnings, {
      code: 'TEMPLATE_INACTIVE',
      message: '模板已停用，仅用于查看或恢复',
      hint: '启用模板或复制为新模板后再应用。',
      action: 'copy-to-team',
    });
  }

  const warnField = (key: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    const archivedField = archived.get(key);
    if (archivedField) {
      warn(warnings, {
        code: 'FIELD_ARCHIVED',
        field: key,
        message: `模板字段「${customFieldLabel(input.template.customFields, key)}」已归档`,
        hint: archivedHint(archivedField),
        action: 'restore-field',
        ...(archivedField.replacedBy ? { replacedBy: archivedField.replacedBy } : {}),
      });
      return;
    }
    warn(warnings, {
      code: 'FIELD_NOT_ALLOWED',
      field: key,
      message: `当前团队不允许模板字段「${customFieldLabel(input.template.customFields, key)}」`,
      hint: '在团队字段策略中启用该字段，或把模板复制到允许该字段的团队。',
      action: 'update-team-policy',
    });
  };

  for (const key of Object.keys(merged)) {
    if (key === 'customFieldValues' || key === 'title') continue;
    if (!allowed.has(key) || archived.has(key)) {
      warnField(key);
      delete merged[key];
      if (key === 'description') merged[key] = '';
    }
  }

  // assigneeType/assigneeId 必须成对进入建单 API；任一字段被策略过滤时两者都清空。
  const assigneeType = merged['assigneeType'];
  const assigneeId = merged['assigneeId'];
  if (
    assigneeType === undefined ||
    assigneeType === null ||
    assigneeId === undefined ||
    assigneeId === null
  ) {
    delete merged['assigneeType'];
    delete merged['assigneeId'];
  }

  const customFields: TemplateCustomField[] = [];
  for (const field of input.template.customFields) {
    if (field.archived) {
      warnField(field.key);
      continue;
    }
    if (!allowed.has(field.key) || archived.has(field.key)) {
      warnField(field.key);
      delete customValues[field.key];
      continue;
    }
    customFields.push(field);
  }
  for (const key of Object.keys(customValues)) {
    const field = input.template.customFields.find((item) => item.key === key);
    if (!field || field.archived || !allowed.has(key) || archived.has(key)) {
      warnField(key);
      delete customValues[key];
    }
  }

  const errors: TemplateValidationIssue[] = [];
  const title = typeof merged['title'] === 'string' ? merged['title'].trim() : '';
  if (!title) errors.push({ field: 'title', message: '请填写事项标题' });
  for (const field of customFields) {
    if (!field.required) continue;
    if (!isFilled(customValues[field.key])) {
      errors.push({ field: `custom:${field.key}`, message: `请填写「${field.label}」` });
    }
    if (field.type === 'select' && field.options && isFilled(customValues[field.key])) {
      const value = String(customValues[field.key]);
      if (!field.options.includes(value)) {
        errors.push({ field: `custom:${field.key}`, message: `「${field.label}」必须是下拉选项之一` });
      }
    }
  }

  return {
    templateId: input.template.id,
    templateName: input.template.name,
    teamId: input.teamId,
    values: merged as IssueTemplateValues,
    customFields,
    warnings,
    errors,
    canSubmit: errors.length === 0 && input.template.isActive,
  };
}

export interface TemplateFieldViolation {
  field: string;
  message: string;
  hint: string;
  recoverable: boolean;
  replacedBy?: string;
}

/** 团队模板创建/编辑时做严格字段校验；工作区模板在应用到具体团队时再过滤。 */
export function templateFieldViolations(
  template: Pick<IssueTemplate, 'values' | 'customFields'>,
  policy: TeamTemplatePolicy,
): TemplateFieldViolation[] {
  const normalized = normalizeTeamTemplatePolicy(policy);
  const archived = new Map(normalized.archivedFields.map((field) => [field.key, field]));
  const allowed = new Set(normalized.allowedFields.filter((key) => !archived.has(key)));
  const violations: TemplateFieldViolation[] = [];
  const seen = new Set<string>();
  const add = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const archivedField = archived.get(key);
    if (archivedField) {
      violations.push({
        field: key,
        message: `字段「${key}」已归档`,
        hint: archivedHint(archivedField),
        recoverable: true,
        ...(archivedField.replacedBy ? { replacedBy: archivedField.replacedBy } : {}),
      });
      return;
    }
    if (!allowed.has(key)) {
      violations.push({
        field: key,
        message: `团队不允许字段「${key}」`,
        hint: '请在团队字段策略中启用该字段，或移除模板中的该字段。',
        recoverable: true,
      });
    }
  };
  for (const key of Object.keys(template.values)) {
    if (key === 'customFieldValues') continue;
    add(key);
  }
  for (const key of Object.keys(template.values.customFieldValues ?? {})) add(key);
  for (const field of template.customFields) add(field.key);
  return violations;
}

/** 复制到另一团队/工作区时过滤不可用字段，并返回恢复提示。 */
export function sanitizeTemplateForPolicy(
  template: Pick<IssueTemplate, 'values' | 'customFields'>,
  policy: TeamTemplatePolicy,
): { values: IssueTemplateValues; customFields: TemplateCustomField[]; warnings: TemplateWarning[] } {
  const preview = applyIssueTemplate({
    template: {
      id: 'preview',
      name: 'preview',
      description: null,
      teamId: null,
      isActive: true,
      isDefault: false,
      values: template.values,
      customFields: template.customFields,
      createdBy: 'local-user',
      createdAt: '',
      updatedAt: '',
      version: 1,
    },
    policy,
    teamId: 'preview-team',
  });
  return {
    values: preview.values,
    customFields: preview.customFields,
    warnings: preview.warnings.filter((warning) => warning.field !== undefined),
  };
}

/** 去掉上一次提交前追加的自定义表单段落，避免重复校验时反复叠加。 */
export function stripCustomFieldSummary(description: string | undefined): string {
  return (description ?? '').split('\n### 自定义表单\n')[0]?.trim() ?? '';
}

/** 把自定义表单以纯文本 Markdown 追加到描述；建单 API 无需新增持久化列。 */
export function appendCustomFieldSummary(
  description: string | undefined,
  fields: TemplateCustomField[],
  values: Record<string, CustomFieldValue>,
): string {
  const lines = fields
    .filter((field) => !field.archived && isFilled(values[field.key]))
    .map((field) => `- ${field.label}：${String(values[field.key]).trim()}`);
  const base = (description ?? '').trim();
  if (lines.length === 0) return base;
  return `${base}${base ? '\n\n' : ''}### 自定义表单\n${lines.join('\n')}`;
}
