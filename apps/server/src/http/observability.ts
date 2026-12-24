/**
 * 可观测性接入（TAN-9887 / M6-4）：request-id、限流、HTTP 指标、/metrics。
 *
 * - 每个请求带 `x-request-id`（有则透传，无则生成 UUID），并回写响应头；
 * - `/api`、`/v1` 默认按 IP 限流（可关）；
 * - 记录 requests_total / request_duration_seconds / errors_total；
 * - `/metrics` 默认仅回环可读；设置 `METRICS_TOKEN` 后需 `x-daex-token` 匹配。
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { metrics, normalizeRoute, type MetricsRegistry } from '../lib/metrics.ts';

export interface ObservabilityOptions {
  registry?: MetricsRegistry;
  /** 限流窗口与上限；false 关闭。 */
  rateLimit?: { windowMs: number; max: number } | false;
  /** /metrics 访问令牌；未设置时只允许回环地址。 */
  metricsToken?: string;
  /** 是否注册调试路由（POST /debug/boom 触发 500，仅测试/演练）。 */
  debugRoutes?: boolean;
  /** SQLite 路径（db 文件大小指标）。 */
  dbPath?: string;
  /** 备份日志路径（mtime 作为最近成功备份时间）。 */
  backupStatusPath?: string;
  /** 数据目录（磁盘可用空间指标）。 */
  dataDir?: string;
  /** 慢请求告警阈值（毫秒）；默认 500，false 关闭。 */
  slowRequestThresholdMs?: number | false;
  now?: () => number;
}

const DEFAULT_RATE_LIMIT = { windowMs: 60_000, max: 600 };
const DEFAULT_SLOW_REQUEST_THRESHOLD_MS = 500;
const SLOW_REQUEST_PREFIXES = ['/api/chat', '/api/issues'] as const;

interface Bucket {
  count: number;
  resetAt: number;
}

export function registerObservability(
  app: FastifyInstance,
  options: ObservabilityOptions = {},
): void {
  const registry = options.registry ?? metrics;
  const now = options.now ?? Date.now;
  const rateLimit = options.rateLimit === false ? null : (options.rateLimit ?? DEFAULT_RATE_LIMIT);
  const slowThresholdMs = options.slowRequestThresholdMs === false
    ? null
    : Math.max(1, options.slowRequestThresholdMs ?? DEFAULT_SLOW_REQUEST_THRESHOLD_MS);
  const buckets = new Map<string, Bucket>();

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // request-id：透传客户端/网关 id，便于 Loki 与 access log 对齐
    const incoming = request.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && incoming.trim() ? incoming : randomUUID();
    (request as unknown as { requestId: string }).requestId = requestId;
    void reply.header('x-request-id', requestId);

    const path = (request.url ?? '/').split('?')[0] ?? '/';
    const limited = path.startsWith('/api') || path.startsWith('/v1');
    if (!rateLimit || !limited) return;

    // A paired host polls once per agent. Keep that traffic and history backfills
    // out of the phone's interactive budget, even behind a shared reverse proxy.
    // Only fixed route groups are keys. Never use untrusted device IDs or tokens.
    const group = path === '/api/chat/cloud/bridge/claim' ? 'poll'
      : /^\/api\/chat\/cloud\/bridge\/(threads|sync|visibility)$/.test(path) ? 'history'
      : path.startsWith('/api/chat/cloud/bridge/') ? 'relay'
      : path.split('/').slice(0, 3).join('/');
    const key = `${request.ip}:${group}`;
    const current = buckets.get(key);
    const nowMs = now();
    if (!current || current.resetAt <= nowMs) {
      buckets.set(key, { count: 1, resetAt: nowMs + rateLimit.windowMs });
      return;
    }
    current.count += 1;
    if (current.count > rateLimit.max) {
      const retryAfter = Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000));
      void reply.header('retry-after', String(retryAfter));
      registry.counter('daex_http_rate_limited_total', '被限流请求数', { route: normalizeRoute(request.url) });
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: `请求过于频繁，请在 ${retryAfter}s 后重试`,
          requestId,
        },
      });
    }
  });

  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    const route = normalizeRoute(request.url);
    const status = String(reply.statusCode);
    registry.counter('daex_http_requests_total', 'HTTP 请求数', {
      method: request.method,
      route,
      status,
    });
    const started = (request as unknown as { _startedAt?: number })._startedAt ?? now();
    const durationMs = Math.max(0, now() - started);
    registry.observe(
      'daex_http_request_duration_seconds',
      'HTTP 请求耗时（秒）',
      durationMs / 1000,
      { route },
    );
    if (reply.statusCode >= 500) {
      registry.counter('daex_errors_total', '错误数', { code: '5xx', route });
    }
    if (slowThresholdMs !== null && durationMs > slowThresholdMs) {
      // 只按路径前缀筛选，并优先记录 Fastify 路由模板（如 /api/chat/:id），
      // 避免把路径参数、query、凭据或消息正文写进日志。
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      if (SLOW_REQUEST_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
        const routePattern = request.routeOptions?.url || route;
        app.log.warn({
          slowRequest: true,
          method: request.method,
          route: routePattern,
          status: reply.statusCode,
          durationMs: Math.round(durationMs),
          thresholdMs: slowThresholdMs,
        }, '慢请求告警');
      }
    }
  });

  app.addHook('onRequest', async (request: FastifyRequest) => {
    (request as unknown as { _startedAt?: number })._startedAt = now();
  });

  // 500 演练路由：显式开关，避免生产误触发
  if (options.debugRoutes) {
    app.post('/debug/boom', async () => {
      throw new Error('debug boom：用于验证 5xx 告警链路');
    });
  }

  app.get('/metrics', async (request, reply) => {
    const expected = options.metricsToken?.trim();
    if (expected) {
      const token = request.headers['x-daex-token'];
      if (token !== expected) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'metrics token 不匹配' } });
      }
    } else {
      const ip = request.ip;
      const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
      if (!loopback) {
        return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '/metrics 仅允许回环访问' } });
      }
    }
    registry.gauge('daex_process_resident_memory_bytes', 'RSS 内存', process.memoryUsage().rss);
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(registry.render());
  });
}
