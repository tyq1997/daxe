/**
 * 知识库范围（个人/团队/项目）与可见性。
 *
 * 团队归属来自服务端 ACL。本机分类与宿主权限只用于过滤服务端已经返回的集合。
 */

export type Scope = 'personal' | 'team' | 'project';

export const SCOPES: ReadonlyArray<{ value: Scope; label: string }> = [
  { value: 'personal', label: '个人' },
  { value: 'team', label: '团队' },
  { value: 'project', label: '项目' },
];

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
export function visibleCollections<T extends ScopedCollection>(
  collections: T[],
  permissions: KbPermissions = {},
): T[] {
  const allowed = permissions.allowedScopes ?? ['personal', 'team', 'project'];
  return collections.filter((collection) => {
    const scope = collection.scope ?? 'personal';
    if (!allowed.includes(scope)) return false;
    if (scope === 'project' && permissions.projectIds) {
      return Boolean(collection.projectId && permissions.projectIds.includes(collection.projectId));
    }
    return true;
  });
}

const STORAGE_KEY = 'daex.kb.scopes';

export function loadScopedOverrides(storage: Storage | undefined = globalThis.localStorage): Record<string, { scope: Scope; projectId?: string }> {
  if (!storage) return {};
  try {
    return JSON.parse(storage.getItem(STORAGE_KEY) ?? '{}') as Record<string, { scope: Scope; projectId?: string }>;
  } catch {
    return {};
  }
}

export function saveScopedOverride(
  collectionId: string,
  value: { scope: Scope; projectId?: string },
  storage: Storage | undefined = globalThis.localStorage,
): void {
  if (!storage) return;
  const current = loadScopedOverrides(storage);
  storage.setItem(STORAGE_KEY, JSON.stringify({ ...current, [collectionId]: value }));
}

/** 权限提示文案（UI 展示用）。 */
export function permissionHint(scope: Scope, permissions: KbPermissions = {}): string {
  if (permissions.allowedScopes && !permissions.allowedScopes.includes(scope)) {
    return `当前账号没有${SCOPES.find((item) => item.value === scope)?.label ?? scope}知识库权限`;
  }
  return '';
}
