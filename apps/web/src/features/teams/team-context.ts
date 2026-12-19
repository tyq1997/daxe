/** 当前团队上下文 + 按团队过滤（TAN-9891）。 */

export const CURRENT_TEAM_KEY = 'daex.currentTeamId';

export interface TeamOption {
  id: string;
  name: string;
  key: string;
}

export interface TeamScoped {
  teamId?: string | null;
}

/** 读取当前团队；没有则返回 null（个人视图）。 */
export function readCurrentTeam(storage: { getItem(key: string): string | null } | null): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(CURRENT_TEAM_KEY);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export function writeCurrentTeam(
  storage: { setItem(key: string, value: string): void; removeItem?(key: string): void } | null,
  teamId: string | null,
): void {
  if (!storage) return;
  try {
    // 统一写字符串：null → 空串（readCurrentTeam 会把空串归一为 null）
    storage.setItem(CURRENT_TEAM_KEY, teamId ?? '');
  } catch {
    // 隐私模式忽略
  }
}

/**
 * 登录或工作区加载后解析应选中的团队（PC 端与云端 Web 通用）：
 * - 已选团队仍在列表内则保留；
 * - 未选或已失效且列表非空时默认选中第一个团队；
 * - 无任何团队时返回 null。
 */
export function resolveInitialTeam(
  teams: readonly TeamOption[] | null | undefined,
  storedTeamId: string | null,
): string | null {
  if (!teams || teams.length === 0) return null;
  if (storedTeamId && teams.some((item) => item.id === storedTeamId)) return storedTeamId;
  return teams[0]!.id;
}

/**
 * 按团队过滤：选中团队时只保留该团队资源 + 个人资源（teamId 为空）。
 * 未选团队（个人视图）时保留 teamId 为空的资源。
 */
export function filterByTeam<T extends TeamScoped>(items: readonly T[], teamId: string | null): T[] {
  return items.filter((item) => (teamId ? item.teamId === teamId || !item.teamId : !item.teamId));
}

/** 团队切换后需要通知哪些视图刷新。 */
export const TEAM_CHANGED_EVENT = 'daex:team-changed';

export function notifyTeamChanged(
  target: { dispatchEvent(event: unknown): boolean } | null,
  teamId: string | null,
): void {
  if (!target) return;
  try {
    const EventCtor = (globalThis as { CustomEvent?: new (type: string, init?: { detail?: unknown }) => unknown })
      .CustomEvent;
    target.dispatchEvent(EventCtor ? new EventCtor(TEAM_CHANGED_EVENT, { detail: { teamId } }) : { type: TEAM_CHANGED_EVENT });
  } catch {
    // 非浏览器环境（测试）忽略
  }
}