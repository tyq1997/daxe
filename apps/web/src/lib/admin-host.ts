/**
 * 管理后台主机入口隔离（TAN-10097）。
 *
 * 管理页只允许通过 admin.daxe.online 访问；主站 www.daxe.online / daxe.online
 * 即使手工拼 `#/admin/users` 也不会挂载管理组件（服务端仍有 role=admin 二次校验）。
 * 本机 localhost/127.0.0.1 放行，便于开发与 DOM 测试。
 */

export const ADMIN_HOST = 'admin.daxe.online';
export const ADMIN_HOME_HASH = '#/admin/home';
export const ADMIN_LOGIN_HASH = '#/login';
export const ADMIN_PREVIEW_STORAGE_KEY = 'daex.adminHostPreview';

export function isAdminHost(hostname: string): boolean {
  return hostname.trim().toLowerCase() === ADMIN_HOST;
}

export function canUseAdminRoute(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (host === ADMIN_HOST) return true;
  // 开发/测试入口（生产主站域名不在白名单）
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/**
 * 判断当前是否运行在独立管理后台站点模式：
 * - 生产域名 admin.daxe.online 始终为管理后台模式；
 * - 本机开发 / Daxe Studio 预览（localhost / 127.0.0.1）通过 `?admin=1` 开启，并在当前标签页 sessionStorage 保持。
 */
export function isAdminSite(
  loc: { hostname: string; search?: string } = location,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): boolean {
  if (isAdminHost(loc.hostname)) return true;
  if (!canUseAdminRoute(loc.hostname)) return false;
  const store = storage === undefined
    ? (() => {
        try {
          return globalThis.sessionStorage ?? null;
        } catch {
          return null;
        }
      })()
    : storage;
  const params = new URLSearchParams(loc.search ?? '');
  const flag = params.get('admin');
  if (flag === '1' || flag === 'true') {
    try {
      store?.setItem(ADMIN_PREVIEW_STORAGE_KEY, '1');
    } catch {
      /* ignore */
    }
    return true;
  }
  if (flag === '0' || flag === 'false') {
    try {
      store?.removeItem(ADMIN_PREVIEW_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    return false;
  }
  try {
    return store?.getItem(ADMIN_PREVIEW_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isAdminAllowedHash(hash: string): boolean {
  const path = (hash || '').split('?')[0] ?? '';
  return (
    path === '#/admin/home'
    || path === '#/admin/users'
    || path === '#/admin/messages'
    || path === '#/admin/feedback'
  );
}

/**
 * admin.daxe.online 专属路由守卫：
 * - 以 #/admin/home 作为管理后台首页（首屏）；
 * - 取消注册画面与入口（#/register 不可访问）；
 * - 未登录打开任意路径自动跳转 #/login；
 * - 已登录访问根路径、#/home、#/register 或非后台路径自动跳转首页 #/admin/home。
 */
export function resolveAdminHostRedirect(
  hostname: string,
  hash: string,
  loggedIn: boolean,
  forceAdminSite = false,
): string | null {
  if (!forceAdminSite && !isAdminHost(hostname)) return null;
  const path = (hash || '').split('?')[0] ?? '';
  if (!loggedIn) {
    return path === ADMIN_LOGIN_HASH ? null : ADMIN_LOGIN_HASH;
  }
  if (path === ADMIN_LOGIN_HASH || isAdminAllowedHash(hash)) {
    return null;
  }
  return ADMIN_HOME_HASH;
}