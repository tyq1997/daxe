import { loadProviderRegistry } from '@daex/core';
import { GatewayError } from '../gateway/types.ts';
import type { RoutingStore } from './store.ts';
import {
  estimateCost,
  RoutingError,
  type RoutePlan,
  type RouteRequest,
  type RouteRule,
  type RouteTarget,
  type RoutingHit,
} from './types.ts';

export interface ModelInfo {
  contextWindow: number;
  price: { inputPerMTok: number; outputPerMTok: number };
}

/** 从 `@daex/core` 注册表取模型元数据（contextWindow / price）；未知返回 undefined。 */
export type ModelLookup = (provider: string, model: string) => ModelInfo | undefined;

export interface RoutingDeps {
  store: RoutingStore;
  lookup: ModelLookup;
  /** 单次调用：成功返回结果，失败抛 GatewayError（或其它 Error）。 */
  complete: (target: RouteTarget, request: RouteRequest) => Promise<unknown>;
  now?: () => Date;
  onHit?: (hit: RoutingHit) => void;
}

interface ResolvedTarget extends RouteTarget {
  contextWindow: number;
  price: { inputPerMTok: number; outputPerMTok: number };
}

const DEFAULT_CONTEXT = 32_768;
const DEFAULT_PRICE = { inputPerMTok: 0, outputPerMTok: 0 };

/**
 * 模型路由器。
 *
 * 顺序：规则匹配 → 预算检查（超预算直接拒绝）→ 上下文窗口过滤（超限换大窗口）→
 * 依次尝试主模型与 fallback（429/网络/上游失败自动降级，结果标注 usedFallback）。
 */
export class ModelRouter {
  private readonly deps: RoutingDeps;

  constructor(deps: RoutingDeps) {
    this.deps = deps;
  }

  private resolve(target: RouteTarget): ResolvedTarget {
    const info = this.deps.lookup(target.provider, target.model);
    const contextWindow = target.contextWindow ?? info?.contextWindow ?? DEFAULT_CONTEXT;
    const price = target.price ?? info?.price ?? DEFAULT_PRICE;
    return { ...target, contextWindow, price };
  }

  /** 是否配置了任何规则；空配置时 /v1 应直连网关（保持旧行为）。 */
  hasRules(): boolean {
    try {
      const config = this.deps.store.get();
      return Boolean(config.defaultRule) || config.rules.length > 0;
    } catch {
      // 配置损坏时也按无规则处理，避免把网关打挂。
      return false;
    }
  }

  /** 只做规划：返回实际会尝试的链、原因、预估成本；超预算抛 BUDGET_EXCEEDED。 */
  plan(request: RouteRequest): RoutePlan {
    const config = this.deps.store.get();
    const rule = this.deps.store.matchRule(config, request.agentId, request.taskType);
    if (!rule) {
      throw new RoutingError('NO_MODEL_FITS', '没有可用的路由规则：请在设置页配置默认模型');
    }

    const resolved = [rule.target, ...rule.fallback].map((target) => this.resolve(target));
    const needed = request.estimatedInputTokens + request.maxOutputTokens;
    const limit = rule.maxContextTokens ?? Number.POSITIVE_INFINITY;

    const skipped: Array<{ provider: string; model: string; reason: string }> = [];
    const chain = resolved.filter((target) => {
      if (target.contextWindow < needed || target.contextWindow < request.estimatedInputTokens) {
        skipped.push({
          provider: target.provider,
          model: target.model,
          reason: `context_window ${target.contextWindow} < 需要 ${needed}`,
        });
        return false;
      }
      if (target.contextWindow > limit) {
        skipped.push({
          provider: target.provider,
          model: target.model,
          reason: `超出规则上下文上限 ${limit}`,
        });
        return false;
      }
      return true;
    });

    if (chain.length === 0) {
      throw new RoutingError('NO_MODEL_FITS', `没有模型的上下文窗口能容纳 ${needed} tokens`, { skipped });
    }

    const primary = chain[0] as ResolvedTarget;
    const estimatedCostUsd = estimateCost(primary.price, request.estimatedInputTokens, request.maxOutputTokens);
    if (rule.maxCostUsd !== undefined && estimatedCostUsd > rule.maxCostUsd) {
      throw new RoutingError(
        'BUDGET_EXCEEDED',
        `预计单次成本 $${estimatedCostUsd.toFixed(4)} 超过预算 $${rule.maxCostUsd}（模型 ${primary.provider}/${primary.model}）`,
        { estimatedCostUsd, maxCostUsd: rule.maxCostUsd },
      );
    }

    const originalPrimary = this.resolve(rule.target);
    const reason: RoutePlan['reason'] =
      chain.length === resolved.length
        ? request.agentId || request.taskType
          ? 'primary'
          : 'default'
        : originalPrimary.contextWindow < needed
          ? 'context_window'
          : 'primary';

    return { ruleId: rule.id, chain, reason, estimatedCostUsd, skipped };
  }

