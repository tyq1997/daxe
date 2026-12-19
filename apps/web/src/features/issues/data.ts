import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import type { IssueRow } from './types.ts';

export type LoadState = 'loading' | 'ready' | 'error';

export interface IssueSource {
  load(signal?: AbortSignal): Promise<IssueRow[]>;
}

/**
 * M1-1 `/api/issues` 返回的行（服务端是扁平的 assigneeType/assigneeId）。
 * 与 `IssueRow` 分开声明：API 契约变化时只改这一处映射，视图不受影响。
 */
export interface IssueApiRow {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: string;
  assigneeType?: string | null;
  assigneeId?: string | null;
  labelIds?: string[];
  projectId?: string | null;
  milestoneId?: string | null;
  /** TAN-11009：团队隔离与「已创建」筛选需要服务端原始字段。 */
  teamId?: string;
  creatorType?: string;
  creatorId?: string;
  version?: number;
  /** 服务端 issues.sort_order（TAN-9829）；旧服务端缺省时回退编号。 */
  sortOrder?: number;
  archivedAt?: string | null;
  /** TAN-11022：所属周期。 */
  cycleId?: string | null;
  /** TAN-11021：分诊字段。 */
  triageState?: string | null;
  triageSource?: string | null;
  triageReason?: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface IssueApiPage {
  items: IssueApiRow[];
  nextCursor: string | null;
}

/** 服务端 `ListIssuesQuerySchema` 的 limit 上限；超过会被 400，必须按这个值分页。 */
export const API_PAGE_LIMIT = 100;

/** 分页上限保护：10k 条 = 100 页；避免服务端游标异常时无限循环。 */
export const MAX_PAGES = 100;

/**
 * 从 identifier（如 `DCL-12`）取序号。
 *
 * 服务端 `IssueView` 目前**不暴露** sortOrder，manual 排序没有真实序字段。
 * 这里用编号序号作为确定性替代语义：编号天然反映创建顺序，且跨端稳定。
 * 若将来服务端加了 sortOrder，只需在此优先取它。
 */
export function sortOrderFromIdentifier(identifier: string): number {
  const match = /-(\d+)$/.exec(identifier);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/** 扁平 → 嵌套 assignee；两边都空则视为未指派。 */
export function mapApiIssue(row: IssueApiRow): IssueRow {
  const assignee =
    row.assigneeType && row.assigneeId
      ? { type: row.assigneeType as 'user' | 'agent', id: row.assigneeId }
      : null;
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    state: row.state as IssueRow['state'],
    priority: row.priority as IssueRow['priority'],
    assignee,
    labelIds: row.labelIds ?? [],
    ...(typeof row.version === 'number' ? { version: row.version } : {}),
    projectId: row.projectId ?? null,
    ...(row.milestoneId !== undefined ? { milestoneId: row.milestoneId } : {}),
    ...(row.teamId ? { teamId: row.teamId } : {}),
    ...(row.creatorType ? { creatorType: row.creatorType } : {}),
    ...(row.creatorId ? { creatorId: row.creatorId } : {}),
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    ...(row.archivedAt !== undefined ? { archivedAt: row.archivedAt } : {}),
    sortOrder: typeof row.sortOrder === 'number' ? row.sortOrder : sortOrderFromIdentifier(row.identifier),
    ...(row.cycleId ? { cycleId: row.cycleId } : {}),
    ...(row.triageState ? { triageState: row.triageState } : {}),
    ...(row.triageSource ? { triageSource: row.triageSource } : {}),
    ...(row.triageReason ? { triageReason: row.triageReason } : {}),
  };
}

/**
 * 默认数据源：真实 `/api/issues`。
 *
 * - `limit` 用服务端上限 100（不是 10000，否则 400 VALIDATION_ERROR）；
 * - 按 `nextCursor` 循环翻页直到取完或达到 `MAX_PAGES`；
 * - 任意一页失败直接抛出，让视图进入 error 态，而不是静默显示半截数据。
 */
export class ApiIssueSource implements IssueSource {
  private readonly client: ApiClient;
  private readonly scopeTeamId: string | undefined;

  constructor(client: ApiClient = createApiClient({ onError: () => {} }), scopeTeamId?: string) {
    this.client = client;
    this.scopeTeamId = scopeTeamId;
  }

  async load(signal?: AbortSignal): Promise<IssueRow[]> {
    const rows: IssueRow[] = [];
    let cursor: string | null = null;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query: Record<string, string | number> = { limit: API_PAGE_LIMIT };
      if (cursor) query['cursor'] = cursor;
      // 登录态下 /api/issues 必须带团队头；静态令牌的单租户模式不能带，否则会被判为冒充成员。
      const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
      const teamId = signedIn && typeof localStorage !== 'undefined'
        ? this.scopeTeamId ?? readCurrentTeam(localStorage)
        : null;
      const data = await this.client.get<IssueApiPage>('/api/issues', {
        query: this.scopeTeamId ? { ...query, teamId: this.scopeTeamId } : query,
        ...(teamId ? { headers: { 'x-daex-team': teamId } } : {}),
        signal,
      });
      const items = Array.isArray(data?.items) ? data.items : [];
      rows.push(...items.map(mapApiIssue));
      cursor = data?.nextCursor ?? null;
      if (!cursor || items.length === 0) break;
    }

    return rows;
  }
}

/**
 * 确定性生成 1 万条 issue，用于：
 * - `?demo=seed` 演示；
 * - 性能验收（10k 虚拟滚动），不依赖后端数据量。
 *
 * 用简单的线性同余代替 Math.random，保证每次生成一致，便于截图/回归对比。
 */
export function generateSeedIssues(count = 10_000): IssueRow[] {
  const states = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
  const priorities = ['urgent', 'high', 'medium', 'low', 'none'] as const;
  const labels = ['design', 'frontend', 'backend', 'protocol', 'core', 'docs'];
  const people = ['w1', 'w2', 'w3', 'w4', 'w5', 'cat'];
  const base = Date.parse('2026-01-01T00:00:00.000Z');

  let seed = 42;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)] as T;

  const rows: IssueRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const isAgent = next() > 0.4;
    const person = pick(people);
    const updatedAt = new Date(base + i * 60_000).toISOString();
    rows.push({
      id: `seed-${i}`,
      identifier: `DAE-${10000 - i}`,
      title: `示例事项 #${i}：${pick(['修复', '实现', '重构', '评审', '补测'])}${pick(labels)}相关逻辑`,
      state: pick(states),
      priority: pick(priorities),
      assignee:
        next() > 0.15
          ? { type: isAgent ? 'agent' : 'user', id: person, name: person.toUpperCase() }
          : null,
      labelIds: next() > 0.3 ? [pick(labels)] : [],
      projectId: next() > 0.5 ? `proj-${Math.floor(next() * 5)}` : null,
      updatedAt,
      createdAt: new Date(base + i * 30_000).toISOString(),
      sortOrder: i,
    });
  }
  return rows;
}
