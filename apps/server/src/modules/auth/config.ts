/**
 * JWT 签名密钥解析（M7-1 返工）：
 *
 * - 生产（NODE_ENV=production）必须显式 `DAEX_AUTH_SECRET`，缺失或 <32 字节直接启动失败（fail-closed）；
 * - 显式配置但过短同样失败（任何环境），不再回退 AUTH_TOKEN / 静态默认串；
 * - 非生产未配置时，使用进程级随机密钥（仅本地开发；重启即失效，不可预测，不能跨实例复用）；
 * - `DAEX_AUTH_SECRET_PREVIOUS` 支持轮换窗口：签发用新密钥，校验同时接受旧密钥。
 */

import { randomBytes } from 'node:crypto';

export const MIN_SECRET_BYTES = 32;

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

export interface AuthSecrets {
  /** 当前签名密钥（必须 ≥32 字节）。 */
  current: string;
  /** 轮换期间仍可验签的旧密钥。 */
  previous: string[];
  /** 是否使用开发期随机密钥（true 时重启会失效）。 */
  ephemeral: boolean;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function requireStrong(value: string, source: string): string {
  if (byteLength(value) < MIN_SECRET_BYTES) {
    throw new AuthConfigError(`${source} 至少 ${MIN_SECRET_BYTES} 字节（当前 ${byteLength(value)}）`);
  }
  return value;
}

export function resolveAuthSecrets(env: NodeJS.ProcessEnv = process.env): AuthSecrets {
  const configured = env['DAEX_AUTH_SECRET']?.trim();
  const previousRaw = env['DAEX_AUTH_SECRET_PREVIOUS']?.trim();
  const previous = previousRaw
    ? previousRaw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => requireStrong(item, 'DAEX_AUTH_SECRET_PREVIOUS'))
    : [];

  if (configured) {
    return { current: requireStrong(configured, 'DAEX_AUTH_SECRET'), previous, ephemeral: false };
  }
  if (previous.length > 0) {
    throw new AuthConfigError('配置了 DAEX_AUTH_SECRET_PREVIOUS 但缺少 DAEX_AUTH_SECRET');
  }
  if (env['NODE_ENV'] === 'production') {
    throw new AuthConfigError('生产环境必须设置 DAEX_AUTH_SECRET（≥32 字节随机值）');
  }
  return { current: randomBytes(32).toString('hex'), previous: [], ephemeral: true };
}