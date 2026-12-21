import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { summarizeRun } from "./runsModel.js";
const STATE_LABEL = {
    queued: '排队中',
    running: '运行中',
    succeeded: '成功',
    failed: '失败',
    canceled: '已取消',
};
/** 运行列表：状态、耗时、token、issue 关联。 */
export function RunList({ runs, selectedId, onSelect }) {
    if (runs.length === 0) {
        return _jsx("p", { className: "runs-empty", children: "\u8FD8\u6CA1\u6709\u8FD0\u884C\u8BB0\u5F55" });
    }
    return (_jsxs("table", { className: "runs-table", children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: "\u72B6\u6001" }), _jsx("th", { children: "\u8FD0\u884C" }), _jsx("th", { children: "\u4E8B\u9879" }), _jsx("th", { children: "\u667A\u80FD\u4F53" }), _jsx("th", { children: "\u8017\u65F6" }), _jsx("th", { children: "Token" }), _jsx("th", { children: "\u5F00\u59CB\u4E8E" })] }) }), _jsx("tbody", { children: runs.map((run) => {
                    const summary = summarizeRun(run);
                    return (_jsxs("tr", { className: run.id === selectedId ? 'is-selected' : '', "data-run-id": run.id, "data-state": run.state, onClick: () => onSelect?.(run.id), children: [_jsx("td", { children: _jsx("span", { className: `run-state run-state--${run.state}`, children: STATE_LABEL[run.state] ?? run.state }) }), _jsx("td", { className: "mono", children: run.id.slice(0, 8) }), _jsx("td", { children: run.issueId ?? '—' }), _jsx("td", { children: run.agentId }), _jsx("td", { children: summary.durationText }), _jsx("td", { children: summary.tokens }), _jsx("td", { children: run.startedAt?.slice(11, 19) ?? '—' })] }, run.id));
                }) })] }));
}
//# sourceMappingURL=RunList.js.map