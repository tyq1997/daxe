import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { notificationBus } from './bus.ts';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationsReadUpTo,
  notificationCursor,
  getNotificationReceipt,
  saveNotificationReceipt,
  type NotificationCursor,
} from './store.ts';

export interface NotificationRoutesDeps {
  db: () => DbHandle;
  auth?: () => { me(token: string): { user: { id: string } } };
}

const ReceiptSchema = z.object({ receiptId: z.string().trim().min(1).max(128).optional() }).strict();
const ReadSchema = z
  .object({
    upToSeq: z.number().int().min(0).optional(),
    ids: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
    receiptId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
const ReadAllSchema = z
  .object({ receiptId: z.string().trim().min(1).max(128).optional() })
  .strict();

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    return token || null;
  }
  return null;
}

function requestUser(request: FastifyRequest, deps: NotificationRoutesDeps): string | null {
  const token = bearerToken(request);
  if (!token || !deps.auth) return null;
  try {
    return deps.auth().me(token).user.id;
  } catch {
    return null;
  }
}

function streamUser(request: FastifyRequest, deps: NotificationRoutesDeps): string | null {
  const direct = requestUser(request, deps);
  if (direct) return direct;
  // EventSource 不能设置自定义头；桌面端用一次性 query token 订阅。
  const query = request.query as { token?: unknown } | undefined;
  if (typeof query?.token !== 'string' || !query.token.trim() || !deps.auth) return null;
  try {
    return deps.auth().me(query.token.trim()).user.id;
  } catch {
    return null;
  }
}

function unauthorized(reply: FastifyReply): FastifyReply {
  return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
}

function invalid(reply: FastifyReply, message: string): FastifyReply {
  return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message } });
}

