import type { FastifyRequest } from 'fastify';
import { appError } from '../../http/errors.ts';
import type { McpIdentity } from './service.ts';

const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const localAuthority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function isPrivateIp(ip: string): boolean {
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^198\.1[89]\./.test(ip)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip)) return true;
  return false;
}

function isPrivateLan(request: FastifyRequest): boolean {
  const peerIp = normalizeIp(request.raw.socket.remoteAddress);
  if (!isPrivateIp(peerIp)) return false;
  const host = (request.headers.host ?? '').trim().toLowerCase();
  const hostOnly = host.startsWith('[')
    ? host.slice(1, host.indexOf(']'))
    : host.replace(/:\d+$/, '');
  return hostOnly === 'localhost' || isPrivateIp(hostOnly);
}

function isLoopback(request: FastifyRequest): boolean {
  const peer = request.raw.socket.remoteAddress;
  const host = request.headers.host;
  return Boolean(peer && loopbackAddresses.has(peer) && host && localAuthority.test(host));
}

/**
 * TAN-11025 返修：本机凭据/JWT 只接受回环连接；远程凭据及公网非回环调用必须 HTTPS；
 * 同局域网（RFC1918 / 私网段）内通过 agent_worker_keys 连回桌面端 Daxe 允许明文 HTTP。
 * 只有显式信任反向代理时才接受 x-forwarded-proto；Origin 存在时必须与 Host 一致。
 * local-mcp 与 agent-worker REST/MCP 共用这一套校验，避免入口之间出现边界差。
 */
export function validateMcpTransport(
  request: FastifyRequest,
  identity: McpIdentity,
  trustForwardedProto = false,
  remoteEnabled = true,
): void {
  const loopback = isLoopback(request);
  const privateLan = process.env['DAEX_MCP_ALLOW_LAN_HTTP'] !== '0' && isPrivateLan(request);
  const forwarded = trustForwardedProto ? request.headers['x-forwarded-proto'] : undefined;
  const https = request.protocol === 'https'
    || (typeof forwarded === 'string' && forwarded.split(',')[0]?.trim().toLowerCase() === 'https');

  if (identity.binding === 'remote' && !remoteEnabled) {
    throw appError('SERVICE_UNAVAILABLE', '远程 MCP 入口已关闭');
  }

  if (identity.authMethod === 'jwt' || identity.binding === 'local') {
    if (!loopback) throw appError('FORBIDDEN', '本机 MCP 只接受来自回环地址与同源的连接');
  } else if (identity.binding === 'remote') {
    // 显式选择 remote 的凭据即使请求来自回环，也必须走 HTTPS 入口。
    if (!https) throw appError('FORBIDDEN', '远程凭据只能通过 HTTPS 连接');
  } else {
    // 桌面端签发的 agent_worker_keys 允许回环与私网局域网 HTTP，公网仍强制 HTTPS。
    if (!loopback && !privateLan && !https) throw appError('FORBIDDEN', '远程调用与远程凭据只能通过 HTTPS 连接');
  }

  const origin = request.headers.origin;
  const host = request.headers.host?.toLowerCase() ?? '';
  if (origin !== undefined) {
    let sameOrigin = origin === `http://${host}` || origin === `https://${host}`;
    if (!sameOrigin && https) {
      try {
        sameOrigin = new URL(origin).host.toLowerCase() === host;
      } catch {
        sameOrigin = false;
      }
    }
    if (!sameOrigin) throw appError('FORBIDDEN', 'MCP 请求来源与 Host 不一致');
  }
}
