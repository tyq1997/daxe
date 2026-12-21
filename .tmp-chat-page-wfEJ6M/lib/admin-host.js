/**
 * 管理后台主机入口隔离（TAN-10097）。
 *
 * 管理页只允许通过 admin.daxe.online 访问；主站 www.daxe.online / daxe.online
 * 即使手工拼 `#/admin/users` 也不会挂载管理组件（服务端仍有 role=admin 二次校验）。
 * 本机 localhost/127.0.0.1 放行，便于开发与 DOM 测试。
 */
export const ADMIN_HOST = 'admin.daxe.online';
export function isAdminHost(hostname) {
    return hostname.trim().toLowerCase() === ADMIN_HOST;
}
export function canUseAdminRoute(hostname) {
    const host = hostname.trim().toLowerCase();
    if (host === ADMIN_HOST)
        return true;
    // 开发/测试入口（生产主站域名不在白名单）
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}
//# sourceMappingURL=admin-host.js.map