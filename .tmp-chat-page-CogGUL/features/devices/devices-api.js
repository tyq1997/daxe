/** 设备管理 API（M8-1）：配对码、配对、列表、吊销。 */
import { createApiClient } from "../../lib/api.js";
export function createDevicesApi(client = createApiClient()) {
    return {
        list: () => client.get('/api/devices'),
        createPairing: () => client.post('/api/devices/pairing', {}),
        pair: (input) => client.post('/api/devices/pair', input),
        revoke: (id) => client.post(`/api/devices/${encodeURIComponent(id)}/revoke`, {}),
    };
}
/** 状态展示（在线/离线/已吊销）与延迟文本。 */
export function deviceStatusLabel(device) {
    if (device.status === 'revoked')
        return '已吊销';
    if (device.status === 'online')
        return '在线';
    return '离线';
}
export function deviceLatencyLabel(device) {
    if (device.status !== 'online' || device.latencyMs === null)
        return '—';
    return `${device.latencyMs}ms`;
}
//# sourceMappingURL=devices-api.js.map