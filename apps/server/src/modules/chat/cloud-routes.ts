import { readDesktopDirectory } from '../devices/desktop-directory.ts';
/**
 * AND-15：云端会话 REST。
 *
 * - `GET  /api/chat/cloud/threads`：按 JWT 账号 + 团队列出最近会话；
 * - `POST /api/chat/cloud/threads`：创建/恢复线程，`clientThreadId` 按
 *   `(账号, 来源设备)` 幂等；电脑离线允许先建空线程；
 * - `GET  /api/chat/cloud/threads/:threadId`：读取线程、消息、回合，`afterSeq` 补齐；
 * - `POST /api/chat/cloud/threads/:threadId/turns`：发送前校验租约/智能体，
 *   离线 409 不排队；`clientMessageId` 幂等；
 * - `POST /api/chat/cloud/turns/:turnId/cancel`：只取消未终态回合。
 *
 * 与 AND-7 一样，团队范围只从 JWT + memberships 推导；请求里的 teamId 只作筛选，
 * 跨团队线程统一 404，避免泄露存在性。手机没有本地单租户绕过。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { AppError, appError } from '../../http/errors.ts';
import {
  CloudChatService,
  type ChatBridgeSyncTurn,
  type ChatThreadCreateInput,
  type ChatTurnInput,
  type CloudChatIdentity,
} from './cloud-service.ts';
import { CLOUD_NATIVE_AGENT_KINDS } from './cloud-agent-kinds.ts';
import { ChatEventBus } from './cloud-events.ts';
import {
  ChatStreamSession,
  CloudChatStreamLimiter,
  resolveCloudChatStreamOptions,
  type ChatStreamRevocation,
  type CloudChatStreamOptions,
} from './cloud-stream.ts';

import { requestExecution } from '../automation-patrol/mobile-execution.ts';
import { CloudChatUploads } from './cloud-uploads.ts';
import type { TunnelRegistry } from '../devices/tunnel.ts';

export interface CloudChatRoutesDeps {
  tunnel?: TunnelRegistry;
  db: () => DbHandle;
  auth: () => {
    me(token: string): { user: { id: string }; sessionId: string };
  };
  now?: () => number;
  /** 测试/AND-17 可注入同一个广播总线；缺省在路由注册时创建。 */
  bus?: ChatEventBus;
  /** 事件保留条数；0/缺省表示完整保留可重放历史。 */
  eventRetention?: number;
  stream?: CloudChatStreamOptions;
  /**
   * AND-17：PC 桥设备鉴权。只接受设备 token；不提供时桥接路由统一 401，
   * 保证手机 JWT 不能冒充某台电脑领取/上报执行。
   */
  devices?: () => {
    authenticate(token: string): {
      id: string;
      ownerId: string | null;
      teamId: string | null;
      status: string;
    } | null;
  };
}

const ThreadIdSchema = z.string().trim().min(1).max(160);
const TeamIdSchema = z.string().trim().min(1).max(160);
const DeviceIdSchema = z.string().trim().min(1).max(160);

const CreateThreadSchema = z
  .object({
    clientThreadId: z.string().trim().min(1).max(128).optional(),
    teamId: TeamIdSchema,
    projectId: z.string().trim().min(1).max(160).nullable().optional(),
    issueId: z.string().trim().min(1).max(160).nullable().optional(),
    title: z.string().trim().min(1).max(200).optional(),
    targetDeviceId: DeviceIdSchema,
    agentId: z.string().trim().min(1).max(160),
    model: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

const TurnSchema = z
  .object({
    clientMessageId: z.string().trim().min(1).max(128),
    prompt: z.string().trim().min(1).max(40_000),
    // 附件二进制与 PC 执行属于后续事项；AND-15 先明确拒绝，避免静默丢文件。
    attachments: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(180),
            base64: z.string().min(4).max(6_990_508),
          })
          .strict(),
      )
      .max(4)
      .optional(),
    model: z.string().trim().min(1).max(160).optional(),
    effort: z.string().trim().min(1).max(80).optional(),
    permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
    attachmentIds: z.array(ThreadIdSchema).max(4).optional(),
  })
  .strict();

