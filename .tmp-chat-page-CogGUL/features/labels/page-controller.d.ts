/**
 * Issue 页面数据控制器（M1-5 返工）：把 UI 动作接到真实 API，失败回滚。
 *
 * 依赖注入 `IssueApi` / `LabelApi`，便于在 Fastify inject 上做联调测试；
 * 页面只通过这里读写，不再直接改内存 seed 数组。
 */
import type { IssueApi, IssueRecord } from '../issues/issues-api.ts';
import type { LabelApi, LabelGroupApi } from '../labels/api.ts';
import type { IssuePriority, LabelGroupRecord, LabelRecord } from '../labels/types.ts';
export interface IssueRow {
    id: string;
    /** 人类可读编号（DCL-1），列表直接显示，不能用 UUID 截断。 */
    identifier: string;
    title: string;
    /** 列表展示用的简化状态（服务端 6 态折叠成 4 类）。 */
    status: 'in-progress' | 'todo' | 'done' | 'blocked';
    priority: IssuePriority;
    labels: string[];
    assignee: string;
    assigneeType: string | null;
    assigneeId: string | null;
    projectId: string | null;
    updatedAt: string;
    version: number;
}
/** 服务端状态 → 列表状态（保持与旧演示数据一致的视觉）。 */
export declare function mapState(state: string): IssueRow['status'];
export declare function toIssueRow(record: IssueRecord): IssueRow;
/** 服务端标签 → 视图（issueCount 由服务端带；缺省 0）。 */
export declare function toLabelRecord(label: LabelRecord & {
    issueCount?: number;
}): LabelRecord;
export interface LabelsPageState {
    issues: IssueRow[];
    labels: LabelRecord[];
    /** TAN-11011：标签组与组内标签一起加载，选择器按组展示。 */
    groups: LabelGroupRecord[];
    /** 后端不可用时的降级标记（页面会提示“示例数据”）。 */
    offline: boolean;
    error: string | null;
}
export interface IssueControllerDeps {
    issuesApi: IssueApi;
    labelsApi: LabelApi;
    /** TAN-11011：标签组 API；不注入时保持旧行为（无分组）。 */
    groupApi?: LabelGroupApi;
    /** 当前团队：用于“本团队 + 全局继承”的作用域筛选。 */
    teamId?: string;
    onState: (state: LabelsPageState) => void;
    /** 错误提示（页面接 toast）。 */
    onError?: (message: string) => void;
    /** 演示数据：仅当后端不可用时使用。 */
    fallback?: {
        issues: IssueRow[];
        labels: LabelRecord[];
        groups?: LabelGroupRecord[];
    };
}
/** 控制器：页面所有写操作都走这里，保证「先服务端成功、再改 UI」。 */
export declare class IssuePageController {
    private state;
    private readonly deps;
    constructor(deps: IssueControllerDeps);
    getState(): LabelsPageState;
    private emit;
    private fail;
    private scopeParams;
    /** 标签组是增强信息：异步加载，失败不影响 issue/标签展示。 */
    private loadGroups;
    /** 启动加载：GET /api/labels + GET /api/issues；失败才用 fallback 并标记 offline。 */
    load(): Promise<LabelsPageState>;
    createLabel(name: string, color: string): Promise<LabelRecord | null>;
    updateLabel(id: string, name: string, color: string): Promise<LabelRecord | null>;
    deleteLabel(id: string): Promise<boolean>;
    mergeLabels(sourceId: string, targetId: string): Promise<boolean>;
    /** TAN-11011：标签组写操作统一 reload，保证组内标签归属与服务端一致。 */
    private reloadGroups;
    createLabelGroup(name: string, isExclusive: boolean): Promise<boolean>;
    updateLabelGroup(id: string, patch: {
        version: number;
        name?: string;
        position?: number;
        isExclusive?: boolean;
        isActive?: boolean;
        replacesGroupId?: string | null;
    }): Promise<boolean>;
    mergeLabelGroups(sourceId: string, targetId: string): Promise<boolean>;
    removeLabelGroup(id: string): Promise<boolean>;
    moveLabelToGroup(labelId: string, groupId: string | null): Promise<boolean>;
    /** popover 保存：PUT 整组；失败回滚（不改本地状态）并提示。 */
    setIssueLabels(issueId: string, labelIds: string[]): Promise<boolean>;
    /**
     * 优先级：先 PATCH {version, priority}，成功再更新 UI；
     * 409 冲突时重新 load（回滚到服务端真相）并提示。
     * version 由调用方传入（页面行上有服务端版本，避免依赖 controller 是否已加载）。
     */
    setPriority(issueId: string, version: number, priority: IssuePriority): Promise<boolean>;
    /** 页面自己加载了数据（如 seed 性能模式）时注入 controller，保持单一数据源。 */
    hydrate(patch: Partial<Pick<LabelsPageState, 'issues' | 'labels' | 'offline'>>): void;
}
