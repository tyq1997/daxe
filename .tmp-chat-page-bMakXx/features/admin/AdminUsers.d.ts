/**
 * TAN-10097 后台管理 · 用户管理（列表/搜索/角色/禁用/重置密码）。
 * 仅平台账号治理，不接课程业务。
 */
import { createSessionClient } from '../auth/session.ts';
type Client = ReturnType<typeof createSessionClient>;
export declare function mountAdminUsers(host: HTMLElement, client?: Client): () => void;
export {};