const InitUploadSchema = z
  .object({
    name: z.string().trim().min(1).max(180),
    type: z.string().trim().min(1).max(160).default('application/octet-stream'),
    size: z.coerce.number().int().min(1).max(20 * 1024 * 1024),
    sha256: z.string().trim().regex(/^[a-fA-F0-9]{64}$/),
  })
  .strict();

const UploadChunkSchema = z
  .object({
    offset: z.coerce.number().int().min(0),
    data: z.string().min(1).max(8 * 1024 * 1024),
  })
  .strict();

const ListQuerySchema = z.object({
  teamId: TeamIdSchema.optional(),
  cursor: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const GetQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const StreamQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
});

const CancelSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

const NativeAgentKindSchema = z.enum(CLOUD_NATIVE_AGENT_KINDS);
const AgentIdSchema = z.string().trim().min(1).max(160);
const NativeThreadIdSchema = z.string().trim().min(1).max(160);
const ClaimIdSchema = z.string().trim().min(1).max(128);

const BridgeBindSchema = z
  .object({
    teamId: TeamIdSchema,
    agentId: AgentIdSchema,
    agentKind: NativeAgentKindSchema,
    nativeThreadId: NativeThreadIdSchema,
    threadId: ThreadIdSchema.optional(),
    clientThreadId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    projectId: z.string().trim().min(1).max(160).nullable().optional(),
    issueId: z.string().trim().min(1).max(160).nullable().optional(),
    model: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

const BridgeSyncSchema = z
  .object({
    agentId: AgentIdSchema,
    threadId: ThreadIdSchema,
    nativeThreadId: NativeThreadIdSchema,
    turns: z
      .array(
        z
          .object({
            live: z.boolean().optional(),
            createdAt: z.string().datetime().optional(),
            clientMessageId: z.string().trim().min(1).max(160),
            prompt: z.string().trim().min(1).max(40_000),
            reply: z.string().trim().min(1).max(200_000).optional(),
            replyId: z.string().trim().min(1).max(160).optional(),
            cloudTurnId: z.string().trim().min(1).max(160).optional(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

const BridgeClaimSchema = z
  .object({
    agentId: AgentIdSchema,
    claimId: ClaimIdSchema,
    teamId: TeamIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();

const BridgeHeartbeatSchema = z
  .object({
    agentId: AgentIdSchema,
    claimId: ClaimIdSchema,
  })
  .strict();

const BridgeReportBase = {
  agentId: AgentIdSchema,
  nativeThreadId: NativeThreadIdSchema,
} as const;

const BridgeRunningSchema = z
  .object({
    ...BridgeReportBase,
    claimId: ClaimIdSchema.optional(),
  })
  .strict();

const BridgeDeltaSchema = z
  .object({
    ...BridgeReportBase,
    delta: z.string().min(1).max(40_000),
    index: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const BridgeFinalSchema = z
  .object({
    ...BridgeReportBase,
    content: z.string().min(1).max(200_000),
    finishReason: z.enum(['stop', 'length', 'cancelled']).default('stop'),
  })
  .strict();

const BridgeFailedSchema = z
  .object({
    agentId: AgentIdSchema,
    /** TAN-11182：原生线程尚未建立就失败时允许省略。 */
    nativeThreadId: NativeThreadIdSchema.optional(),
    code: z.string().trim().min(1).max(64),
    message: z.string().trim().min(1).max(2_000),
    retryable: z.boolean().default(false),
  })
  .strict();

const BridgeObserveSchema = z
  .object({
    agentId: AgentIdSchema,
  })
  .strict();

const BridgeAckSchema = z
  .object({
    agentId: AgentIdSchema,
    claimId: ClaimIdSchema,
  })
  .strict();

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

function headerDevice(request: FastifyRequest): string | null {
  const value = request.headers['x-daex-device-id'];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * 来源设备：
 * - `x-daex-device-id` 指向已配对设备时，必须是当前账号且不能指向别人设备；
 * - 否则作为手机安装 ID（登录会话也带 deviceId）的展示标签；
 * - 都没有时用 `session:<会话 id>`，保证同一登录会话的 clientThreadId 幂等稳定。
 */
export function resolveIdentity(
  request: FastifyRequest,
  deps: CloudChatRoutesDeps,
): CloudChatIdentity {
  const token = bearer(request);
  if (!token) throw appError('UNAUTHORIZED', '需要登录');
  let me: { user: { id: string }; sessionId: string };
  try {
    me = deps.auth().me(token);
  } catch {
    throw appError('UNAUTHORIZED', '登录已失效');
  }
  const db = deps.db();
  const requested = headerDevice(request);
  if (requested && [...requested].some((char) => char.charCodeAt(0) < 32)) {
    throw appError('VALIDATION_ERROR', 'x-daex-device-id 无效');
  }
  if (requested && requested.length > 160) {
    throw appError('VALIDATION_ERROR', 'x-daex-device-id 过长');
  }

  let originDeviceId = requested;
  if (requested) {
    const paired = db.sqlite
      .prepare('SELECT id, owner_id AS ownerId FROM devices WHERE id = ?')
      .get(requested) as { id: string; ownerId: string | null } | undefined;
    if (paired) {
      if (paired.ownerId && paired.ownerId !== me.user.id) {
        throw appError('FORBIDDEN', '设备不属于当前账号');
      }
      originDeviceId = paired.id;
    }
  }
  if (!originDeviceId) {
    const session = db.sqlite
      .prepare('SELECT device_id AS deviceId FROM sessions WHERE id = ?')
      .get(me.sessionId) as { deviceId: string | null } | undefined;
    originDeviceId = session?.deviceId?.slice(0, 160) || `session:${me.sessionId}`;
  }

  const teams = db.sqlite
    .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ? ORDER BY created_at')
    .all(me.user.id) as Array<{ teamId: string }>;
  return {
    userId: me.user.id,
    sessionId: me.sessionId,
    teamIds: teams.map((team) => team.teamId).filter(Boolean),
    originDeviceId,
  };
}

/**
 * AND-17：PC 桥身份只能来自 `x-daex-device-token`。
 * 手机 JWT 不能领取/上报某台电脑的执行回合；设备必须与智能体同账号同团队。
 */
export function resolveBridgeIdentity(
  request: FastifyRequest,
  deps: CloudChatRoutesDeps,
  agentId: string,
): CloudChatIdentity {
  const token = request.headers['x-daex-device-token'];
  if (typeof token !== 'string' || !token.trim()) {
    throw appError('UNAUTHORIZED', '电脑桥接需要设备凭据');
  }
  const device = deps.devices?.().authenticate(token.trim());
  if (!device || device.status === 'revoked') {
    throw appError('UNAUTHORIZED', '设备凭据无效或已吊销');
  }
  const db = deps.db();
  const agent = db.sqlite
    .prepare(
      `SELECT id, device_id AS deviceId, owner_user_id AS ownerUserId, team_id AS teamId
         FROM agents WHERE id = ?`,
    )
    .get(agentId) as
    { id: string; deviceId: string | null; ownerUserId: string; teamId: string | null } | undefined;
  if (!agent || agent.deviceId !== device.id) {
    throw appError('FORBIDDEN', '智能体不属于该设备');
  }
  if (device.ownerId && device.ownerId !== agent.ownerUserId) {
    throw appError('FORBIDDEN', '智能体与设备不属于同一账号');
  }
  const userId = device.ownerId ?? agent.ownerUserId;
  if (!userId) throw appError('FORBIDDEN', '设备没有可归属的账号');
  const teams = db.sqlite
    .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ? ORDER BY created_at')
    .all(userId) as Array<{ teamId: string }>;
  const teamIds = teams.map((team) => team.teamId).filter(Boolean);
  if (device.teamId && !teamIds.includes(device.teamId)) {
    throw appError('FORBIDDEN', '设备已不属于当前账号的团队');
  }
  return {
    userId,
    sessionId: `bridge:${device.id}:${agentId}`,
    teamIds,
    originDeviceId: device.id,
  };
}

function lastEventId(request: FastifyRequest): number | null {
  const value = request.headers['last-event-id'];
  if (typeof value !== 'string' || !value.trim()) return null;
  if (!/^[0-9]+$/.test(value.trim())) {
    throw appError('VALIDATION_ERROR', 'Last-Event-ID 必须是非负整数');
  }
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed)) {
    throw appError('VALIDATION_ERROR', 'Last-Event-ID 超出范围');
  }
  return parsed;
}

function cursorExpired(
  threadId: string,
  requestedCursor: number,
  window: { earliestCursor: number; latestCursor: number },
): AppError {
  return appError('CURSOR_EXPIRED', '会话事件游标超出可重放窗口，请重新读取会话详情', {
    threadId,
    requestedCursor,
    earliestCursor: window.earliestCursor,
    latestCursor: window.latestCursor,
  });
}

function parseThreadId(request: FastifyRequest): string {
  const parsed = ThreadIdSchema.safeParse((request.params as { threadId?: string }).threadId);
  if (!parsed.success) throw appError('VALIDATION_ERROR', 'threadId 无效');
  return parsed.data;
}

function parseTurnId(request: FastifyRequest): string {
  const parsed = ThreadIdSchema.safeParse((request.params as { turnId?: string }).turnId);
  if (!parsed.success) throw appError('VALIDATION_ERROR', 'turnId 无效');
  return parsed.data;
}

function parseBody<T>(schema: z.ZodType<T>, request: FastifyRequest): T {
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) {
    throw appError('VALIDATION_ERROR', '请求参数不合法', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.') || 'body',
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

export function registerCloudChatRoutes(app: FastifyInstance, deps: CloudChatRoutesDeps): void {
  const bus = deps.bus ?? new ChatEventBus();
  const streamOptions = resolveCloudChatStreamOptions(deps.stream);
  const limiter = new CloudChatStreamLimiter(streamOptions);
  const activeStreams = new Set<ChatStreamSession>();
  const service = () =>
    new CloudChatService(deps.db(), {
      ...(deps.now ? { now: deps.now } : {}),
      bus,
      ...(deps.eventRetention ? { eventRetention: deps.eventRetention } : {}),
    });
  const uploads = () =>
    new CloudChatUploads(deps.db(), {
      ...(deps.now ? { now: deps.now } : {}),
    });

  // preClose 在 server.close 之前执行；onClose 太晚，hijack 的 SSE 会一直拖住进程退出。
  app.addHook('preClose', async () => {
    for (const session of [...activeStreams]) session.close();
    activeStreams.clear();
  });

  app.get('/api/chat/cloud/desktop-directory', async (request, reply) => {
    const identity = resolveIdentity(request, deps);
    const team = (request.query as { teamId?: string }).teamId;
    if (!team || !identity.teamIds.includes(team)) throw appError('FORBIDDEN', '无权读取此团队的桌面目录');
    return reply.header('cache-control', 'no-store').send({ items: readDesktopDirectory(deps.db(), team, identity.userId) });
  });

  app.get('/api/chat/cloud/threads', async (request, reply: FastifyReply) => {
    const parsed = ListQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '查询参数不合法');
    const identity = resolveIdentity(request, deps);
    const result = service().listThreads(identity, parsed.data);
    return reply.send(result);
  });

  app.post('/api/chat/cloud/threads', async (request, reply: FastifyReply) => {
    const body = parseBody(CreateThreadSchema, request) as ChatThreadCreateInput;
    const identity = resolveIdentity(request, deps);
    const result = service().createThread(identity, body);
    return reply.status(result.created ? 201 : 200).send({ thread: result.thread });
  });

  app.get('/api/chat/cloud/threads/:threadId', async (request, reply: FastifyReply) => {
    const parsed = GetQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '查询参数不合法');
    const identity = resolveIdentity(request, deps);
    const result = service().getThread(identity, parseThreadId(request), parsed.data);
    return reply.send(result);
  });

  /**
   * AND-16：线程事件 SSE。先鉴权/校验线程与游标，再 hijack；
   * 游标过期 410、回放过大或订阅超额 429 都发生在建立事件流之前。
   */
  app.get('/api/chat/cloud/threads/:threadId/events', async (request, reply) => {
    const parsed = StreamQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '查询参数不合法');
    const threadId = parseThreadId(request);
    const identity = resolveIdentity(request, deps);
    const chatService = service();
    chatService.assertThreadAccess(identity, threadId);

    const headerCursor = lastEventId(request);
    // 契约：Last-Event-ID 与 afterSeq 同时存在时以较大的起点为准。
    const start = Math.max(parsed.data.afterSeq, headerCursor ?? 0);
    const window = chatService.threadEventWindow(threadId);
    if (start > window.latestCursor || start < window.earliestCursor) {
      throw cursorExpired(threadId, start, window);
    }
    const pending = window.latestCursor - start;
    if (pending > streamOptions.maxReplayEvents) {
      throw appError('RATE_LIMITED', '待重放事件过多，请先读取会话详情再重连', {
        reason: 'replay_too_large',
        threadId,
        pending,
        maxReplayEvents: streamOptions.maxReplayEvents,
        retryAfterMs: 1_000,
      });
    }
    const lease = limiter.acquire(identity.userId);
    if (!lease.ok) {
      throw appError('RATE_LIMITED', '订阅连接过多或重连过于频繁，请稍后重试', {
        reason: lease.reason,
        retryAfterMs: lease.retryAfterMs,
      });
    }

    const revalidate = (): ChatStreamRevocation | null => {
      try {
        const fresh = resolveIdentity(request, deps);
        chatService.assertThreadAccess(fresh, threadId);
        const origin = deps
          .db()
          .sqlite.prepare('SELECT revoked_at AS revokedAt FROM devices WHERE id = ?')
          .get(fresh.originDeviceId) as { revokedAt: string | null } | undefined;
        if (origin?.revokedAt) {
          return { code: 'FORBIDDEN', message: '来源设备已吊销，订阅已关闭' };
        }
        return null;
      } catch (error) {
        if (error instanceof AppError) return { code: error.code, message: error.message };
        return { code: 'INTERNAL', message: '订阅权限校验失败，请重新登录' };
      }
    };

    reply.hijack();
    const session = new ChatStreamSession({
      raw: reply.raw,
      request: request.raw,
      threadId,
      start,
      service: chatService,
      bus,
      stream: streamOptions,
      revalidate,
      onClose: (closed) => {
        activeStreams.delete(closed);
        lease.release();
      },
    });
    activeStreams.add(session);
    void session
      .start()
      .catch((error: unknown) => {
        session.close();
        request.log.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'chat stream ended',
        );
      })
      .finally(() => {
        activeStreams.delete(session);
        lease.release();
      });
    return reply;
  });

  /**
   * AND-17：PC 桥接。全部只接受设备 token，且必须携带与设备同账号的 agentId。
   * 这些路由不进入 Android 公开契约，只供本机 DSH / WorkBuddy / 桌面 chat 使用。
   */
  app.post('/api/chat/cloud/bridge/threads', async (request, reply: FastifyReply) => {
    const body = parseBody(BridgeBindSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const result = service().bindNativeThread(identity, {
      teamId: body.teamId,
      agentId: body.agentId,
      agentKind: body.agentKind,
      nativeThreadId: body.nativeThreadId,
      ...(body.threadId ? { threadId: body.threadId } : {}),
      ...(body.clientThreadId ? { clientThreadId: body.clientThreadId } : {}),
      ...(body.title ? { title: body.title } : {}),
      ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
      ...(body.issueId !== undefined ? { issueId: body.issueId } : {}),
      ...(body.model ? { model: body.model } : {}),
    });
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.post('/api/chat/cloud/bridge/visibility', async (request, reply) => {
    const body = parseBody(z.object({
      teamId: z.string().trim().min(1).max(160),
      agentId: AgentIdSchema,
      items: z.array(z.object({ nativeThreadId: NativeThreadIdSchema, archived: z.boolean() }).strict()).max(200),
    }).strict(), request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    return reply.send(service().syncNativeVisibility(identity, body.teamId, body.agentId, body.items));
  });

  app.post('/api/chat/cloud/bridge/sync', async (request, reply: FastifyReply) => {
    const body = parseBody(BridgeSyncSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const result = service().syncLocalTurns(
      identity,
      body.threadId,
      body.nativeThreadId,
      body.agentId,
      body.turns as ChatBridgeSyncTurn[],
    );
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/claim', async (request, reply: FastifyReply) => {
    const body = parseBody(BridgeClaimSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const result = service().claimBridgeTurns(identity, {
      agentId: body.agentId,
      claimId: body.claimId,
      teamId: body.teamId,
      limit: body.limit,
    });
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/claims/heartbeat', async (request, reply: FastifyReply) => {
    const body = parseBody(BridgeHeartbeatSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const result = service().heartbeatBridgeClaim(identity, body.agentId, body.claimId);
    return reply.send(result);
  });

  // TAN-11182：执行中的取消观察。只校验设备/智能体归属，不要求已绑定原生线程，
  // 让手机取消能在首条原生线程建立前/建立过程中传到桥进程。
  app.post('/api/chat/cloud/bridge/turns/:turnId/observe', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeObserveSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const turn = service().bridgeTurnState(turnId, identity.originDeviceId, body.agentId);
    return reply.send({ turn });
  });

  app.post('/api/chat/cloud/bridge/turns/:turnId/running', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeRunningSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const chat = service();
    chat.assertBridgeTurn(turnId, identity.originDeviceId, body.agentId, body.nativeThreadId);
    const result = chat.recordRunning(turnId, { deviceId: identity.originDeviceId });
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/turns/:turnId/delta', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeDeltaSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const chat = service();
    chat.assertBridgeTurn(turnId, identity.originDeviceId, body.agentId, body.nativeThreadId);
    const result = chat.appendDelta(turnId, {
      deviceId: identity.originDeviceId,
      delta: body.delta,
      ...(body.index !== undefined ? { index: body.index } : {}),
    });
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/turns/:turnId/final', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeFinalSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const chat = service();
    chat.assertBridgeTurn(turnId, identity.originDeviceId, body.agentId, body.nativeThreadId);
    const result = chat.completeTurn(turnId, {
      deviceId: identity.originDeviceId,
      content: body.content,
      finishReason: body.finishReason,
    });
    chat.releaseBridgeClaim(turnId, identity.originDeviceId, body.agentId);
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/turns/:turnId/failed', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeFailedSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const chat = service();
    chat.assertBridgeOwnership(turnId, identity.originDeviceId, body.agentId);
    const result = chat.failTurn(turnId, {
      deviceId: identity.originDeviceId,
      code: body.code,
      message: body.message,
      retryable: body.retryable,
    });
    chat.releaseBridgeClaim(turnId, identity.originDeviceId, body.agentId);
    return reply.send(result);
  });

  app.post('/api/chat/cloud/bridge/turns/:turnId/ack', async (request, reply: FastifyReply) => {
    const turnId = parseTurnId(request);
    const body = parseBody(BridgeAckSchema, request);
    const identity = resolveBridgeIdentity(request, deps, body.agentId);
    const result = service().ackBridgeDelivery(identity, turnId, body.agentId, body.claimId);
    return reply.send(result);
  });

  app.post(
    '/api/chat/cloud/threads/:threadId/turns',
    // 与 native chat 一致，给附件留出 4 × 5 MB + Base64 膨胀空间；AND-15 暂不落附件。
    { bodyLimit: 29 * 1024 * 1024 },
    async (request, reply: FastifyReply) => {
      const body = parseBody(TurnSchema, request);
      if (body.attachments && body.attachments.length > 0) {
        throw appError('VALIDATION_ERROR', '云端附件将在后续事项支持；本次消息未写入');
      }
      const identity = resolveIdentity(request, deps);
      const threadId = parseThreadId(request);
      const attachments = body.attachmentIds?.length
        ? uploads().resolveForTurn(identity, threadId, body.attachmentIds)
        : undefined;
      const input: ChatTurnInput = {
        clientMessageId: body.clientMessageId,
        prompt: body.prompt,
        ...(body.model ? { model: body.model } : {}),
        ...(body.effort ? { effort: body.effort } : {}),
        ...(body.permission ? { permission: body.permission } : {}),
        ...(attachments?.length ? { attachments } : {}),
      };
      const result = service().sendTurn(identity, threadId, input);
      return reply.status(result.duplicate ? 200 : 202).send({
        turn: result.turn,
        duplicate: result.duplicate,
        cursor: result.cursor,
        receiptId: result.receiptId,
      });
    },
  );

  app.post('/api/chat/cloud/threads/:threadId/uploads', async (request, reply: FastifyReply) => {
    const body = parseBody(InitUploadSchema, request);
    const identity = resolveIdentity(request, deps);
    const threadId = parseThreadId(request);
    service().assertThreadAccess(identity, threadId);
    const result = await uploads().init(identity, threadId, body);
    return reply.status(201).send(result);
  });

  app.post(
    '/api/chat/cloud/uploads/:uploadId/chunks',
    { bodyLimit: 10 * 1024 * 1024 },
    async (request, reply: FastifyReply) => {
      const params = request.params as { uploadId?: unknown };
      const uploadId = ThreadIdSchema.safeParse(params?.uploadId);
      if (!uploadId.success) throw appError('VALIDATION_ERROR', 'uploadId 无效');
      const body = parseBody(UploadChunkSchema, request);
      const identity = resolveIdentity(request, deps);
      const result = await uploads().appendChunk(identity, uploadId.data, body);
      return reply.send(result);
    },
  );

  app.post('/api/chat/cloud/uploads/:uploadId/complete', async (request, reply: FastifyReply) => {
    const params = request.params as { uploadId?: unknown };
    const uploadId = ThreadIdSchema.safeParse(params?.uploadId);
    if (!uploadId.success) throw appError('VALIDATION_ERROR', 'uploadId 无效');
    const identity = resolveIdentity(request, deps);
    const result = await uploads().complete(identity, uploadId.data);
    return reply.send(result);
  });

  app.delete('/api/chat/cloud/uploads/:uploadId', async (request, reply: FastifyReply) => {
    const params = request.params as { uploadId?: unknown };
    const uploadId = ThreadIdSchema.safeParse(params?.uploadId);
    if (!uploadId.success) throw appError('VALIDATION_ERROR', 'uploadId 无效');
    const identity = resolveIdentity(request, deps);
    await uploads().remove(identity, uploadId.data);
    return reply.send({ deleted: true });
  });

  app.get('/api/chat/cloud/uploads/:uploadId/content', async (request, reply: FastifyReply) => {
    const params = request.params as { uploadId?: unknown };
    const uploadId = ThreadIdSchema.safeParse(params?.uploadId);
    if (!uploadId.success) throw appError('VALIDATION_ERROR', 'uploadId 无效');
    const identity = resolveIdentity(request, deps);
    const { file, threadId, bytes } = await uploads().readForUser(identity, uploadId.data);
    service().assertThreadAccess(identity, threadId);
    reply.header('content-type', file.type || 'application/octet-stream');
    reply.header('cache-control', 'private, max-age=86400');
    reply.header('content-disposition', 'inline');
    return reply.send(bytes);
  });

  app.get('/api/chat/cloud/bridge/uploads/:uploadId', async (request, reply: FastifyReply) => {
    const params = request.params as { uploadId?: unknown };
    const query = request.query as { threadId?: unknown; agentId?: unknown };
    const uploadId = ThreadIdSchema.safeParse(params?.uploadId);
    const threadId = ThreadIdSchema.safeParse(query?.threadId);
    const agentId = AgentIdSchema.safeParse(query?.agentId);
    if (!uploadId.success || !threadId.success || !agentId.success) {
      throw appError('VALIDATION_ERROR', '参数无效');
    }
    const identity = resolveBridgeIdentity(request, deps, agentId.data);
    const result = await uploads().readForBridge(
      identity.originDeviceId,
      threadId.data,
      uploadId.data,
    );
    return reply.send(result);
  });

  app.post('/api/chat/cloud/threads/:threadId/turns/:turnId/steers', async request => {
    const body = parseBody(z.object({ clientSteerId: ThreadIdSchema, text: z.string().trim().max(8000),
      attachmentIds: z.array(ThreadIdSchema).optional() }).strict(), request);
    const identity = resolveIdentity(request, deps);
    const threadId = parseThreadId(request);
    const turnId = parseTurnId(request);
    if (!body.text || body.attachmentIds?.length) throw appError('CONFLICT', '当前插话仅支持文字，草稿已保留');
    return service().steerTurn(identity, threadId, turnId, body.clientSteerId, body.text, async thread => {
      if (!deps.tunnel) return false;
      const result = await requestExecution(deps.tunnel, thread.targetDeviceId, thread.teamId,
        { op: 'steer', threadId, turnId, clientSteerId: body.clientSteerId, text: body.text });
      return (result as { inserted?: boolean } | null)?.inserted === true;
    });
  });

  app.post('/api/chat/cloud/turns/:turnId/cancel', async (request, reply: FastifyReply) => {
    const body = parseBody(CancelSchema, request);
    const identity = resolveIdentity(request, deps);
    const result = service().cancelTurn(identity, parseTurnId(request), body.reason);
    return reply.status(202).send(result);
  });
}
