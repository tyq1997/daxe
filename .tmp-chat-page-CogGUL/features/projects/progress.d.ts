/** 项目/里程碑的纯计算逻辑（与 React/DOM 解耦，便于单测）。 */
export interface IssueCounts {
    total: number;
    done: number;
    canceled?: number;
}
export interface MilestoneLike {
    id: string;
    name: string;
    targetAt: string | null;
    state: string;
    issueCounts: {
        total: number;
        done: number;
    };
}
export interface ProjectLike {
    id: string;
    name: string;
    description?: string | null;
    priority?: string;
    health?: string;
    /** TAN-11020：由项目 API 返回，前端不重复推导。 */
    lastUpdateAt?: string | null;
    healthStale?: boolean;
    dueReminder?: boolean;
    leadId?: string | null;
    state: string;
    /** TAN-11018：列表数据可能还没有开始日期；时间线按缺日期规则处理。 */
    startAt?: string | null;
    targetAt: string | null;
    issueCounts: IssueCounts;
    progressPercent: number;
    /** TAN-11013：主团队与全部归属团队（旧数据可能没有）。 */
    teamId?: string | null;
    primaryTeamId?: string | null;
    teamIds?: string[];
    /** TAN-11015：项目标签（独立于事项标签）与归档状态（旧数据可能没有）。 */
    labels?: Array<{
        id: string;
        name: string;
        color: string;
        teamId: string | null;
    }>;
    labelIds?: string[];
    archivedAt?: string | null;
    agents?: Array<{
        id: string;
        name: string;
        role: string;
        status: string;
        activeRuns: number;
    }>;
}
/** 完成率：done / (total - canceled)，0–100 整数；空项目为 0。 */
export declare function progressPercent(counts: IssueCounts): number;
/** 目标日已过且未完成 → 延期（canceled/done 不算延期）。 */
export declare function isOverdue(targetAt: string | null, state: string, now?: number): boolean;
/** 里程碑按 position 排序；无里程碑的 issue 归到 “未分配”。 */
export declare function groupIssuesByMilestone<T extends {
    milestoneId?: string | null;
}>(issues: readonly T[], milestones: readonly Pick<MilestoneLike, 'id' | 'name'>[]): Array<{
    id: string;
    name: string;
    issues: T[];
}>;
/** 从项目页新建 issue：默认带上 projectId，可选默认 milestoneId。 */
export declare function newIssueDefaults(projectId: string, milestoneId?: string): {
    projectId: string;
    milestoneId?: string;
};
/** 项目卡片上要展示的一行摘要。 */
export declare function projectSummary(project: ProjectLike, now?: number): string;
