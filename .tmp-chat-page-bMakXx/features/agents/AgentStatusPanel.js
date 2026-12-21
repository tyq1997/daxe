import { jsxs as _jsxs, jsx as _jsx } from "react/jsx-runtime";
import { useAgentStatus } from "../../hooks/use-agent-status.js";
const LABEL = {
    offline: '离线',
    idle: '空闲',
    working: '工作中',
    error: '错误',
    paused: '已暂停',
};
const DOT = {
    offline: '#8b8b93',
    idle: '#3fb950',
    working: '#2f81f7',
    error: '#f85149',
    paused: '#d29922',
};
/** 侧栏智能体状态：每 agent 徽标 + 统一 counts，数据来自 useAgentStatus（HTTP+SSE）。 */
export function AgentStatusPanel() {
    const { items, counts, error } = useAgentStatus();
    return (_jsxs("section", { className: "agent-status-panel", "data-testid": "agent-status-panel", "aria-label": "\u667A\u80FD\u4F53\u72B6\u6001", children: [_jsx("div", { className: "agent-status-counts", "data-testid": "agent-status-counts", children: ['working', 'idle', 'offline', 'error', 'paused'].map((status) => (_jsxs("span", { "data-count": status, title: LABEL[status], style: { marginRight: 8 }, children: [LABEL[status], " ", counts[status]] }, status))) }), _jsx("div", { className: "agent-status-badges", children: items.map((item) => (_jsxs("span", { "data-testid": "agent-status-badge", "data-agent-id": item.agentId, "data-status": item.status, title: `${item.name}：${LABEL[item.status]}`, style: { display: 'inline-flex', alignItems: 'center', gap: 4, marginRight: 8 }, children: [_jsx("span", { "aria-hidden": "true", style: { width: 6, height: 6, borderRadius: 999, background: DOT[item.status], display: 'inline-block' } }), item.name] }, item.agentId))) }), error ? _jsx("span", { className: "agent-status-error", children: error }) : null] }));
}
//# sourceMappingURL=AgentStatusPanel.js.map