/**
 * 事项模板纯模型与工具（不依赖 zod）。
 *
 * Web 端的模板预填/字段策略过滤只需要这些纯函数；zod schema 留在
 * issue-template.ts，避免浏览器为少量辅助函数下载整套 schema 运行时。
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

export type CustomFieldValue = string | number | boolean | null;

export type TemplateCustomFieldType = 'text' | 'textarea' | 'select' | 'number' | 'date';

export interface TemplateCustomField {
  key: string;
  label: string;
  type: TemplateCustomFieldType;
  required: boolean;
  placeholder?: string;
  options?: string[];
  defaultValue?: CustomFieldValue;
  /** 模板字段自身归档：应用时不写入事项，但保留替换提示，便于恢复。 */
  archived: boolean;
  replacedBy?: string;
}

export type IssueTemplatePriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';

export interface IssueTemplateValues {
  title?: string;
  description?: string;
  state?: string;
  priority?: IssueTemplatePriority;
  assigneeType?: 'user' | 'agent' | null;
  assigneeId?: string | null;
  labelIds?: string[];
  projectId?: string | null;
  estimate?: number | null;
  dueAt?: string | null;
  /** key 为自定义字段 key；null 表示显式清空。 */
  customFieldValues?: Record<string, CustomFieldValue>;
}

export interface ArchivedTemplateField {
  key: string;
  replacedBy?: string;
  reason?: string;
}

export interface TeamTemplatePolicy {
  /** 团队允许模板预填的字段；自定义字段需显式列入。 */
  allowedFields: string[];
  /** 已归档字段：应用中保留可恢复提示，替换字段可自动引导。 */
  archivedFields: ArchivedTemplateField[];
}

export interface IssueTemplate {
  id: string;
  name: string;
  description: string | null;
  /** null = 工作区模板；非 null = 团队模板。 */
  teamId: string | null;
  isActive: boolean;
  isDefault: boolean;
  values: IssueTemplateValues;
  customFields: TemplateCustomField[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export const TEMPLATE_WARNING_ACTIONS = [
  'copy-to-team',
  'restore-field',
  'update-team-policy',
] as const;
export type TemplateWarningAction = (typeof TEMPLATE_WARNING_ACTIONS)[number];

export interface TemplateWarning {
  code: 'TEMPLATE_TEAM_MISMATCH' | 'FIELD_ARCHIVED' | 'FIELD_NOT_ALLOWED' | 'TEMPLATE_INACTIVE';
  field?: string;
  message: string;
  recoverable: boolean;
  hint: string;
  action?: TemplateWarningAction;
  replacedBy?: string;
}

export interface TemplateValidationIssue {
  field: string;
  message: string;
}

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

export function defaultTeamTemplatePolicy(): TeamTemplatePolicy {
  return {
    allowedFields: [...ISSUE_TEMPLATE_STANDARD_FIELDS],
    archivedFields: [],
  };
}

const TEMPLATE_FIELD_KEY = /^[a-z][a-z0-9_]*$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function templateFieldKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return key.length >= 1 && key.length <= 64 && TEMPLATE_FIELD_KEY.test(key) ? key : null;
}

function parseArchivedField(value: unknown): ArchivedTemplateField | null {
  if (!isRecord(value)) return null;
  if (Object.keys(value).some((key) => !['key', 'replacedBy', 'reason'].includes(key))) return null;
  const key = templateFieldKey(value.key);
  if (!key) return null;
  let replacedBy: string | undefined;
  if (value.replacedBy !== undefined) {
    const parsed = templateFieldKey(value.replacedBy);
    if (!parsed) return null;
    replacedBy = parsed;
  }
  let reason: string | undefined;
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string' || value.reason.length > 500) return null;
    reason = value.reason;
  }
  return {
    key,
    ...(replacedBy !== undefined ? { replacedBy } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * 宽松归一化外部传入的团队字段策略：无效结构回退到默认策略，与旧 zod
 * safeParse 行为一致；Web 与 server 共用，避免两份规则漂移。
 */
export function normalizeTeamTemplatePolicy(input: unknown): TeamTemplatePolicy {
  if (!isRecord(input)) return defaultTeamTemplatePolicy();
  if (Object.keys(input).some((key) => !['allowedFields', 'archivedFields'].includes(key))) {
    return defaultTeamTemplatePolicy();
  }
  if (!Array.isArray(input.allowedFields)) return defaultTeamTemplatePolicy();
  if (input.allowedFields.length < 1 || input.allowedFields.length > 100) {
    return defaultTeamTemplatePolicy();
  }
  const allowedFields: string[] = [];
  for (const value of input.allowedFields) {
    const key = templateFieldKey(value);
    if (!key) return defaultTeamTemplatePolicy();
    allowedFields.push(key);
  }
  const archivedFields: ArchivedTemplateField[] = [];
  if (input.archivedFields !== undefined) {
    if (!Array.isArray(input.archivedFields) || input.archivedFields.length > 100) {
      return defaultTeamTemplatePolicy();
    }
    for (const value of input.archivedFields) {
      const parsed = parseArchivedField(value);
      if (!parsed) return defaultTeamTemplatePolicy();
      archivedFields.push(parsed);
    }
  }
  const archived = new Set(archivedFields.map((field) => field.key));
  return {
    allowedFields: [...new Set(allowedFields)].filter((key) => !archived.has(key)),
    archivedFields,
  };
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
