/** 设备管理 API（M8-1）：配对码、配对、列表、吊销。 */

import { createApiClient, type ApiClient } from '../../lib/api.ts';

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
  list(): Promise<{ items: DeviceView[]; tunnels: number }>;
  createPairing(): Promise<{ code: string; expiresAt: string }>;
  pair(input: { code: string; name: string; publicKey: string }): Promise<{ device: DeviceView; token: string }>;
  revoke(id: string): Promise<{ device: DeviceView; disconnected: boolean }>;
}

export function createDevicesApi(client: ApiClient = createApiClient()): DevicesApi {
  return {
    list: () => client.get('/api/devices'),
    createPairing: () => client.post('/api/devices/pairing', {}),
    pair: (input) => client.post('/api/devices/pair', input),
    revoke: (id) => client.post(`/api/devices/${encodeURIComponent(id)}/revoke`, {}),
  };
}

/** 状态展示（在线/离线/已吊销）与延迟文本。 */
export function deviceStatusLabel(device: DeviceView): string {
  if (device.status === 'revoked') return '已吊销';
  if (device.status === 'online') return '在线';
  return '离线';
}

export function deviceLatencyLabel(device: DeviceView): string {
  if (device.status !== 'online' || device.latencyMs === null) return '—';
  return `${device.latencyMs}ms`;
}