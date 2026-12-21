export interface ProjectMemberCandidate {
    userId: string;
    name: string;
    email?: string | null;
}
export interface CandidateSelection {
    leadId: string;
    memberIds: string[];
}
export interface CandidateRefresherOptions {
    /** 测试可注入 mock loader；默认读取团队成员 API。 */
    load?: (teamIds: string[]) => Promise<ProjectMemberCandidate[]>;
    /** 清空旧选项并保存切换前的选择。 */
    prepare: () => CandidateSelection;
    apply: (candidates: ProjectMemberCandidate[], previous: CandidateSelection) => void;
    fail?: (error: unknown) => void;
}
/**
 * TAN-11014 返工：团队快速切换时，只有最新一次请求可以写回 UI。
 * 早一轮请求的迟到响应（成功或失败）直接丢弃，避免旧团队候选覆盖新团队候选。
 */
export declare function createCandidateRefresher(options: CandidateRefresherOptions): (teamIds: string[]) => void;
/**
 * TAN-11014：创建弹窗与项目详情共用同一套候选加载逻辑。
 * 候选只来自项目参与团队；同一用户属于多个团队时去重，保留可展示姓名。
 */
export declare function loadProjectMemberCandidates(teamIds: string[]): Promise<ProjectMemberCandidate[]>;
