/**
 * 知识库范围（个人/团队/项目）与可见性。
 *
 * 服务端当前没有 ACL 字段：范围存在前端 `scopeByCollection`（localStorage），
 * 配合可注入的 `permissions` 判断可见性；接入真 ACL 时只需替换 `canView()`。
 */
export type Scope = 'personal' | 'team' | 'project';
export declare const SCOPES: ReadonlyArray<{
    value: Scope;
    label: string;
}>;
export interface KbPermissions {
    /** 当前用户可访问的 scope；缺省全部可见。 */
    allowedScopes?: Scope[];
    /** 项目范围下可访问的 projectId。 */
    projectIds?: string[];
}
export interface ScopedCollection {
    id: string;
    name: string;
    description?: string | null;
    scope?: Scope;
    projectId?: string | null;
}
/** 无权限的集合不可见：scope 不在允许列表、或项目不匹配都过滤掉。 */
export declare function visibleCollections<T extends ScopedCollection>(collections: T[], permissions?: KbPermissions): T[];
export declare function loadScopedOverrides(storage?: Storage | undefined): Record<string, {
    scope: Scope;
    projectId?: string;
}>;
export declare function saveScopedOverride(collectionId: string, value: {
    scope: Scope;
    projectId?: string;
}, storage?: Storage | undefined): void;
/** 权限提示文案（UI 展示用）。 */
export declare function permissionHint(scope: Scope, permissions?: KbPermissions): string;
