/**
 * TAN-11040：模型连接与旧 provider 设置共用的上游地址规则。
 *
 * 只做纯字符串/URL 处理，不发起请求，便于单测与服务端复用：
 * - base URL 允许任意数量尾部斜杠，拼接时归一化为一个；
 * - 仅允许 http/https，且不接受 URL 内嵌用户名/密码/查询/片段；
 * - http 明文只允许回环或显式可信主机；https 不做主机白名单。
 */

export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export interface EndpointValidation {
  ok: boolean;
  message?: string;
  /** 归一化后的 base URL（去掉尾部斜杠）。 */
  root?: string;
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

export function validateUpstreamBaseUrl(
  input: string,
  trustedHosts: readonly string[] = [],
): EndpointValidation {
  const value = input.trim();
  if (!value) return { ok: false, message: 'baseUrl 不能为空' };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: 'baseUrl 不是合法 URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: 'baseUrl 只支持 http/https' };
  }
  if (url.username || url.password) {
    return { ok: false, message: 'baseUrl 不允许内嵌用户名或密码' };
  }
  if (url.search || url.hash) {
    return { ok: false, message: 'baseUrl 不允许带查询参数或片段' };
  }

  const host = normalizeHost(url.hostname);
  const trusted = new Set(trustedHosts.map((item) => normalizeHost(item.trim())).filter(Boolean));
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(host) && !trusted.has(host)) {
    return {
      ok: false,
      message: `明文 http 只允许本机回环或可信主机，${host} 不在允许列表`,
    };
  }
  return { ok: true, root: value.replace(/\/+$/, '') };
}

/** 把 base URL 与路径片段拼接成上游 URL；两端斜杠都归一化。 */
export function joinUpstreamUrl(baseUrl: string, path: string): string {
  const root = baseUrl.trim().replace(/\/+$/, '');
  const suffix = path.trim().replace(/^\/+/, '');
  return suffix ? `${root}/${suffix}` : root;
}
