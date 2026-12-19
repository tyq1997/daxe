import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { redactSecrets } from '../modules/secrets/crypto.ts';

/** 统一错误码：客户端只需按 code 分支，不看文案。 */
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'CONFLICT',
  'UNAUTHORIZED',
  // TAN-11176：云端会话刷新器据此自动续期并重放一次；其它 401 不触发刷新。
  'TOKEN_EXPIRED',
  'FORBIDDEN',
  /** TAN-11200：预算达到 100%，派单被硬拦截。 */
  'BUDGET_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
  // Android 云端契约（AND-1）：电脑/智能体离线是可区分的可用性错误，统一 409。
  'DEVICE_OFFLINE',
  'AGENT_OFFLINE',
  // AND-7：增量游标早于保留窗口/不属于当前授权范围，客户端必须重建快照。
  'CURSOR_EXPIRED',
  // AND-16：订阅/请求过频或回放过大，客户端按 Retry-After 退避后重连。
  'RATE_LIMITED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNAUTHORIZED: 401,
  TOKEN_EXPIRED: 401,
  FORBIDDEN: 403,
  BUDGET_EXCEEDED: 402,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL: 500,
  DEVICE_OFFLINE: 409,
  AGENT_OFFLINE: 409,
  CURSOR_EXPIRED: 410,
  RATE_LIMITED: 429,
};

export function appError(code: ErrorCode, message: string, details?: unknown): AppError {
  return new AppError(code, message, STATUS_BY_CODE[code], details);
}

function payload(code: ErrorCode, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

/** 统一错误出口 + 404，保证任何失败都返回 { error: { code, message } }。 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler(
    (error: Error & { statusCode?: number; validation?: unknown; code?: string }, request: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof AppError) {
        request.log.warn({ code: error.code, url: request.url }, 'handled app error');
        if (error.code === 'RATE_LIMITED') {
          const details = error.details as { retryAfterMs?: unknown } | undefined;
          const retryAfterMs =
            typeof details?.retryAfterMs === 'number' ? details.retryAfterMs : 1_000;
          reply.header('retry-after', String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
        }
        return reply.status(error.statusCode).send(payload(error.code, error.message, error.details));
      }

      // Fastify 自身校验（JSON 解析 / schema）统一映射为 VALIDATION_ERROR。
      if (error.validation || error.statusCode === 400) {
        request.log.info({ url: request.url }, 'validation error');
        return reply.status(400).send(payload('VALIDATION_ERROR', error.message));
      }

      if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return reply.status(415).send(payload('VALIDATION_ERROR', '不支持的 Content-Type'));
      }

      if (error.statusCode === 401) {
        // TAN-11176：云端会话刷新器只对 `TOKEN_EXPIRED` 自动续期并重放；
        // 其它 401（权限/会话被吊销）必须原样交给调用方，避免误刷新。
        const code = error.code === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED';
        return reply.status(401).send(payload(code, error.message));
      }

      // 最后一层日志脱敏：即使业务把 key 拼进异常 message/stack，也不原样落日志。
      request.log.error(
        {
          err: {
            name: error.name,
            message: redactSecrets(error.message),
            stack: error.stack ? redactSecrets(error.stack) : undefined,
          },
          url: request.url,
        },
        'unhandled error',
      );
      return reply.status(500).send(payload('INTERNAL', 'Internal Server Error'));
    },
  );

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send(payload('NOT_FOUND', `Route not found: ${request.method} ${request.url}`)),
  );
}
