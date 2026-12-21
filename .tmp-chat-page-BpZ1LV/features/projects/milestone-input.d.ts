/**
 * TAN-11019：项目创建弹窗与项目详情共用同一套里程碑输入校验/序列化。
 * 只处理表单层语义；业务校验（归属、版本、跨项目引用）仍在服务端收口。
 */
export interface MilestoneDraftRow {
    name: string;
    targetAt: string;
    state?: string;
}
export interface MilestoneDraft {
    name: string;
    targetAt?: string;
    state?: 'open' | 'done' | 'canceled';
}
export declare function normalizeMilestoneDrafts(rows: readonly MilestoneDraftRow[]): {
    milestones: MilestoneDraft[];
    error?: string;
};
/** 将服务端错误统一成一行可展示文案，两个入口保持一致。 */
export declare function milestoneErrorText(error: unknown, fallback?: string): string;
