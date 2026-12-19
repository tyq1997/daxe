import type {
  ArchivedTemplateField,
  CustomFieldValue,
  IssueTemplateValues,
  TemplateCustomField,
  TemplateCustomFieldType,
} from '@daex/core/issue-templates-pure';

const FIELD_KEY = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const FIELD_TYPES: readonly TemplateCustomFieldType[] = ['text', 'textarea', 'select', 'number', 'date'];
const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(prefix: string, detail = '格式错误'): never {
  throw new Error(`${prefix}：${detail}`);
}

function parseFieldKey(value: unknown, prefix: string): string {
  if (typeof value !== 'string') invalid(prefix);
  const key = value.trim();
  if (key.length < 1 || key.length > 64 || !FIELD_KEY.test(key)) invalid(prefix);
  return key;
}

function parseCustomValue(value: unknown, prefix: string): CustomFieldValue {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 2000) invalid(prefix);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(prefix);
    return value;
  }
  return invalid(prefix);
}

function parseCustomField(value: unknown): TemplateCustomField {
  const prefix = '自定义表单 JSON 无效';
  if (!isRecord(value)) invalid(prefix);
  const allowed = ['key', 'label', 'type', 'required', 'placeholder', 'options', 'defaultValue', 'archived', 'replacedBy'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid(prefix);
  const key = parseFieldKey(value.key, prefix);
  if (typeof value.label !== 'string') invalid(prefix);
  const label = value.label.trim();
  if (label.length < 1 || label.length > 120) invalid(prefix);
  const type = FIELD_TYPES.find((candidate) => candidate === value.type);
  if (!type) invalid(prefix);
  const required = value.required === undefined ? false : value.required;
  if (typeof required !== 'boolean') invalid(prefix);
  const archived = value.archived === undefined ? false : value.archived;
  if (typeof archived !== 'boolean') invalid(prefix);
  let placeholder: string | undefined;
  if (value.placeholder !== undefined) {
    if (typeof value.placeholder !== 'string' || value.placeholder.length > 200) invalid(prefix);
    placeholder = value.placeholder;
  }
  let options: string[] | undefined;
  if (value.options !== undefined) {
    if (!Array.isArray(value.options) || value.options.length > 30) invalid(prefix);
    options = value.options.map((option) => {
      if (typeof option !== 'string') invalid(prefix);
      const trimmed = option.trim();
      if (trimmed.length < 1 || trimmed.length > 120) invalid(prefix);
      return trimmed;
    });
  }
  if (type === 'select' && (options?.length ?? 0) === 0) invalid(prefix, 'select 自定义字段必须提供 options');
  let defaultValue: CustomFieldValue | undefined;
  if (value.defaultValue !== undefined) defaultValue = parseCustomValue(value.defaultValue, prefix);
  let replacedBy: string | undefined;
  if (value.replacedBy !== undefined) replacedBy = parseFieldKey(value.replacedBy, prefix);
  return {
    key,
    label,
    type,
    required,
    archived,
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(replacedBy !== undefined ? { replacedBy } : {}),
  };
}

export function customFieldsFromText(text: string): TemplateCustomField[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error('自定义表单 JSON 无效：JSON 格式错误');
  }
  if (!Array.isArray(raw)) throw new Error('自定义表单 JSON 无效：应为数组');
  if (raw.length > 50) throw new Error('自定义表单 JSON 无效：最多 50 个字段');
  return raw.map(parseCustomField);
}

