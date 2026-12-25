/**
 * /api/auth/* 路由（M7-1）。
 *
 * - register/login/refresh/logout/me；
 * - sessions 列表/吊销（设备管理）；
 * - password/request-reset + password/reset（SMTP 可配）；
 * - IP+路由固定窗口限流（429）；登录连续失败锁定在 service 内。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuthError, type AuthService, type LoginContext } from './service.ts';
import type { Mailer } from './mailer.ts';
import {
  CloudSessionError,
  CloudTokenManager,
  type CloudSessionBridge,
} from './cloud-session.ts';

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export const DEFAULT_RATE_LIMITS: Record<string, RateLimitRule> = {
  register: { limit: 10, windowMs: 60_000 },
  login: { limit: 10, windowMs: 60_000 },
  refresh: { limit: 60, windowMs: 60_000 },
  'request-reset': { limit: 5, windowMs: 60_000 },
  'reset-password': { limit: 10, windowMs: 60_000 },
  'request-verification': { limit: 5, windowMs: 60_000 },
  'verify-email': { limit: 10, windowMs: 60_000 },
  'request-registration-code': { limit: 5, windowMs: 60_000 },
  'complete-registration': { limit: 10, windowMs: 60_000 },
};

export interface AuthRoutesDeps {
  service: () => AuthService;
  mailer: () => Mailer;
  /** 桌面端固定使用官网认证服务，其他服务默认使用本地账号库。 */
  centralAuthBaseUrl?: string;
  /** 当前账号的云端 JWT 会话；由 app.ts 按官网认证配置创建。 */
  cloudSession?: CloudTokenManager;
  /** 受保护凭据通道；测试注入内存实现，Electron 使用主进程桥。 */
  cloudSessionBridge?: CloudSessionBridge;
  rateLimits?: Record<string, RateLimitRule>;
  now?: () => number;
  /** 测试注入 client ip。 */
  ip?: (request: FastifyRequest) => string;
}

const EmailSchema = z.string().trim().min(3).max(320);
const PasswordSchema = z.string().min(8).max(200);

const RegisterSchema = z
  .object({
    email: EmailSchema,
    name: z.string().trim().min(1).max(120),
    password: PasswordSchema,
    deviceId: z.string().trim().max(128).optional(),
  })
  .strict();

const LoginSchema = z
  .object({
    email: EmailSchema,
    password: z.string().min(1).max(200),
    deviceId: z.string().trim().max(128).optional(),
  })
  .strict();

const RefreshSchema = z
  .object({
    refreshToken: z.string().min(10).max(4096),
    deviceId: z.string().trim().max(128).optional(),
  })
  .strict();

const ResetRequestSchema = z.object({ email: EmailSchema }).strict();
const VerifyEmailSchema = z.object({ email: EmailSchema, code: z.string().regex(/^\d{6}$/) }).strict();
const CompleteRegistrationSchema = RegisterSchema.omit({ deviceId: true }).extend({ code: VerifyEmailSchema.shape.code });
const ResetSchema = z
  .object({ token: z.string().min(16).max(256), password: PasswordSchema })
  .strict();
const RevokeSchema = z.object({ sessionId: z.string().uuid() }).strict();

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AuthError) {
    return reply.status(error.status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    });
  }
  if (error instanceof CloudSessionError) {
    return reply.status(error.status).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'INVALID_ARGUMENT',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  return reply.status(500).send({ error: { code: 'INTERNAL', message: '认证服务异常' } });
}

function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !/^Bearer\s+\S+$/i.test(header)) {
    throw new AuthError('UNAUTHORIZED', '需要登录', 401);
  }
  return header.replace(/^Bearer\s+/i, '');
}

