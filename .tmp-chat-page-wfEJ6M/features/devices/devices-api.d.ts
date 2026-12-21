/** 设备管理 API（M8-1）：配对码、配对、列表、吊销。 */
import { type ApiClient } from '../../lib/api.ts';
export type DeviceStatus = 'offline' | 'online' | 'revoked';
export interface DeviceView {
    id: string;
    name: string;
    fingerprint: string;
    status: DeviceStatus;
    latencyMs: number | null;
    version: string | null;
    pairedAt: string;
    lastSeenAt: string | null;
    revokedAt: string | null;
}
export interface DevicesApi {
    list(): Promise<{
        items: DeviceView[];
        tunnels: number;
    }>;
    createPairing(): Promise<{
        code: string;
        expiresAt: string;
    }>;
    pair(input: {
        code: string;
        name: string;
        publicKey: string;
    }): Promise<{
        device: DeviceView;
        token: string;
    }>;
    revoke(id: string): Promise<{
        device: DeviceView;
        disconnected: boolean;
    }>;
}
export declare function createDevicesApi(client?: ApiClient): DevicesApi;
/** 状态展示（在线/离线/已吊销）与延迟文本。 */
export declare function deviceStatusLabel(device: DeviceView): string;
export declare function deviceLatencyLabel(device: DeviceView): string;