function parseSeq(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function replayResponse<T extends object>(result: T, replayed: boolean): T & { replayed?: true } {
  return (replayed ? { ...result, replayed: true as const } : result) as T & { replayed?: true };
}

/**
 * 回执幂等：同一 (账号, receiptId) 只执行一次；重复请求返回首次结果，
 * 不再改已读状态、不再产生提醒。
 */
function withReceipt<T>(
  db: DbHandle,
  userId: string,
  receiptId: string | undefined,
  op: string,
  run: () => T,
): { result: T; replayed: boolean } {
  if (!receiptId) return { result: run(), replayed: false };
  return db.sqlite
    .transaction(() => {
      const existing = getNotificationReceipt(db, userId, receiptId);
      if (existing) {
        try {
          return { result: JSON.parse(existing.result) as T, replayed: true };
        } catch {
          return { result: run(), replayed: false };
        }
      }
      const result = run();
      saveNotificationReceipt(db, userId, receiptId, op, result);
      return { result, replayed: false };
    })
    .immediate();
}

function snapshot(db: DbHandle, userId: string): NotificationCursor {
  return notificationCursor(db, userId);
}

function sseWrite(res: { write(chunk: string): boolean }, event: string, data: unknown, id?: number): void {
  const head = id === undefined ? `event: ${event}\n` : `id: ${id}\nevent: ${event}\n`;
  res.write(`${head}data: ${JSON.stringify(data)}\n\n`);
}

export function registerNotificationRoutes(app: FastifyInstance, deps: NotificationRoutesDeps): void {
  /**
   * 账号级通知列表。`cursor` 向旧翻页，`afterSeq` 断线补齐（升序）；
   * 团队参数只作筛选，服务端始终按当前 membership 收窄。
   */
  app.get('/api/notifications', async (request, reply) => {
    const userId = requestUser(request, deps);
    if (!userId) return unauthorized(reply);
    const query = request.query as {
      cursor?: string;
      afterSeq?: string;
      limit?: string;
      unread?: string;
      team?: string;
      kind?: string;
    };
    const cursor = parseSeq(query.cursor);
    const afterSeq = parseSeq(query.afterSeq);
    if (query.cursor !== undefined && cursor === null) return invalid(reply, 'cursor 必须是非负整数');
    if (query.afterSeq !== undefined && afterSeq === null) return invalid(reply, 'afterSeq 必须是非负整数');
    if (cursor !== null && afterSeq !== null) return invalid(reply, 'cursor 与 afterSeq 不能同时使用');
    const limit = query.limit === undefined ? undefined : Number(query.limit);
    if (query.limit !== undefined && (!Number.isInteger(limit) || (limit ?? 0) < 1 || (limit ?? 0) > 200)) {
      return invalid(reply, 'limit 必须在 1..200');
    }
    const result = listNotifications(deps.db(), userId, {
      ...(cursor === null ? {} : { cursor }),
      ...(afterSeq === null ? {} : { afterSeq }),
      ...(limit === undefined ? {} : { limit }),
      unreadOnly: query.unread === '1' || query.unread === 'true',
      ...(query.team ? { teamId: query.team } : {}),
      ...(query.kind ? { kind: query.kind } : {}),
    });
    // cursor 对象保留分页/游标明细，同时把账号级未读数提升到顶层，方便两端角标直接读取。
    return reply.send({ ...result, ...result.cursor });
  });

  app.get('/api/notifications/unread-count', async (request, reply) => {
    const userId = requestUser(request, deps);
    if (!userId) return unauthorized(reply);
    return reply.send(snapshot(deps.db(), userId));
  });

  /** 单条已读；重复调用幂等。无权/不存在统一 404，不暴露存在性。 */
  app.post<{ Params: { id: string } }>('/api/notifications/:id/read', async (request, reply) => {
    const userId = requestUser(request, deps);
    if (!userId) return unauthorized(reply);
    const parsed = ReceiptSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, 'receiptId 不合法');
    const db = deps.db();
    const op = 'notification:read';
    const outcome = withReceipt(db, userId, parsed.data.receiptId, op, () => {
      const result = markNotificationRead(db, userId, request.params.id);
      if (!result.found) return null;
      notificationBus.publish({ userId, reason: 'read' });
      return {
        ok: true as const,
        notificationId: request.params.id,
        changed: result.changed,
        ...result.cursor,
      };
    });
    if (!outcome.result) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '消息不存在' } });
    }
    return reply.send(replayResponse(outcome.result, outcome.replayed));
  });

  /** 推进账号已读游标：支持到指定 seq 或指定 id 集合；回执去重。 */
  app.post('/api/notifications/read', async (request, reply) => {
    const userId = requestUser(request, deps);
    if (!userId) return unauthorized(reply);
    const parsed = ReadSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, '已读参数不合法');
    const { upToSeq, ids, receiptId } = parsed.data;
    if (upToSeq === undefined && (!ids || ids.length === 0)) {
      return invalid(reply, '必须提供 upToSeq 或 ids');
    }
    const db = deps.db();
    const outcome = withReceipt(db, userId, receiptId, 'notification:read-batch', () => {
      let changed = 0;
      if (upToSeq !== undefined) changed += markNotificationsReadUpTo(db, userId, upToSeq).changed;
      if (ids && ids.length > 0) {
        for (const id of new Set(ids)) changed += markNotificationRead(db, userId, id).changed;
      }
      notificationBus.publish({ userId, reason: 'read-up-to', seq: upToSeq });
      return { ok: true as const, changed, ...snapshot(db, userId) };
    });
    return reply.send(replayResponse(outcome.result, outcome.replayed));
  });

  /** 全部已读：账号级游标推进到当前可见最大 seq。 */
  app.post('/api/notifications/read-all', async (request, reply) => {
    const userId = requestUser(request, deps);
    if (!userId) return unauthorized(reply);
    const parsed = ReadAllSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, 'receiptId 不合法');
    const db = deps.db();
    const outcome = withReceipt(db, userId, parsed.data.receiptId, 'notification:read-all', () => {
      const result = markAllNotificationsRead(db, userId);
      notificationBus.publish({ userId, reason: 'read-all' });
      return { ok: true as const, changed: result.changed, ...result.cursor };
    });
    return reply.send(replayResponse(outcome.result, outcome.replayed));
  });

  /**
   * PC 订阅：SSE。断线后带 Last-Event-ID/afterSeq 重连，按持久化 seq 从数据库补齐；
   * 事件只含权限过滤后的目标引用或失效提示，不含正文。
   */
  app.get('/api/notifications/stream', async (request, reply) => {
    const userId = streamUser(request, deps);
    if (!userId) return unauthorized(reply);
    const query = request.query as { afterSeq?: string; lastEventId?: string };
    const header = request.headers['last-event-id'];
    const rawAfter = typeof header === 'string' ? header : query.afterSeq ?? query.lastEventId;
    const afterSeq = rawAfter === undefined ? undefined : parseSeq(rawAfter);
    if (rawAfter !== undefined && afterSeq === null) return invalid(reply, 'afterSeq 必须是非负整数');

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write('retry: 3000\n\n');

    const db = deps.db();
    const initial = snapshot(db, userId);
    const replayFrom = afterSeq ?? undefined;
    sseWrite(res, 'ready', { ...initial, replayFrom: replayFrom ?? null });
    if (replayFrom !== undefined) {
      const replay = listNotifications(db, userId, { afterSeq: replayFrom, limit: 200 });
      for (const item of replay.items) sseWrite(res, 'notification', item, item.seq);
    }

    const unsubscribe = notificationBus.subscribe((event) => {
      if (event.userId !== userId) return;
      try {
        const current = snapshot(db, userId);
        sseWrite(res, 'invalidate', {
          reason: event.reason,
          seq: event.seq ?? null,
          ...current,
        });
      } catch {
        // 数据库关闭/查询失败时由 close 清理；不让单个订阅者拖垮进程。
      }
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        // close 事件负责清理
      }
    }, 15_000);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      try {
        res.end();
      } catch {
        // 已断开
      }
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  });
}