/** 固定窗口限流：内存实现，单实例足够；多实例部署时应换 Redis。 */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly rules: Record<string, RateLimitRule>;
  private readonly now: () => number;

  constructor(rules: Record<string, RateLimitRule>, now: () => number = () => Date.now()) {
    this.rules = rules;
    this.now = now;
  }

  check(bucket: string, key: string): { allowed: boolean; retryAfterSec: number } {
    const rule = this.rules[bucket];
    if (!rule) return { allowed: true, retryAfterSec: 0 };
    const id = `${bucket}:${key}`;
    const now = this.now();
    const entry = this.hits.get(id);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(id, { count: 1, resetAt: now + rule.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }
    entry.count += 1;
    if (entry.count > rule.limit) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /** 测试/运维用：清空计数。 */
  reset(): void {
    this.hits.clear();
  }
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const limiter = new FixedWindowLimiter(deps.rateLimits ?? DEFAULT_RATE_LIMITS, deps.now);
  const ipOf = deps.ip ?? ((request: FastifyRequest) => request.ip);
  const configuredCentral = deps.centralAuthBaseUrl?.trim().replace(/\/+$/, '');
  const centralBase = configuredCentral === 'https://www.daxe.online' ? configuredCentral : undefined;
  const cloudSession =
    centralBase &&
    (deps.cloudSession ??
      new CloudTokenManager({
        centralBase,
        ...(deps.cloudSessionBridge ? { bridge: deps.cloudSessionBridge } : {}),
      }));

  const requestCentral = async (
    endpoint: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    if (!centralBase) throw new Error('线上认证服务未配置');
    try {
      const response = await fetch(`${centralBase}/api/auth/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    } catch {
      return {
        status: 502,
        body: { error: { code: 'AUTH_UPSTREAM_UNAVAILABLE', message: '线上认证服务暂时不可用，请稍后重试' } },
      };
    }
  };

  const centralUser = (body: unknown) => z.object({
    user: z.object({
      id: z.string().min(1),
      email: z.email(),
      name: z.string().min(1),
      emailVerified: z.literal(true),
      role: z.enum(['user', 'admin']).optional(),
    }),
  }).safeParse(body);

  const guard = (request: FastifyRequest, reply: FastifyReply, bucket: string): boolean => {
    const verdict = limiter.check(bucket, ipOf(request));
    if (!verdict.allowed) {
      reply
        .status(429)
        .header('retry-after', String(verdict.retryAfterSec))
        .send({ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } });
      return false;
    }
    return true;
  };

  const context = (request: FastifyRequest, deviceId?: string): LoginContext => ({
    ...(deviceId ? { deviceId } : {}),
    userAgent: request.headers['user-agent'] ?? null,
    ip: ipOf(request),
  });

  /** 官网返回双令牌时写入安全存储；缺失/不完整时保持未登录云端状态。 */
  const rememberCentralSession = async (body: unknown): Promise<void> => {
    if (!cloudSession) return;
    await cloudSession.saveFromCentral(body);
  };

  app.post('/api/auth/register/request-code', async (request, reply) => {
    if (!guard(request, reply, 'request-registration-code')) return reply;
    try {
      const body = ResetRequestSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('register/request-code', body);
        return reply.status(central.status).send(central.body);
      }
      await deps.service().requestRegistrationCode(body.email, deps.mailer());
      return reply.send({ ok: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/register/complete', async (request, reply) => {
    if (!guard(request, reply, 'complete-registration')) return reply;
    try {
      const body = CompleteRegistrationSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('register/complete', body);
        if (central.status >= 200 && central.status < 300) {
          const identity = centralUser(central.body);
          if (!identity.success) return reply.status(502).send({ error: { code: 'AUTH_UPSTREAM_INVALID', message: '线上认证服务返回的账号资料无效' } });
          const user = identity.data.user;
          await deps.service().syncCentralIdentity({ ...user, password: body.password, centralId: user.id, newRegistration: true });
          await rememberCentralSession(central.body);
        }
        return reply.status(central.status).send(central.body);
      }
      const user = await deps.service().completeRegistration(body);
      return reply.status(201).send({ user });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/register', async (request, reply) => {
    if (!guard(request, reply, 'register')) return reply;
    try {
      const body = RegisterSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('register', body);
        if (central.status >= 200 && central.status < 300) {
          await rememberCentralSession(central.body);
        }
        return reply.status(central.status).send(central.body);
      }
      const result = await deps.service().register({
        email: body.email,
        name: body.name,
        password: body.password,
        context: context(request, body.deviceId),
      });
      await deps.service().requestEmailVerification(body.email, deps.mailer());
      return reply.status(201).send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/email/request-verification', async (request, reply) => {
    if (!guard(request, reply, 'request-verification')) return reply;
    try {
      const body = ResetRequestSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('email/request-verification', body);
        return reply.status(central.status).send(central.body);
      }
      await deps.service().requestEmailVerification(body.email, deps.mailer());
      return reply.send({ ok: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/email/verify', async (request, reply) => {
    if (!guard(request, reply, 'verify-email')) return reply;
    try {
      const body = VerifyEmailSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('email/verify', body);
        return reply.status(central.status).send(central.body);
      }
      const result = deps.service().verifyEmail(body.email, body.code);
      return reply.send({ ok: true, userId: result.userId });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/auth/onboarding', async (request, reply) => {
    try {
      const service = deps.service();
      const { user } = service.me(bearer(request));
      return reply.send({ userId: user.id, state: service.onboarding(user.id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/onboarding', async (request, reply) => {
    try {
      const service = deps.service();
      const { user } = service.me(bearer(request));
      const { userId, state } = z.object({
        userId: z.string(),
        state: z.object({ step: z.number().int().min(0).max(3).transform(step => Math.min(step, 2)), skipped: z.boolean(), completed: z.boolean(), updatedAt: z.iso.datetime() }),
      }).parse(request.body);
      if (userId !== user.id) throw new AuthError('UNAUTHORIZED', '请重新打开新手引导', 403);
      service.saveOnboarding(user.id, state);
      return reply.send({ ok: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    if (!guard(request, reply, 'login')) return reply;
    try {
      const body = LoginSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('login', body);
        if (central.status < 200 || central.status >= 300) {
          return reply.status(central.status).send(central.body);
        }
        const identity = centralUser(central.body);
        if (!identity.success) {
          return reply.status(502).send({
            error: { code: 'AUTH_UPSTREAM_INVALID', message: '线上认证服务返回的账号资料无效' },
          });
        }
        const user = identity.data.user;
        await deps.service().syncCentralIdentity({ ...user, password: body.password, centralId: user.id });
        await rememberCentralSession(central.body);
        const local = await deps.service().login({
          email: user.email, password: body.password, context: context(request, body.deviceId),
        });
        // 桌面端保留官网 JWT 会话：local 只返回本机访问令牌，云端令牌已进加密存储。
        return reply.send({
          ...local,
          ...(cloudSession ? { cloudSession: await cloudSession.status() } : {}),
        });
      }
      const result = await deps.service().login({
        email: body.email,
        password: body.password,
        context: context(request, body.deviceId),
      });
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/refresh', async (request, reply) => {
    if (!guard(request, reply, 'refresh')) return reply;
    try {
      const body = RefreshSchema.parse(request.body ?? {});
      const result = deps.service().refresh(body.refreshToken, context(request, body.deviceId));
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/logout', async (request, reply) => {
    try {
      const body = z
        .object({ refreshToken: z.string().min(10).max(4096).optional() })
        .strict()
        .parse(request.body ?? {});
      if (body.refreshToken) {
        const result = deps.service().logout(body.refreshToken);
        await cloudSession?.logout().catch(() => undefined);
        return reply.send(result);
      }
      // 没带 refresh 时按 access token 找到会话再吊销
      const payload = deps.service().me(bearer(request));
      deps.service().revokeSession(payload.user.id, payload.sessionId);
      await cloudSession?.logout().catch(() => undefined);
      return reply.send({ revoked: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 云端会话状态：只返回过期时间与是否需要重新登录，绝不回传令牌。 */
  app.get('/api/auth/cloud-session', async (request, reply) => {
    try {
      deps.service().me(bearer(request));
      if (!cloudSession) {
        return reply.send({ active: false, expiresAt: null, reauthRequired: false });
      }
      return reply.send(await cloudSession.status());
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 受保护的手动续期入口：供桌面后台同步在收到 401 前后统一触发单飞刷新。 */
  app.post('/api/auth/cloud-session/refresh', async (request, reply) => {
    try {
      deps.service().me(bearer(request));
      if (!cloudSession) {
        return reply.status(409).send({
          error: { code: 'CLOUD_SESSION_DISABLED', message: '当前不是官网认证模式' },
        });
      }
      return reply.send(await cloudSession.refreshNow());
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/auth/me', async (request, reply) => {
    try {
      const result = deps.service().meWithTeams(bearer(request));
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/auth/sessions', async (request, reply) => {
    try {
      const { user, sessionId } = deps.service().me(bearer(request));
      return reply.send({ items: deps.service().listSessions(user.id, sessionId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/sessions/revoke', async (request, reply) => {
    try {
      const { user, sessionId } = deps.service().me(bearer(request));
      const body = RevokeSchema.parse(request.body ?? {});
      if (body.sessionId === sessionId) {
        throw new AuthError('INVALID_ARGUMENT', '不能用该接口吊销当前会话，请使用 logout', 400);
      }
      deps.service().revokeSession(user.id, body.sessionId);
      return reply.send({ revoked: body.sessionId });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/sessions/revoke-all', async (request, reply) => {
    try {
      const { user, sessionId } = deps.service().me(bearer(request));
      const body = z.object({ keepCurrent: z.boolean().optional() }).strict().parse(request.body ?? {});
      const count = deps.service().revokeOtherSessions(
        user.id,
        body.keepCurrent === false ? undefined : sessionId,
      );
      return reply.send({ revoked: count });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/password/request-reset', async (request, reply) => {
    if (!guard(request, reply, 'request-reset')) return reply;
    try {
      const body = ResetRequestSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('password/request-reset', body);
        return reply.status(central.status).send(central.body);
      }
      await deps.service().requestPasswordReset(body.email, deps.mailer());
      // 防枚举：无论邮箱是否存在都返回 200
      return reply.send({ ok: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/auth/password/reset', async (request, reply) => {
    if (!guard(request, reply, 'reset-password')) return reply;
    try {
      const body = ResetSchema.parse(request.body ?? {});
      if (centralBase) {
        const central = await requestCentral('password/reset', body);
        return reply.status(central.status).send(central.body);
      }
      const result = await deps.service().resetPassword(body.token, body.password);
      return reply.send({ ok: true, userId: result.userId });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/auth/admin-messages', async (request, reply) => {
    const query = z.object({ email: EmailSchema }).safeParse(request.query ?? {});
    if (!query.success) return reply.send({ items: [] });
    if (centralBase) {
      const url = `${centralBase}/api/auth/admin-messages?email=${encodeURIComponent(query.data.email)}`;
      const upstream = await fetch(url, { signal: AbortSignal.timeout(4000) }).catch(() => null);
      if (!upstream?.ok) return reply.send({ items: [] });
      return reply.send(await upstream.json());
    }
    return reply.send({ items: deps.service().listAdminMessages(query.data.email) });
  });
}
