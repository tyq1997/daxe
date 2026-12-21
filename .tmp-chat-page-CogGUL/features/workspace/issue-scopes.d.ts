/** TAN-11009：工作区页面的数据范围判定，集中放在这里便于单测与页面共用。 */
import type { IssueRow } from '../issues/types.ts';
export declare function teamIssues(issues: readonly IssueRow[], teamId?: string | null): IssueRow[];
export type MyIssuesTab = 'assigned' | 'created' | 'subscribed' | 'activity';
/**
 * 「我的事项」的四个页签都基于同一批真实数据：
 * assigned 只认用户类型的 assignee（Agent 不算「分配给我」），
 * created 用服务端 creatorId 而不是本地 token，subscribed 用 API 返回的订阅 ID 集合。
 */
export declare function myIssues(issues: readonly IssueRow[], userId: string | null, tab: MyIssuesTab, subscriptions?: readonly string[]): IssueRow[];
