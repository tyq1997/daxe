/**
 * 知识库范围（个人/团队/项目）与可见性。
 *
 * 服务端当前没有 ACL 字段：范围存在前端 `scopeByCollection`（localStorage），
 * 配合可注入的 `permissions` 判断可见性；接入真 ACL 时只需替换 `canView()`。
 */
export const SCOPES = [
    { value: 'personal', label: '个人' },
    { value: 'team', label: '团队' },
    { value: 'project', label: '项目' },
];
/** 无权限的集合不可见：scope 不在允许列表、或项目不匹配都过滤掉。 */
export function visibleCollections(collections, permissions = {}) {
    const allowed = permissions.allowedScopes ?? ['personal', 'team', 'project'];
    return collections.filter((collection) => {
        const scope = collection.scope ?? 'personal';
        if (!allowed.includes(scope))
            return false;
        if (scope === 'project' && permissions.projectIds) {
            return Boolean(collection.projectId && permissions.projectIds.includes(collection.projectId));
        }
        return true;
    });
}
const STORAGE_KEY = 'daex.kb.scopes';
export function loadScopedOverrides(storage = globalThis.localStorage) {
    if (!storage)
        return {};
    try {
        return JSON.parse(storage.getItem(STORAGE_KEY) ?? '{}');
    }
    catch {
        return {};
    }
}
export function saveScopedOverride(collectionId, value, storage = globalThis.localStorage) {
    if (!storage)
        return;
    const current = loadScopedOverrides(storage);
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...current, [collectionId]: value }));
}
/** 权限提示文案（UI 展示用）。 */
export function permissionHint(scope, permissions = {}) {
    if (permissions.allowedScopes && !permissions.allowedScopes.includes(scope)) {
        return `当前账号没有${SCOPES.find((item) => item.value === scope)?.label ?? scope}知识库权限`;
    }
    return '';
}
//# sourceMappingURL=scope.js.map