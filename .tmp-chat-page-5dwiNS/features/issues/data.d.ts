import { type ApiClient } from '../../lib/api.ts';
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
export declare const API_PAGE_LIMIT = 100;
/** 分页上限保护：10k 条 = 100 页；避免服务端游标异常时无限循环。 */
export declare const MAX_PAGES = 100;
/**
 * 从 identifier（如 `DCL-12`）取序号。
 *
 * 服务端 `IssueView` 目前**不暴露** sortOrder，manual 排序没有真实序字段。
 * 这里用编号序号作为确定性替代语义：编号天然反映创建顺序，且跨端稳定。
 * 若将来服务端加了 sortOrder，只需在此优先取它。
 */
export declare function sortOrderFromIdentifier(identifier: string): number;
/** 扁平 → 嵌套 assignee；两边都空则视为未指派。 */
export declare function mapApiIssue(row: IssueApiRow): IssueRow;
/**
 * 默认数据源：真实 `/api/issues`。
 *
 * - `limit` 用服务端上限 100（不是 10000，否则 400 VALIDATION_ERROR）；
 * - 按 `nextCursor` 循环翻页直到取完或达到 `MAX_PAGES`；
 * - 任意一页失败直接抛出，让视图进入 error 态，而不是静默显示半截数据。
 */
export declare class ApiIssueSource implements IssueSource {
    private readonly client;
    constructor(client?: ApiClient);
    load(signal?: AbortSignal): Promise<IssueRow[]>;
}
/**
 * 确定性生成 1 万条 issue，用于：
 * - `?demo=seed` 演示；
 * - 性能验收（10k 虚拟滚动），不依赖后端数据量。
 *
 * 用简单的线性同余代替 Math.random，保证每次生成一致，便于截图/回归对比。
 */
export declare function generateSeedIssues(count?: number): IssueRow[];
