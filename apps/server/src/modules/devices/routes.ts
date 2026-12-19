/** 设备管理 REST（M8-1）：配对码、配对、列表、吊销。 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { DeviceError, scopeForOwner, type DeviceOwner, type DeviceService } from './service.ts';
import type { TunnelRegistry, TunnelTicketStore } from './tunnel.ts';

export interface DeviceRoutesDeps {
  service: () => DeviceService;
  registry: TunnelRegistry;
  tickets: TunnelTicketStore;
  /** 管理接口鉴权：dashboard 静态 token 或 M7 用户 JWT；返回 null → 401。 */
  authorize: (request: { headers: Record<string, unknown> }) => DeviceOwner | null;
  /** 测试注入（配对码限流）。 */
  now?: () => number;
}

const PairSchema = z
  .object({
    code: z.string().trim().min(4).max(32),
    name: z.string().trim().min(1).max(120),
    publicKey: z.string().trim().min(32).max(4096),
  })
  .strict();

/**
 * TAN-11181：登录后自动注册/续绑。桌面端提供稳定 fingerprint 或 installId；
 * 云端按 owner + fingerprint 幂等复用设备行，并轮换 device token。
 */
const RegisterSchema = z
  .object({
    fingerprint: z.string().trim().min(8).max(256).optional(),
    installId: z.string().trim().min(8).max(256).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    publicKey: z.string().trim().min(32).max(4096).optional(),
    version: z.string().trim().max(64).optional(),
    teamId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.fingerprint || value.installId), {
    message: 'fingerprint 或 installId 至少提供一个',
  });

const IdSchema = z.string().trim().min(1).max(128);

/** dashboard 静态 token 视为全局管理员；其余按成员团队 + 个人 owner 过滤（防跨团队越权）。 */
function toScope(owner: DeviceOwner) {
  return scopeForOwner(owner);
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof DeviceError) {
    return reply
      .status(error.status)
      .send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'INVALID_ARGUMENT',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  return reply.status(500).send({ error: { code: 'INTERNAL', message: '设备服务异常' } });
}

/** 简单固定窗口限流（配对接口公开，防暴力猜码）。 */
class PairLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(limit: number, windowMs: number, now: () => number) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  allow(key: string): boolean {
    const current = this.hits.get(key);
    const now = this.now();
    if (!current || current.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    current.count += 1;
    return current.count <= this.limit;
  }
}

export function registerDeviceRoutes(app: FastifyInstance, deps: DeviceRoutesDeps): void {
  const pairLimiter = new PairLimiter(20, 60_000, deps.now ?? (() => Date.now()));

  /** 管理接口统一鉴权：无身份 → 401。 */
  const requireManager = (
    request: Parameters<DeviceRoutesDeps['authorize']>[0],
    reply: FastifyReply,
  ): DeviceOwner | null => {
    const owner = deps.authorize(request);
    if (!owner) {
      reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要 dashboard/用户鉴权' } });
      return null;
    }
    return owner;
  };

  app.post('/api/devices/pairing', async (request, reply) => {
    const owner = requireManager(request, reply);
    if (!owner) return reply;
    try {
      return reply.status(201).send(deps.service().createPairingCode(owner));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11181：受 JWT / dashboard token 鉴权的自动注册入口。
   * 同一 owner + fingerprint 连续调用复用同一设备；token 轮换后旧隧道立即 4001 断开。
   */
  app.post('/api/devices/register', async (request, reply) => {
    const owner = requireManager(request, reply);
    if (!owner) return reply;
    try {
      const body = RegisterSchema.parse(request.body ?? {});
      const result = deps.service().register(body, owner);
      if (!result.created) {
        deps.registry.close(result.device.id, 4001, 'device re-registered');
      }
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 浏览器 ws 无法带 header：用设备 token 换 30s 一次性 ticket（不进日志/URL 长期凭证）。 */
  app.post('/api/devices/tunnel-ticket', async (request, reply) => {
    const header = request.headers.authorization;
    const token = typeof header === 'string' && /^Bearer\s+\S+$/i.test(header)
      ? header.replace(/^Bearer\s+/i, '')
      : '';
    const device = token ? deps.service().authenticate(token) : null;
    if (!device) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '设备 token 无效' } });
    }
    return reply.status(201).send(deps.tickets.issue(device.id));
  });

  app.post('/api/devices/pair', async (request, reply) => {
    if (!pairLimiter.allow(request.ip)) {
      return reply.status(429).send({ error: { code: 'RATE_LIMITED', message: '尝试过于频繁，请稍后再试' } });
    }
    try {
      const body = PairSchema.parse(request.body ?? {});
      const result = deps.service().pair(body);
      // 重新配对会轮换 token；旧隧道必须立即断开，不能继续用旧连接读取/执行。
      deps.registry.close(result.device.id, 4001, 'device re-paired');
      return reply.status(201).send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/devices', async (request, reply) => {
    const manager = requireManager(request, reply);
    if (!manager) return reply;
    try {
      return reply.send({
        items: deps.service().list(toScope(manager)),
        tunnels: deps.registry.size(),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/devices/:id', async (request, reply) => {
    const manager = requireManager(request, reply);
    if (!manager) return reply;
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const device = deps.service().get(id, toScope(manager));
      if (!device) throw new DeviceError('NOT_FOUND', '设备不存在', 404);
      return reply.send(device);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/devices/:id/revoke', async (request, reply) => {
    const manager = requireManager(request, reply);
    if (!manager) return reply;
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const device = deps.service().revoke(id, toScope(manager));
      // 吊销立即断开隧道；设备端收到 4001 后停止重连。
      const disconnected = deps.registry.close(id, 4001, 'device revoked');
      return reply.send({ device, disconnected });
    } catch (error) {
      return fail(reply, error);
    }
  });
}
