import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.ts';
import { appError } from './errors.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 本地鉴权：所有非 GET/HEAD/OPTIONS 请求必须带 `x-daex-token`。
 * AUTH_TOKEN 为空 = 开发模式关闭校验（服务只监听 127.0.0.1）。
 */
export function registerAuth(app: FastifyInstance, config: AppConfig): void {
  app.addHook('onRequest', async (request) => {
    if (!config.authEnabled) return;
    if (SAFE_METHODS.has(request.method)) return;
    // 账号体系自行鉴权（JWT / 匿名注册登录）；不能要求先有静态 AUTH_TOKEN。
    if (request.url.startsWith('/api/auth/')) return;
    // 后台管理自带 JWT + platform role 校验，写接口不走 dashboard 静态 token。
    if (request.url.startsWith('/api/admin/')) return;
    if (request.routeOptions.url === '/api/feedback') return; // 用户 JWT 或桌面安全会话，由路由校验
    // TAN-11118：论坛写接口使用 Daxe 用户 JWT（作者/审核员），不要求 dashboard 静态 token。
    if (request.url.startsWith('/api/forum/')) return;
    // 设备配对：设备侧没有 dashboard token，只能凭一次性配对码；其它 /api/devices/* 仍需鉴权。
    // 设备域自行鉴权：管理接口要求 dashboard token/用户 JWT；pair 凭配对码；ticket 凭设备 Bearer。
    if (request.url.startsWith('/api/devices/')) return;
    if (request.url.startsWith('/api/agent-worker/')) return;
    if (request.url.startsWith('/api/memory-relay/')) return;
    // AND-7：云同步写接口使用用户 JWT；路由内强制登录/团队范围与本地单租户 token。
    if (request.url.startsWith('/api/sync/')) return;
    // TAN-11178：桌面后台自动对齐团队时只持有云端用户 JWT（安全存储，不读浏览器
    // localStorage 的静态 token）。团队路由自身会校验 Bearer；无 Bearer 的本地
    // 桌面写入仍必须带 x-daex-token。
    if (
      (request.url === '/api/teams' ||
        request.url.startsWith('/api/teams/') ||
        request.url.startsWith('/api/teams?')) &&
      typeof request.headers.authorization === 'string' &&
      /^Bearer\s+\S+$/i.test(request.headers.authorization)
    ) {
      return;
    }
    // TAN-11213：账号 Profile / 接力策略的写接口也接受用户 JWT（路由内按团队角色鉴权）；
    // 无 Bearer 的本地写入仍必须带 x-daex-token。
    if (
      (request.url === '/api/account-profiles' ||
        request.url.startsWith('/api/account-profiles/') ||
        request.url.startsWith('/api/account-profiles?') ||
        request.url === '/api/relay-policies' ||
        request.url.startsWith('/api/relay-policies/') ||
        request.url.startsWith('/api/relay-policies?')) &&
      typeof request.headers.authorization === 'string' &&
      /^Bearer\s+\S+$/i.test(request.headers.authorization)
    ) {
      return;
    }
    // AND-15：云端会话只接受用户 JWT（手机无本地单租户绕过），路由内校验团队与设备。
    if (request.url.startsWith('/api/chat/cloud/')) return;
    // AND-13：消息通知写接口（标记已读/全部已读）自行校验用户 Bearer JWT。
    if (
      (request.url === '/api/notifications' ||
        request.url.startsWith('/api/notifications/') ||
        request.url.startsWith('/api/notifications?')) &&
      typeof request.headers.authorization === 'string' &&
      /^Bearer\s+\S+$/i.test(request.headers.authorization)
    ) {
      return;
    }
    // 摘要上传由路由验证配对设备令牌、账号及团队，不能使用本地管理令牌代替。
    if (request.method === 'POST' && request.routeOptions.url === '/api/automation/patrol-desktop') return;
    // The mobile endpoint checks the bearer, team permission and paired device owner itself.
    if (request.method === 'POST' && request.routeOptions.url === '/api/automation/mobile-execution' &&
        /^Bearer\s+\S+$/i.test(request.headers.authorization ?? '')) return;
    // 新用户可用 JWT 注册远程 Worker。注册入口会验证 JWT 和允许的接入方式。
    if (request.method === 'POST' && request.routeOptions.url === '/api/agents' &&
        typeof request.headers.authorization === 'string' && /^Bearer\s+\S+$/i.test(request.headers.authorization)) return;
    if (request.routeOptions.config.daexLocalMcp || request.routeOptions.config.daexMcp) return;
    if (request.routeOptions.config.daexUsageScope) return; // 用量路由按请求范围鉴权。

    const provided = request.headers['x-daex-token'];
    if (typeof provided !== 'string' || provided !== config.authToken) {
      throw appError('UNAUTHORIZED', 'Missing or invalid x-daex-token');
    }
  });
}
