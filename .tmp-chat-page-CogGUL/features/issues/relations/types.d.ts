/** Issue 关系（M1-4）：类型、视图模型与四类关系的中文标签。 */
export declare const RELATION_TYPES: readonly ["blocks", "blocked_by", "related", "duplicate"];
export type RelationType = (typeof RELATION_TYPES)[number];
export declare const RELATION_LABEL: Record<RelationType, string>;
export interface RelationView {
    id: string;
    type: RelationType;
    issueId: string;
    relatedIssueId: string;
    relatedIdentifier: string;
    relatedTitle: string;
    /** outgoing=本事项发出；incoming=对方发出（类型已按当前视角取反）。 */
    direction: 'outgoing' | 'incoming';
    createdAt: string;
}
/** 从当前事项视角取反关系类型；related/duplicate 自身对称。 */
export declare function inverseRelationType(type: RelationType): RelationType;
/** 关系去重键：blocking 按有向边，related/duplicate 按无向对。 */
export declare function relationCanonicalKey(type: RelationType, issueId: string, relatedIssueId: string): string;
export interface CommentView {
    id: string;
    issueId: string;
    authorType: string;
    authorId: string;
    body: string;
    createdAt: string;
}
/**
 * 子 issue 完成进度。
 *
 * 口径按验收「done / total」：
 * - 只有 `state === 'done'` 计入完成；
 * - `canceled` 不计完成，也从 total 中排除（不拿取消项抬高或拉低进度）；
 * - 空集合返回 0/0/0。
 */
export declare function subtaskProgress(subtasks: Array<{
    state: string;
}>): {
    done: number;
    total: number;
    percent: number;
};
/**
 * TAN-11008：按团队状态类别统计子事项进度。
 * 归档项不计入 total；completed 计入完成，canceled 从 total 排除。
 */
export declare function subtaskProgressByState(subtasks: ReadonlyArray<{
    state: string;
    archivedAt?: string | null;
}>, isCompleted: (state: string) => boolean, isCanceled: (state: string) => boolean): {
    done: number;
    total: number;
    percent: number;
};
/** 关系去重键：同一对 issue 的同一类型只允许一条。 */
export declare function relationKey(type: RelationType, relatedIssueId: string): string;
