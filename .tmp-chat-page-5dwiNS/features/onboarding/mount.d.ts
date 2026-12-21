import { createApiClient } from '../../lib/api.ts';
import { type OnboardingStorage } from './steps.ts';
/**
 * TAN-10083：引导完成时若 token 尚未落到页面 origin（preload 在 about:blank 写入），
 * 主动向桌面桥要一次会话并写回 localStorage，再重试请求。
 */
export declare function ensureDesktopToken(storage: {
    setItem(key: string, value: string): void;
} | null): Promise<boolean>;
type ApiClient = ReturnType<typeof createApiClient>;
export interface MountOnboardingOptions {
    /** 强制打开（路由 /#/onboarding）。 */
    force?: boolean;
    storage?: OnboardingStorage;
    /** 认证 API client（缺省 createApiClient：读取 localStorage daex.token 注入）。 */
    client?: ApiClient;
    /** 项目数量探测（缺省请求 /api/projects）。 */
    fetchProjectCount?: () => Promise<number>;
    /** 关闭向导（默认仅隐藏）。 */
    onClose?: () => void;
}
export interface MountedOnboarding {
    unmount(): void;
    /** 打开向导（含示例数据按钮逻辑）。 */
    open(): void;
}
/**
 * 挂载首次启动引导：全新数据目录（没有项目且没完成/跳过）时自动打开。
 * 所有请求走认证 client（x-daex-token），reset 失败有可读提示。
 */
export declare function mountOnboarding(host: HTMLElement, options?: MountOnboardingOptions): MountedOnboarding;
export {};
