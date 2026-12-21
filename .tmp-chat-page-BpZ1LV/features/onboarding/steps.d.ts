/** 首次启动引导的纯逻辑（TAN-9868）：3 步、可跳过、可回退、状态持久化。 */
export type OnboardingStepId = 'workspace' | 'agent' | 'copilot';
export interface OnboardingStep {
    id: OnboardingStepId;
    title: string;
    description: string;
    /** 主按钮文案。 */
    cta: string;
}
export declare const ONBOARDING_STEPS: OnboardingStep[];
export declare const ONBOARDING_STORAGE_KEY = "daex.onboarding.v1";
export interface OnboardingState {
    completed: boolean;
    skipped: boolean;
    /** 已完成到第几步（0 基）。 */
    step: number;
    updatedAt: string;
}
export interface OnboardingStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export declare const DEFAULT_STATE: OnboardingState;
export declare function loadOnboardingState(storage: OnboardingStorage | null, now?: () => Date): OnboardingState;
export declare function saveOnboardingState(storage: OnboardingStorage | null, state: OnboardingState): void;
/** 是否应该自动弹引导：没有项目且没完成/没跳过。 */
export declare function shouldAutoOpen(state: OnboardingState, projectCount: number): boolean;
export declare function canAdvance(state: OnboardingState): boolean;
export declare function nextState(state: OnboardingState, now?: () => Date): OnboardingState;
export declare function prevState(state: OnboardingState, now?: () => Date): OnboardingState;
/** 跳过：标记 skipped，不影响正常使用（验收 3）。 */
export declare function skipState(state: OnboardingState, now?: () => Date): OnboardingState;
/** 完成：标记 completed（示例数据是否写入由调用方决定）。 */
export declare function completeState(state: OnboardingState, now?: () => Date): OnboardingState;
