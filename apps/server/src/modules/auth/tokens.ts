/**
 * 最小 HS256 JWT（M7-1）：不引第三方库，签发/校验 access + refresh。
 *
 * payload 约定：
 * - sub: user id
 * - sid: session id
 * - typ: 'access' | 'refresh'
 * - iss: 'daex'
 * - aud: 'daex-web'
 * 校验时强制 alg=HS256、typ/iss/aud 匹配、exp 未过期，并支持密钥轮换（多个候选密钥）。
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export type TokenType = 'access' | 'refresh';

export const TOKEN_ISSUER = 'daex';
export const TOKEN_AUDIENCE = 'daex-web';

export interface TokenPayload {
  sub: string;
  sid: string;
  /** 唯一 id：保证同一秒内签发的 refresh 也不相同（轮换必须失效）。 */
  jti: string;
  typ: TokenType;
  iss: typeof TOKEN_ISSUER;
  aud: typeof TOKEN_AUDIENCE;
  iat: number;
  exp: number;
}

export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenError';
  }
}

const HEADER = { alg: 'HS256', typ: 'JWT' } as const;

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signature(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

export function signToken(
  input: { userId: string; sessionId: string; type: TokenType; ttlSeconds: number },
  secret: string,
  now: number = Date.now(),
): string {
  if (!secret) throw new TokenError('缺少签名密钥');
  const iat = Math.floor(now / 1000);
  const payload: TokenPayload = {
    sub: input.userId,
    sid: input.sessionId,
    jti: randomUUID(),
    typ: input.type,
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    iat,
    exp: iat + Math.max(1, Math.floor(input.ttlSeconds)),
  };
  const body = `${b64url(JSON.stringify(HEADER))}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${signature(body, secret)}`;
}

/**
 * 校验并返回 payload。
 * `secrets` 可传数组：按顺序尝试（当前密钥 + 轮换期旧密钥）。
 * 任何异常都转成 TokenError（调用方映射 401）。
 */
export function verifyToken(
  token: string,
  secrets: string | readonly string[],
  expectedType: TokenType,
  now: number = Date.now(),
): TokenPayload {
  const candidates = typeof secrets === 'string' ? [secrets] : secrets;
  if (candidates.length === 0 || candidates.some((secret) => !secret)) {
    throw new TokenError('缺少签名密钥');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('token 格式非法');
  const [headerB64, payloadB64, provided] = parts as [string, string, string];

  let header: { alg?: string; typ?: string };
  let payload: TokenPayload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as typeof header;
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as TokenPayload;
  } catch {
    throw new TokenError('token 无法解析');
  }
  if (header.alg !== 'HS256') throw new TokenError('不支持的签名算法');
  if (payload.iss !== TOKEN_ISSUER) throw new TokenError('签发方不匹配');
  if (payload.aud !== TOKEN_AUDIENCE) throw new TokenError('受众不匹配');
  if (payload.typ !== expectedType) throw new TokenError(`token 类型不匹配（期望 ${expectedType}）`);
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) throw new TokenError('token 已过期');
  if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
    throw new TokenError('token 缺少 sub/sid');
  }

  const providedBuf = Buffer.from(provided);
  const matched = candidates.some((secret) => {
    const expected = Buffer.from(signature(`${headerB64}.${payloadB64}`, secret));
    return expected.length === providedBuf.length && timingSafeEqual(expected, providedBuf);
  });
  if (!matched) throw new TokenError('签名不匹配');
  return payload;
}