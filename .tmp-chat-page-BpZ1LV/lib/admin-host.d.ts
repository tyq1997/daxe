/**
 * 管理后台主机入口隔离（TAN-10097）。
 *
 * 管理页只允许通过 admin.daxe.online 访问；主站 www.daxe.online / daxe.online
 * 即使手工拼 `#/admin/users` 也不会挂载管理组件（服务端仍有 role=admin 二次校验）。
 * 本机 localhost/127.0.0.1 放行，便于开发与 DOM 测试。
 */
export declare const ADMIN_HOST = "admin.daxe.online";
export declare function isAdminHost(hostname: string): boolean;
export declare function canUseAdminRoute(hostname: string): boolean;
