import { z } from 'zod';

/**
 * 模型路由（M4-5）：agentId / taskType → 主模型 + 降级链。
 *
 * 设计要点：
 * - 规则存 JSON（`DAEX_ROUTING_PATH`，默认 `~/.daex/routing.json`），按 mtime 热加载，改完即生效、不重启；
 * - 目标可显式给 contextWindow / price，缺省从 `@daex/core` 的模型注册表补齐；
 * - 预算、上下文超限、失败降级都在 `ModelRouter` 里判定，网关只负责单次调用。
 */

export const PriceSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
});

export const RouteTargetSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  /** 上下文窗口（token）；缺省从注册表取。 */
  contextWindow: z.number().int().positive().optional(),
  /** 单价（美元/百万 token）；缺省从注册表取。 */
  price: PriceSchema.optional(),
});
export type RouteTarget = z.infer<typeof RouteTargetSchema>;

export const RouteRuleSchema = z.object({
  id: z.string().trim().min(1),
  /** 可选匹配条件；都不填即“兜底规则”。 */
  agentId: z.string().trim().min(1).optional(),
  taskType: z.string().trim().min(1).optional(),
  target: RouteTargetSchema,
  fallback: z.array(RouteTargetSchema).default([]),
  /** 单次请求预算（美元）；超出直接拒绝。 */
  maxCostUsd: z.number().positive().optional(),
  /** 规则级上下文上限；与模型窗口取更小值。 */
  maxContextTokens: z.number().int().positive().optional(),
});
export type RouteRule = z.infer<typeof RouteRuleSchema>;

export const RoutingConfigSchema = z.object({
  version: z.literal(1).default(1),
  /** 未命中任何规则时使用；可省略（则回退到第一条规则）。 */
  defaultRule: RouteRuleSchema.optional(),
  rules: z.array(RouteRuleSchema).default([]),
});
export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

export const RouteRequestSchema = z.object({
  agentId: z.string().trim().min(1).optional(),
  taskType: z.string().trim().min(1).optional(),
  estimatedInputTokens: z.number().int().nonnegative().default(0),
  maxOutputTokens: z.number().int().nonnegative().default(1024),
});
export type RouteRequest = z.infer<typeof RouteRequestSchema>;

export interface RoutePlan {
  ruleId: string;
  /** 主模型 + 降级链（已按上下文窗口过滤/排序）。 */
  chain: Array<RouteTarget & { contextWindow: number; price: { inputPerMTok: number; outputPerMTok: number } }>;
  reason: 'primary' | 'context_window' | 'budget' | 'default';
  estimatedCostUsd: number;
  /** 被跳过的目标及原因（便于日志/UI 解释）。 */
  skipped: Array<{ provider: string; model: string; reason: string }>;
}

export class RoutingError extends Error {
  readonly code: 'BUDGET_EXCEEDED' | 'NO_MODEL_FITS' | 'INVALID_CONFIG';
  readonly details?: unknown;

  constructor(code: RoutingError['code'], message: string, details?: unknown) {
    super(message);
    this.name = 'RoutingError';
    this.code = code;
    this.details = details;
  }
}

export interface RoutingHit {
  at: string;
  ruleId: string;
  agentId?: string;
  taskType?: string;
  provider: string;
  model: string;
  usedFallback: boolean;
  attempts: number;
  reason: string;
  estimatedCostUsd?: number;
}

/** 单次调用后的计费（按实际 usage 重算）。 */
export function costOf(
  price: { inputPerMTok: number; outputPerMTok: number },
  usage: { inputTokens?: number; outputTokens?: number },
): number {
  const input = (usage.inputTokens ?? 0) / 1_000_000;
  const output = (usage.outputTokens ?? 0) / 1_000_000;
  return Number((input * price.inputPerMTok + output * price.outputPerMTok).toFixed(6));
}

/** 预估计费：输入 token + 最大输出 token。 */
export function estimateCost(
  price: { inputPerMTok: number; outputPerMTok: number },
  estimatedInputTokens: number,
  maxOutputTokens: number,
): number {
  return costOf(price, { inputTokens: estimatedInputTokens, outputTokens: maxOutputTokens });
}