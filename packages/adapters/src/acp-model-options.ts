import type { NativeChatSettings } from './codex-chat.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function acpSelect(options: unknown, category: 'model' | 'thought_level' | 'mode') {
  const config = (Array.isArray(options) ? options : []).find((item): item is Record<string, unknown> =>
    isRecord(item) && item['type'] === 'select' && (item['category'] === category ||
      (!item['category'] && (category !== 'thought_level' ? item['id'] === category :
        ['effort', 'reasoning_effort', 'thought_level'].includes(String(item['id']))))));
  const id = text(config?.['id']);
  if (!id) return undefined;
  const choices = new Map<string, { id: string; label: string; description?: string; group?: string }>();
  for (const item of (Array.isArray(config?.['options']) ? config['options'] : [])) {
    if (!isRecord(item)) continue;
    const nested = Array.isArray(item['options']) ? item['options'] : null;
    const group = nested ? text(item['name']) ?? text(item['group']) : undefined;
    for (const choice of nested ?? [item]) {
      if (!isRecord(choice)) continue;
      const value = text(choice['value']);
      const description = text(choice['description']);
      if (value) choices.set(value, { id: value, label: text(choice['name']) || value,
        ...(description ? { description } : {}), ...(group ? { group } : {}) });
    }
  }
  return { id, current: text(config?.['currentValue']), choices: [...choices.values()] };
}

export function acpModelSettings(options: unknown): NativeChatSettings {
  const model = acpSelect(options, 'model');
  const effort = acpSelect(options, 'thought_level');
  return {
    models: (model?.choices ?? []).map((option) => ({
      ...option, efforts: option.id === model?.current ? effort?.choices ?? [] : [],
    })),
    currentModel: model?.current,
    currentEffort: effort?.current,
  };
}
