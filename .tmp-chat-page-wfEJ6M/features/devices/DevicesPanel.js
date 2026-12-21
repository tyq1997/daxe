import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** 设备管理面板（M8-1）：配对码、设备列表（在线/延迟/版本）、吊销。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createDevicesApi, deviceLatencyLabel, deviceStatusLabel, } from "./devices-api.js";
export function DevicesPanel({ api, pollMs = 5_000 }) {
    const client = useMemo(() => api ?? createDevicesApi(), [api]);
    const [items, setItems] = useState([]);
    const [tunnels, setTunnels] = useState(0);
    const [pairing, setPairing] = useState(null);
    const [deviceName, setDeviceName] = useState('我的设备');
    const [publicKey, setPublicKey] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [paired, setPaired] = useState(null);
    const refresh = useCallback(async () => {
        try {
            const body = await client.list();
            setItems(body.items);
            setTunnels(body.tunnels);
            setError('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '加载设备失败');
        }
    }, [client]);
    useEffect(() => {
        void refresh();
        if (!pollMs || pollMs <= 0)
            return;
        const timer = setInterval(() => void refresh(), pollMs);
        return () => clearInterval(timer);
    }, [refresh, pollMs]);
    const createPairing = async () => {
        setBusy(true);
        try {
            setPairing(await client.createPairing());
            setError('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '生成配对码失败');
        }
        finally {
            setBusy(false);
        }
    };
    const pair = async () => {
        if (!pairing)
            return;
        setBusy(true);
        try {
            const result = await client.pair({ code: pairing.code, name: deviceName, publicKey });
            setPaired({ token: result.token, name: result.device.name });
            setPairing(null);
            await refresh();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '配对失败');
        }
        finally {
            setBusy(false);
        }
    };
    const revoke = async (id) => {
        setBusy(true);
        try {
            await client.revoke(id);
            await refresh();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '吊销失败');
        }
        finally {
            setBusy(false);
        }
    };
    return (_jsxs("section", { className: "devices-panel", "data-testid": "devices-panel", children: [_jsxs("header", { className: "devices-panel__head", children: [_jsx("h1", { children: "\u8BBE\u5907" }), _jsxs("span", { className: "devices-panel__tunnels", children: ["\u96A7\u9053\u8FDE\u63A5 ", tunnels] }), _jsx("button", { type: "button", onClick: () => void refresh(), disabled: busy, children: "\u5237\u65B0" })] }), error && (_jsx("p", { className: "devices-panel__error", role: "alert", children: error })), _jsxs("div", { className: "devices-panel__pairing", children: [_jsx("button", { type: "button", "data-testid": "create-pairing", onClick: () => void createPairing(), disabled: busy, children: "\u751F\u6210\u914D\u5BF9\u7801" }), pairing && (_jsxs("div", { className: "devices-panel__code", "data-testid": "pairing-code", children: [_jsx("code", { children: pairing.code }), _jsxs("small", { children: ["5 \u5206\u949F\u5185\u6709\u6548\uFF0C\u8FC7\u671F\u65F6\u95F4 ", pairing.expiresAt] }), _jsxs("label", { children: ["\u8BBE\u5907\u540D\u79F0", _jsx("input", { value: deviceName, onChange: (event) => setDeviceName(event.target.value) })] }), _jsxs("label", { children: ["\u8BBE\u5907\u516C\u94A5", _jsx("textarea", { value: publicKey, onChange: (event) => setPublicKey(event.target.value), placeholder: "\u7C98\u8D34\u8BBE\u5907\u751F\u6210\u7684\u516C\u94A5" })] }), _jsx("button", { type: "button", onClick: () => void pair(), disabled: busy || publicKey.trim().length < 32, children: "\u5B8C\u6210\u914D\u5BF9" })] })), paired && (_jsxs("p", { className: "devices-panel__token", "data-testid": "device-token", children: [paired.name, " \u5DF2\u914D\u5BF9\u3002\u8BBE\u5907 token\uFF08\u53EA\u663E\u793A\u4E00\u6B21\uFF09\uFF1A", _jsx("code", { children: paired.token })] }))] }), items.length === 0 ? (_jsx("p", { className: "devices-panel__empty", children: "\u8FD8\u6CA1\u6709\u8BBE\u5907\u3002\u751F\u6210\u914D\u5BF9\u7801\uFF0C\u5728\u53E6\u4E00\u53F0\u8BBE\u5907\u4E0A\u5B8C\u6210\u914D\u5BF9\u3002" })) : (_jsxs("table", { className: "devices-table", children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: "\u540D\u79F0" }), _jsx("th", { children: "\u72B6\u6001" }), _jsx("th", { children: "\u5EF6\u8FDF" }), _jsx("th", { children: "\u7248\u672C" }), _jsx("th", { children: "\u6700\u540E\u5728\u7EBF" }), _jsx("th", {})] }) }), _jsx("tbody", { children: items.map((device) => (_jsxs("tr", { "data-device-id": device.id, "data-status": device.status, children: [_jsx("td", { children: device.name }), _jsx("td", { children: _jsx("span", { className: `device-status is-${device.status}`, children: deviceStatusLabel(device) }) }), _jsx("td", { children: deviceLatencyLabel(device) }), _jsx("td", { children: device.version ?? '—' }), _jsx("td", { children: device.lastSeenAt?.replace('T', ' ').slice(0, 19) ?? '—' }), _jsx("td", { children: device.status !== 'revoked' && (_jsx("button", { type: "button", disabled: busy, onClick: () => void revoke(device.id), children: "\u540A\u9500" })) })] }, device.id))) })] }))] }));
}
//# sourceMappingURL=DevicesPanel.js.map