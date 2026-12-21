import type { KeyStatus, ProbeResult, ProviderView } from './types.ts';
/**
 * 设置页唯一的网络出口：全部走**同源** `/api/*`。
 *
 * 不在浏览器直连厂商（会 CORS 失败，也会把 Key 暴露给页面上下文）；
 * 测试连接由服务端 `/api/providers/:id/test` 代理。
 * 不依赖 `lib/api.ts`（TAN-9825 正在改），避免冲突。
 */
export interface ApiDeps {
    fetchImpl?: typeof fetch;
    /** 服务端基础地址；默认同源（空串）。 */
    baseUrl?: string;
    /**
     * 本地访问令牌（`x-daex-token`）。
     * 默认从 localStorage `daex.token` 读；与 TAN-9825 的 api client 使用同一个 key，
     * 待其合入后可直接换成 `defaultToken`。生产 AUTH_TOKEN 非空时，所有写请求都必须带它。
     */
    token?: string | (() => string | null);
}
/** 与 TAN-9825 约定的 token 存储键。 */
export declare const TOKEN_STORAGE_KEY = "daex.token";
export declare function readStoredToken(storage?: Pick<Storage, 'getItem'>): string | null;
export declare function saveStoredToken(token: string, storage?: Pick<Storage, 'setItem'>): void;
export declare function createProvidersApi(deps?: ApiDeps): {
    list(): Promise<ProviderView[]>;
    /** 新建或轮换：同一个 provider 用固定 label，服务端以 (provider,label) 去重后 rotate。 */
    saveKey(input: {
        provider: string;
        key: string;
        label: string;
        existingKeyId?: string;
    }): Promise<void>;
    updateSettings(provider: string, patch: {
        model?: string;
        baseUrl?: string;
        note?: string;
        isDefault?: boolean;
    }): Promise<void>;
    test(provider: string, options?: {
        key?: string;
        keyId?: string;
        baseUrl?: string;
        model?: string;
    }): Promise<ProbeResult>;
    remove(provider: string): Promise<void>;
};
export type ProvidersApi = ReturnType<typeof createProvidersApi>;
/** 前端只做轻校验，最终以服务端与厂商返回为准。 */
export declare function validateKey(key: string): {
    ok: boolean;
    message?: string;
};
export declare function statusLabel(status: KeyStatus): string;
/** 只在拿到服务端掩码时展示；服务端未配置则显示「未配置」。 */
export declare function displayMask(provider: ProviderView): string;
