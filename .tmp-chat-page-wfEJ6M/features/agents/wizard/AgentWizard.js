import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useState } from 'react';
import { createApiClient } from "../../../lib/api.js";
import { buildDshInstallPlan } from '@daex/installer';
import { AGENT_TYPES, buildCreatePayload, canGoNext, detectRequest, initialState, nextStep, prevStep, probeBadge, probeSummary, } from "./model.js";
function platform() {
    return /win/i.test(typeof navigator === 'undefined' ? '' : navigator.userAgent) ? 'windows' : 'posix';
}
export function AgentWizard({ api: apiProp, initialOpen = false, onCreated }) {
    const api = useMemo(() => apiProp ?? createApiClient(), [apiProp]);
    const [open, setOpen] = useState(initialOpen);
    const [state, setState] = useState(() => initialState());
    const [devices, setDevices] = useState([]);
    const [busy, setBusy] = useState(false);
    const [created, setCreated] = useState(null);
    useEffect(() => {
        if (!open || state.mode !== 'remote' || devices.length > 0)
            return;
        void api
            .get('/api/devices')
            .then((result) => setDevices(result.items ?? []))
            .catch(() => setDevices([]));
    }, [api, devices.length, open, state.mode]);
    const set = (patch) => setState((previous) => ({ ...previous, ...patch, error: '' }));
    const goNext = () => {
        if (state.step === 'config') {
            void submit();
            return;
        }
        setState((previous) => nextStep(previous));
    };
    const submit = async () => {
        setBusy(true);
        try {
            const payload = buildCreatePayload(state);
            const result = await api.post('/api/agents', payload);
            setCreated(result);
            setState((previous) => ({ ...previous, step: 'done' }));
            onCreated?.(result);
        }
        catch (error) {
            setState((previous) => ({ ...previous, error: error instanceof Error ? error.message : '创建失败' }));
        }
        finally {
            setBusy(false);
        }
    };
    const probe = async () => {
        setBusy(true);
        try {
            if (state.mode === 'local') {
                // 真实执行本机 CLI 的 --version（服务端 detect），区分 missing/logged-out/timeout
                const result = await api.post('/api/agents/detect', detectRequest(state));
                set({
                    probe: [
                        {
                            kind: state.agentType,
                            installed: result.installed,
                            version: result.version,
                            status: result.status,
                            detail: result.detail ?? null,
                        },
                    ],
                });
            }
            else {
                const result = await api.get(`/api/devices/${encodeURIComponent(state.deviceId)}/agents`, { query: { refresh: 1 } });
                set({ probe: result.items ?? [] });
            }
        }
        catch (error) {
            setState((previous) => ({ ...previous, error: error instanceof Error ? error.message : '探测失败' }));
        }
        finally {
            setBusy(false);
        }
    };
    if (!open) {
        return (_jsx("div", { className: "agent-wizard", children: _jsx("button", { type: "button", "data-testid": "agent-wizard-open", onClick: () => setOpen(true), children: "\uFF0B \u65B0\u5EFA Agent\uFF08\u5411\u5BFC\uFF09" }) }));
    }
    const installPlan = state.agentType === 'dsh' && state.existing === false
        ? buildDshInstallPlan({
            platform: platform(),
            serverUrl: state.serverUrl || (typeof location === 'undefined' ? '' : location.origin),
            deviceName: state.name || 'daex-device',
        })
        : null;
    return (_jsxs("section", { className: "agent-wizard", "data-testid": "agent-wizard", "aria-label": "\u65B0\u5EFA Agent \u5411\u5BFC", children: [_jsxs("header", { children: [_jsx("strong", { children: "\u65B0\u5EFA Agent" }), _jsx("button", { type: "button", onClick: () => setOpen(false), "aria-label": "\u5173\u95ED\u5411\u5BFC", children: "\u00D7" })] }), state.step === 'mode' && (_jsxs("fieldset", { children: [_jsx("legend", { children: "\u8FD0\u884C\u4F4D\u7F6E" }), ['local', 'remote'].map((mode) => (_jsxs("label", { title: mode === 'remote' ? '远程探测依赖 R2 隧道，暂未开放' : undefined, children: [_jsx("input", { type: "radio", name: "mode", checked: state.mode === mode, disabled: mode === 'remote', onChange: () => set({ mode, deviceId: '' }), "data-testid": `wizard-mode-${mode}` }), mode === 'local' ? '本机' : '其他设备（依赖 R2 隧道，暂未开放）'] }, mode)))] })), state.step === 'device' && (_jsxs("label", { children: ["\u8BBE\u5907", _jsxs("select", { value: state.deviceId, "data-testid": "wizard-device", onChange: (event) => set({ deviceId: event.target.value, deviceName: event.target.selectedOptions[0]?.text ?? '' }), children: [_jsx("option", { value: "", children: "\u8BF7\u9009\u62E9" }), devices.map((device) => (_jsxs("option", { value: device.id, children: [device.name, device.online === false ? '（离线）' : ''] }, device.id)))] })] })), state.step === 'origin' && (_jsxs("fieldset", { children: [_jsx("legend", { children: "Agent \u6765\u6E90" }), _jsxs("label", { children: [_jsx("input", { type: "radio", name: "origin", checked: state.existing === true, onChange: () => set({ existing: true }), "data-testid": "wizard-existing" }), "\u5DF2\u6709\uFF08\u63A2\u6D4B\u5DF2\u5B89\u88C5\uFF09"] }), _jsxs("label", { children: [_jsx("input", { type: "radio", name: "origin", checked: state.existing === false, onChange: () => set({ existing: false }), "data-testid": "wizard-new" }), "\u65B0\u5EFA\uFF08\u5B89\u88C5\u5E76\u6CE8\u518C\uFF09"] })] })), state.step === 'type' && (_jsxs("label", { children: ["\u7C7B\u578B", _jsx("select", { value: state.agentType, "data-testid": "wizard-type", onChange: (event) => set({ agentType: event.target.value }), children: AGENT_TYPES.map((item) => (_jsx("option", { value: item.key, disabled: item.apiType, children: item.label }, item.key))) })] })), state.step === 'probe' && (_jsxs("div", { "data-testid": "wizard-probe", children: [_jsx("button", { type: "button", onClick: () => void probe(), disabled: busy, children: state.mode === 'remote' ? '探测设备上的 Agent' : '检查本机 Agent' }), _jsx("p", { children: probeSummary(state.probe) }), _jsx("ul", { children: state.probe.map((item) => (_jsxs("li", { children: [_jsx("code", { children: item.kind }), "\uFF1A", probeBadge(item)] }, item.kind))) })] })), state.step === 'config' && (_jsxs("div", { children: [_jsxs("label", { children: ["\u540D\u79F0", _jsx("input", { value: state.name, "data-testid": "wizard-name", onChange: (event) => set({ name: event.target.value }), placeholder: "\u4F8B\u5982\uFF1A\u672C\u673A DSH" })] }), _jsxs("label", { children: ["\u670D\u52A1\u7AEF\u5730\u5740", _jsx("input", { value: state.serverUrl, onChange: (event) => set({ serverUrl: event.target.value }), placeholder: "https://www.daxe.online" })] }), state.agentType === 'coze' && (_jsx("p", { "data-testid": "wizard-coze-note", children: "\u6263\u5B50 Coze \u6682\u672A\u5F00\u653E\uFF1Atoken \u5FC5\u987B\u8D70\u5BC6\u94A5\u4FDD\u9669\u5E93\uFF0C\u8BF7\u540E\u7EED\u901A\u8FC7 API/\u5BC6\u94A5\u5F15\u7528\u63A5\u5165\u3002" })), installPlan && (_jsxs("details", { open: true, children: [_jsx("summary", { children: "DSH \u5B89\u88C5\u52A9\u624B" }), _jsx("p", { children: "\u6309\u987A\u5E8F\u590D\u5236\u6267\u884C\uFF08\u5931\u8D25\u53EF\u56DE\u6EDA\uFF09\uFF1A" }), _jsx("pre", { "data-testid": "wizard-install-commands", children: installPlan.commands.join('\n') }), _jsxs("p", { children: ["\u5065\u5EB7\u68C0\u67E5\uFF1A", installPlan.healthcheck] }), _jsxs("p", { children: ["\u56DE\u6EDA\uFF1A", installPlan.rollback.join('；')] }), _jsx("p", { children: installPlan.retryHint })] }))] })), state.step === 'done' && (_jsxs("p", { "data-testid": "wizard-done", children: ["Agent \u5DF2\u521B\u5EFA\uFF1A", typeof created === 'object' && created && 'id' in created ? String(created.id) : '完成'] })), state.error && (_jsx("p", { role: "alert", "data-testid": "wizard-error", children: state.error })), _jsxs("footer", { children: [state.step !== 'mode' && state.step !== 'done' && (_jsx("button", { type: "button", onClick: () => setState((previous) => prevStep(previous)), children: "\u4E0A\u4E00\u6B65" })), state.step !== 'done' && (_jsx("button", { type: "button", onClick: goNext, disabled: busy || !canGoNext(state), "data-testid": "wizard-next", children: state.step === 'config' ? '创建 Agent' : '下一步' }))] })] }));
}
//# sourceMappingURL=AgentWizard.js.map