  /**
   * 执行：沿链尝试。
   *
   * 降级条件：`GatewayError` 的 rate_limit / network / upstream / context_length（换更大窗口），
   * 以及 auth 之外的任意 Error；全部失败时抛出最后一个错误。
   */
  async execute<T>(
    request: RouteRequest,
    call: (target: RouteTarget) => Promise<T>,
  ): Promise<{
    value: T;
    plan: RoutePlan;
    provider: string;
    model: string;
    usedFallback: boolean;
    attempts: Array<{ provider: string; model: string; code?: string; message?: string }>;
  }> {
    const plan = this.plan(request);
    const attempts: Array<{ provider: string; model: string; code?: string; message?: string }> = [];
    let authError: GatewayError | undefined;

    for (const [index, target] of plan.chain.entries()) {
      try {
        const value = await call(target);
        const usedFallback = index > 0;
        const hit: RoutingHit = {
          at: (this.deps.now?.() ?? new Date()).toISOString(),
          ruleId: plan.ruleId,
          ...(request.agentId ? { agentId: request.agentId } : {}),
          ...(request.taskType ? { taskType: request.taskType } : {}),
          provider: target.provider,
          model: target.model,
          usedFallback,
          attempts: attempts.length + 1,
          reason: usedFallback ? 'fallback' : plan.reason,
          estimatedCostUsd: plan.estimatedCostUsd,
        };
        this.deps.store.recordHit(hit);
        this.deps.onHit?.(hit);
        return { value, plan, provider: target.provider, model: target.model, usedFallback, attempts };
      } catch (error) {
        const gateway = error instanceof GatewayError ? error : undefined;
        attempts.push({
          provider: target.provider,
          model: target.model,
          ...(gateway ? { code: gateway.code } : { message: (error as Error).message }),
        });
        // 鉴权错误换模型也没用：记住原始错误，循环结束后原样抛出（保留 401/错误码）。
        if (gateway?.code === 'auth') {
          authError = gateway;
          break;
        }
      }
    }

    if (authError) throw authError;

    const last = attempts.at(-1);
    throw new GatewayError(
      'upstream',
      `所有模型均失败（${attempts.length} 次）：${attempts
        .map((attempt) => `${attempt.provider}/${attempt.model}${attempt.code ? ` ${attempt.code}` : ''}`)
        .join(' → ')}`,
      { provider: last?.provider },
    );
  }

  /** 便捷方法：直接跑一次并返回带标注的结果。 */
  async complete<T>(request: RouteRequest, call: (target: RouteTarget) => Promise<T>) {
    return this.execute(request, call);
  }
}

/** 供测试/上层使用的规则摘要（不回传密钥）。 */
export function summarizeRule(rule: RouteRule): string {
  return `${rule.agentId ?? '*'} / ${rule.taskType ?? '*'} → ${rule.target.provider}/${rule.target.model} (+${rule.fallback.length} fallback)`;
}

/**
 * 用 `@daex/core` 的模型注册表补 contextWindow / price。
 *
 * 注册表只读（catalog.json），加载一次即可；未知 provider/model 返回 undefined，
 * 由调用方回退到默认值或规则里显式写的值。
 */
export function createRegistryLookup(): ModelLookup {
  const cache = new Map<string, ModelInfo>();
  let loaded = false;
  return (provider, model) => {
    const key = `${provider}/${model}`;
    if (cache.has(key)) return cache.get(key);
    if (!loaded) {
      loaded = true;
      try {
        const registry = loadProviderRegistry();
        for (const entry of registry.list()) {
          for (const item of entry.models) {
            cache.set(`${entry.id}/${item.id}`, {
              contextWindow: item.contextWindow,
              price: { inputPerMTok: item.price.inputPerMTok, outputPerMTok: item.price.outputPerMTok },
            });
          }
        }
      } catch {
        // 注册表缺失时按未知处理，规则可显式覆盖。
      }
    }
    return cache.get(key);
  };
}