function parseArchivedField(value: unknown): ArchivedTemplateField {
  const prefix = '归档字段 JSON 无效';
  if (!isRecord(value)) invalid(prefix);
  if (Object.keys(value).some((key) => !['key', 'replacedBy', 'reason'].includes(key))) invalid(prefix);
  const key = parseFieldKey(value.key, prefix);
  let replacedBy: string | undefined;
  if (value.replacedBy !== undefined) replacedBy = parseFieldKey(value.replacedBy, prefix);
  let reason: string | undefined;
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string' || value.reason.length > 500) invalid(prefix);
    reason = value.reason;
  }
  return {
    key,
    ...(replacedBy !== undefined ? { replacedBy } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function archivedFieldsFromText(text: string): ArchivedTemplateField[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error('归档字段 JSON 无效：JSON 格式错误');
  }
  if (!Array.isArray(raw)) throw new Error('归档字段 JSON 无效：应为数组');
  if (raw.length > 100) throw new Error('归档字段 JSON 无效：最多 100 个字段');
  return raw.map(parseArchivedField);
}

function trimmedString(value: unknown, prefix: string, max: number): string {
  if (typeof value !== 'string') invalid(prefix);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) invalid(prefix);
  return trimmed;
}

function parseDateTimeOffset(value: unknown, prefix: string): string {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) {
    invalid(prefix);
  }
  return value;
}

/** 与 IssueTemplateValuesSchema 的字段规则保持一致，用于保存前校验预填值。 */
export function validateIssueTemplateValues(candidate: IssueTemplateValues): IssueTemplateValues {
  const prefix = '模板预填值无效';
  const allowed = [
    'title', 'description', 'state', 'priority', 'assigneeType', 'assigneeId',
    'labelIds', 'projectId', 'estimate', 'dueAt', 'customFieldValues',
  ];
  if (Object.keys(candidate).some((key) => !allowed.includes(key))) invalid(prefix);
  const out: IssueTemplateValues = {};
  if (candidate.title !== undefined) out.title = trimmedString(candidate.title, prefix, 500);
  if (candidate.description !== undefined) {
    if (typeof candidate.description !== 'string' || candidate.description.length > 100_000) invalid(prefix);
    out.description = candidate.description;
  }
  if (candidate.state !== undefined) out.state = trimmedString(candidate.state, prefix, 64);
  if (candidate.priority !== undefined) {
    if (!PRIORITIES.includes(candidate.priority)) invalid(prefix);
    out.priority = candidate.priority;
  }
  if (candidate.assigneeType !== undefined) {
    if (candidate.assigneeType !== 'user' && candidate.assigneeType !== 'agent' && candidate.assigneeType !== null) {
      invalid(prefix);
    }
    out.assigneeType = candidate.assigneeType;
  }
  if (candidate.assigneeId !== undefined) {
    out.assigneeId = candidate.assigneeId === null ? null : trimmedString(candidate.assigneeId, prefix, 128);
  }
  if (candidate.labelIds !== undefined) {
    if (!Array.isArray(candidate.labelIds) || candidate.labelIds.length > 50) invalid(prefix);
    out.labelIds = candidate.labelIds.map((id) => trimmedString(id, prefix, 128));
  }
  if (candidate.projectId !== undefined) {
    out.projectId = candidate.projectId === null ? null : trimmedString(candidate.projectId, prefix, 128);
  }
  if (candidate.estimate !== undefined) {
    const estimate = candidate.estimate;
    if (estimate !== null && (!Number.isInteger(estimate) || estimate < 0 || estimate > 100)) invalid(prefix);
    out.estimate = estimate;
  }
  if (candidate.dueAt !== undefined) {
    out.dueAt = candidate.dueAt === null ? null : parseDateTimeOffset(candidate.dueAt, prefix);
  }
  if (candidate.customFieldValues !== undefined) {
    if (!isRecord(candidate.customFieldValues)) invalid(prefix);
    const values: Record<string, CustomFieldValue> = {};
    for (const [key, value] of Object.entries(candidate.customFieldValues)) {
      values[key] = parseCustomValue(value, prefix);
    }
    out.customFieldValues = values;
  }
  if ((out.assigneeType == null) !== (out.assigneeId == null)) {
    invalid(prefix, 'assigneeType 与 assigneeId 必须同时提供或同时为空');
  }
  return out;
}
