/** 价格表：micro-USD / token（1e-6 USD），可被 usage_prices 表覆盖。 */

export interface ModelPrice {
  provider: string;
  model: string;
  /** 输入（prompt）每 token 的 micro-USD */
  inputMicroUsdPerToken: number;
  /** 输出（completion）每 token 的 micro-USD */
  outputMicroUsdPerToken: number;
}

/** 内置价格（USD / 1M tokens 换算成 micro-USD/token）。 */
export const DEFAULT_PRICES: ModelPrice[] = [
  { provider: 'openai', model: 'gpt-4o', inputMicroUsdPerToken: 2.5, outputMicroUsdPerToken: 10 },
  { provider: 'openai', model: 'gpt-4o-mini', inputMicroUsdPerToken: 0.15, outputMicroUsdPerToken: 0.6 },
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    inputMicroUsdPerToken: 3,
    outputMicroUsdPerToken: 15,
  },
  { provider: 'deepseek', model: 'deepseek-chat', inputMicroUsdPerToken: 0.27, outputMicroUsdPerToken: 1.1 },
  { provider: 'google', model: 'gemini-2.5-pro', inputMicroUsdPerToken: 1.25, outputMicroUsdPerToken: 10 },
  { provider: 'dashscope', model: 'qwen-max', inputMicroUsdPerToken: 1.6, outputMicroUsdPerToken: 6.4 },
];

/** 找不到价格时按最贵的档兜底并标记，避免把费用算成 0。 */
export const FALLBACK_PRICE: Omit<ModelPrice, 'provider' | 'model'> = {
  inputMicroUsdPerToken: 3,
  outputMicroUsdPerToken: 15,
};

export interface CostInput {
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

export interface CostResult {
  costMicroUsd: number;
  priced: boolean;
  price: ModelPrice;
}

export function findPrice(
  prices: ModelPrice[],
  provider: string,
  model: string,
): ModelPrice | undefined {
  const exact = prices.find((price) => price.provider === provider && price.model === model);
  if (exact) return exact;
  // 型号带日期/后缀时按前缀匹配（gpt-4o-2024-08-06 → gpt-4o）
  return prices
    .filter((price) => price.provider === provider)
    .sort((a, b) => b.model.length - a.model.length)
    .find((price) => model.startsWith(price.model));
}

export function computeCost(input: CostInput, prices: ModelPrice[] = DEFAULT_PRICES): CostResult {
  const found = findPrice(prices, input.provider, input.model);
  const price = found ?? {
    provider: input.provider,
    model: input.model,
    ...FALLBACK_PRICE,
  };
  const cost =
    input.promptTokens * price.inputMicroUsdPerToken +
    input.completionTokens * price.outputMicroUsdPerToken;
  return { costMicroUsd: Math.round(cost), priced: Boolean(found), price };
}

/** micro-USD → 展示货币。汇率仅用于展示（默认 7.2 CNY/USD）。 */
export function formatMoney(
  microUsd: number,
  currency: 'USD' | 'CNY' = 'USD',
  cnyPerUsd = 7.2,
): string {
  const usd = microUsd / 1_000_000;
  const value = currency === 'CNY' ? usd * cnyPerUsd : usd;
  return `${currency === 'CNY' ? '¥' : '$'}${value.toFixed(value < 0.01 ? 4 : 2)}`;
}

/** micro-USD → USD；保留 6 位小数，避免聚合展示出现浮点尾差。 */
export function microUsdToUsd(microUsd: number): number {
  return Math.round((microUsd / 1_000_000) * 1_000_000) / 1_000_000;
}

/** micro-USD → CNY；汇率只用于展示，不改变账本。 */
export function microUsdToCny(microUsd: number, cnyPerUsd = 7.2): number {
  return Math.round(((microUsd / 1_000_000) * cnyPerUsd) * 1_000_000) / 1_000_000;
}
