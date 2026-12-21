/** `/api/providers` 的响应类型（服务端视图，密钥只有掩码）。 */
export type KeyStatus = 'untested' | 'ok' | 'error';
export interface ProviderKeyView {
    id: string;
    label: string;
    masked: string;
    last4: string;
    updatedAt: string;
}
export interface ProviderSettingsView {
    provider: string;
    baseUrl: string;
    model: string;
    note: string;
    isDefault: boolean;
    status: KeyStatus;
    latencyMs: number | null;
    testedModel: string | null;
    errorMessage: string | null;
    updatedAt: string;
}
export interface ProviderView {
    id: string;
    name: string;
    group: string;
    baseUrl: string;
    authStyle: string;
    authHeader?: string;
    docsUrl: string;
    defaultModel: string;
    models: Array<{
        id: string;
        name: string;
    }>;
    key: ProviderKeyView | null;
    settings: ProviderSettingsView;
}
export interface ProviderListResponse {
    items: ProviderView[];
}
export type ProbeErrorCode = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'server_error' | 'timeout' | 'network' | 'bad_request' | 'unknown';
export interface ProbeError {
    code: ProbeErrorCode;
    message: string;
    hint: string;
    status?: number;
}
export type ProbeResult = {
    ok: true;
    latencyMs: number;
    model?: string;
} | {
    ok: false;
    latencyMs: number;
    error: ProbeError;
};
export interface KeyDraft {
    providerId: string;
    key: string;
    label: string;
    baseUrl: string;
    model: string;
    note: string;
}
