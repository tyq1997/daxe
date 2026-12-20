const DSH_PROVIDER_GROUPS: Readonly<Record<string, string>> = {
  'deepseek-account': 'DeepSeek 账号',
  'deepseek-official': 'DeepSeek 官方 API',
  'volcengine-ark': '火山方舟',
};

const KNOWN_MODEL_LABELS: Readonly<Record<string, string>> = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash-261017': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'deepseek-v4-flash': 'deepseek-v4-flash',
  'deepseek-chat': 'DeepSeek-Chat',
  'deepseek-reasoner': 'DeepSeek-Reasoner',
  hy4flash: 'Hy4 flash 付费版',
  'hy4flash-free': 'Hy4 flash 免费版',
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高（Extra High）',
  max: 'Max',
  ultra: 'Ultra',
};

function parseModelTuple(modelId: string): { provider: string; model: string } | null {
  const trimmed = modelId.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length >= 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].trim() &&
      parsed[1].trim()
    ) {
      return { provider: parsed[0].trim(), model: parsed[1].trim() };
    }
  } catch {
    // 非 JSON 元组格式按普通字符串处理
  }
  return null;
}

export function formatModelDisplay(
  id: string,
  rawLabel?: string,
  rawGroup?: string,
): { label: string; group?: string } {
  const cleanId = id.trim();
  const cleanLabel = rawLabel?.trim() || '';
  const cleanGroup = rawGroup?.trim() || '';
  const tuple = parseModelTuple(cleanId);
  if (tuple) {
    const group = DSH_PROVIDER_GROUPS[tuple.provider] ?? (cleanGroup || tuple.provider);
    const hasCustomLabel = Boolean(cleanLabel && cleanLabel !== cleanId && cleanLabel !== tuple.model);
    const label = hasCustomLabel ? cleanLabel : (KNOWN_MODEL_LABELS[tuple.model] ?? tuple.model);
    return { label, group };
  }
  const known = KNOWN_MODEL_LABELS[cleanId];
  if (known && (!cleanLabel || cleanLabel === cleanId)) {
    return { label: known, ...(cleanGroup ? { group: DSH_PROVIDER_GROUPS[cleanGroup] ?? cleanGroup } : {}) };
  }
  return {
    label: cleanLabel || cleanId,
    ...(cleanGroup ? { group: DSH_PROVIDER_GROUPS[cleanGroup] ?? cleanGroup } : {}),
  };
}

export function formatModelLabel(id?: string | null, rawLabel?: string, includeGroup = false): string {
  if (!id?.trim()) return rawLabel?.trim() || '';
  const display = formatModelDisplay(id, rawLabel);
  if (includeGroup && display.group) return `${display.label} · ${display.group}`;
  return display.label;
}

export function formatEffortLabel(id: string, rawLabel?: string): string {
  const cleanId = id.trim();
  const cleanLabel = rawLabel?.trim() || '';
  const lower = cleanId.toLowerCase();
  const localized = EFFORT_LABELS[lower];
  if (localized && (!cleanLabel || cleanLabel.toLowerCase() === lower)) {
    return localized;
  }
  return cleanLabel || cleanId;
}
