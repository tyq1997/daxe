/**
 * TAN-11108：平台已经确认的模型别名规则。
 *
 * 写入服务与只读目录必须共用同一份规则：否则 hy4-flash / hy4flash 会被写成两条
 * 投影，字段按原始键撕裂，读取端才归并已经太晚。未知供应商 ID 保持原样输出，
 * 不能靠宽松归一化把不同模型误合并。
 */

const WORKBUDDY_MODEL_IDS = new Map([
  ['hy4flash', 'hy4-flash'],
  ['hy4-flash', 'hy4-flash'],
]);

export function isWorkBuddyPlatform(platform: string): boolean {
  return (
    platform === 'workbuddy' ||
    platform === 'workbuddy-cloud' ||
    platform === 'workbuddy-localassistant'
  );
}

export function canonicalModelId(platform: string, modelId: string): string {
  if (!isWorkBuddyPlatform(platform)) return modelId;
  return WORKBUDDY_MODEL_IDS.get(modelId.toLowerCase()) ?? modelId;
}

/** 能力状态、事件 schema 与可清除字段由写入服务和只读目录共用。 */
export const CAPABILITY_STATES = [
  'unverified',
  'configured',
  'ready',
  'unavailable',
  'error',
] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export const MODEL_CATALOG_EVIDENCE_SCHEMA = 'daex.model-catalog.v1' as const;
export const MODEL_CATALOG_EVIDENCE_SCHEMA_V2 = 'daex.model-catalog.v2' as const;

export const MODEL_CATALOG_CLEARABLE_FIELDS = [
  'alias',
  'profile',
  'tiers',
  'billingSource',
  'price',
  'verification',
] as const;
export type ModelCatalogClearableField = (typeof MODEL_CATALOG_CLEARABLE_FIELDS)[number];
