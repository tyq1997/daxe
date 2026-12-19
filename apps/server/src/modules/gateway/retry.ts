import { GatewayError } from './types.ts';

export interface RetryOptions {
  /** 最多重试次数（不含首次请求）；验收要求 429 自动重试 2 次。 */
  maxRetries?: number;
  /** 指数退避基准（毫秒）：delay = base * 2^attempt。 */
  baseDelayMs?: number;
  /** 等待实现，测试注入以避免真的睡。 */
  sleep?: (ms: number) => Promise<void>;
  /** 每次重试回调，用于记录日志与指标。 */
  onRetry?: (info: { attempt: number; delayMs: number; error: GatewayError }) => void;
}

export interface RetryOutcome<T> {
  value: T;
  attempts: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 对可重试错误做指数退避重试。
 *
 * 只重试 `retryable`（429 / 网络 / 5xx）；auth / context_length / 4xx 一律立刻抛出，
 * 避免把用户的错误请求放大成 N 倍上游流量。
 */
export async function withRetry<T>(
  action: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryOutcome<T>> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: GatewayError | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return { value: await action(attempt), attempts: attempt + 1 };
    } catch (error) {
      const normalized =
        error instanceof GatewayError
          ? error
          : new GatewayError('upstream', error instanceof Error ? error.message : String(error));
      lastError = normalized;
      if (!normalized.retryable || attempt === maxRetries) break;
      const delayMs = baseDelayMs * 2 ** attempt;
      options.onRetry?.({ attempt: attempt + 1, delayMs, error: normalized });
      await sleep(delayMs);
    }
  }

  throw lastError ?? new GatewayError('upstream', '上游请求失败');
}