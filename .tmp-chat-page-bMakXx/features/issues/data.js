import { createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
import { readCurrentTeam } from "../teams/team-context.js";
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
export function sortOrderFromIdentifier(identifier) {
    const match = /-(\d+)$/.exec(identifier);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}
/** 扁平 → 嵌套 assignee；两边都空则视为未指派。 */
export function mapApiIssue(row) {
    const assignee = row.assigneeType && row.assigneeId
        ? { type: row.assigneeType, id: row.assigneeId }
        : null;
    return {
        id: row.id,
        identifier: row.identifier,
        title: row.title,
        state: row.state,
        priority: row.priority,
        assignee,
        labelIds: row.labelIds ?? [],
        ...(typeof row.version === 'number' ? { version: row.version } : {}),
        projectId: row.projectId ?? null,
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
export class ApiIssueSource {
    client;
    constructor(client = createApiClient({ onError: () => { } })) {
        this.client = client;
    }
    async load(signal) {
        const rows = [];
        let cursor = null;
        for (let page = 0; page < MAX_PAGES; page += 1) {
            const query = { limit: API_PAGE_LIMIT };
            if (cursor)
                query['cursor'] = cursor;
            // 登录态下 /api/issues 必须带团队头；静态令牌的单租户模式不能带，否则会被判为冒充成员。
            const signedIn = Boolean(createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY));
            const teamId = signedIn && typeof localStorage !== 'undefined'
                ? readCurrentTeam(localStorage)
                : null;
            const data = await this.client.get('/api/issues', {
                query,
                ...(teamId ? { headers: { 'x-daex-team': teamId } } : {}),
                signal,
            });
            const items = Array.isArray(data?.items) ? data.items : [];
            rows.push(...items.map(mapApiIssue));
            cursor = data?.nextCursor ?? null;
            if (!cursor || items.length === 0)
                break;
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
export function generateSeedIssues(count = 10_000) {
    const states = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];
    const priorities = ['urgent', 'high', 'medium', 'low', 'none'];
    const labels = ['design', 'frontend', 'backend', 'protocol', 'core', 'docs'];
    const people = ['w1', 'w2', 'w3', 'w4', 'w5', 'cat'];
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    let seed = 42;
    const next = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };
    const pick = (arr) => arr[Math.floor(next() * arr.length)];
    const rows = [];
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
            assignee: next() > 0.15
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
//# sourceMappingURL=data.js.map