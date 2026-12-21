import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { canUndo, diffRows, resultLinks, resultSummary } from "./result-card-model.js";
export function ResultCard({ result, onUndo, onNavigate }) {
    const links = resultLinks(result);
    const undoable = result.ok && canUndo(result) && onUndo !== undefined;
    return (_jsxs("section", { className: `chat-result ${result.ok ? 'chat-result--ok' : 'chat-result--failed'}`, "data-testid": "chat-result-card", "data-intent": result.intent, children: [_jsxs("header", { className: "chat-result__head", children: [_jsx("strong", { children: resultSummary(result) }), _jsx("span", { className: "chat-result__message", children: result.message })] }), _jsx("ol", { className: "chat-result__steps", children: result.steps.map((step, index) => {
                    const rows = diffRows(step);
                    return (_jsxs("li", { "data-ok": step.ok, className: "chat-result__step", children: [_jsx("span", { className: "chat-result__tool", children: step.tool }), step.ok ? (rows.length > 0 ? (_jsx("dl", { className: "chat-result__diff", children: rows.map((row) => (_jsxs("div", { className: "chat-result__diff-row", children: [_jsx("dt", { children: row.field }), _jsxs("dd", { children: [_jsx("del", { children: row.before }), _jsx("span", { "aria-hidden": "true", children: " \u2192 " }), _jsx("ins", { children: row.after })] })] }, row.field))) })) : (_jsx("span", { className: "chat-result__noop", children: "\u65E0\u5B57\u6BB5\u53D8\u5316" }))) : (_jsxs("p", { className: "chat-result__error", role: "alert", children: ["\u5931\u8D25\uFF1A", step.error ?? '未知错误'] })), step.link && (_jsx("a", { className: "chat-result__link", href: step.link, onClick: (event) => {
                                    if (!onNavigate)
                                        return;
                                    event.preventDefault();
                                    onNavigate(step.link);
                                }, children: "\u67E5\u770B" }))] }, `${step.tool}-${index}`));
                }) }), !result.ok && result.alternatives.length > 0 && (_jsxs("div", { className: "chat-result__alternatives", children: [_jsx("strong", { children: "\u53EF\u4EE5\u8BD5\u8BD5\uFF1A" }), _jsx("ul", { children: result.alternatives.map((item) => (_jsx("li", { children: item }, item))) })] })), links.length > 0 && (_jsx("footer", { className: "chat-result__links", children: links.map((link) => (_jsx("a", { href: link, onClick: () => onNavigate?.(link), children: link }, link))) })), undoable && (_jsx("button", { type: "button", className: "chat-result__undo", onClick: () => onUndo?.(), children: "\u64A4\u9500" }))] }));
}
//# sourceMappingURL=ResultCard.js.map