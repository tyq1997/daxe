import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { MessageList } from "./MessageList.js";
import { PendingApprovals } from "./PendingApprovals.js";
import { activeSession, searchSessions } from "./chatStore.js";
import { useChatDock } from "./useChatDock.js";
import { chatContextFromLocation, createChatControlApi, shouldOrchestrate } from "./chat-control-api.js";
import { completeCommands, formatCommandResult, parseCommand } from "./commands.js";
import { SessionList } from "./SessionList.js";
import { collectChatContext, hydrateRouteContext, contextChips, contextToPromptText, loadPrivacy, removeContextItem, savePrivacy, trimContext, } from "./context.js";
import { ResultCard } from "./ResultCard.js";
const MIN_WIDTH = 320;
const MAX_WIDTH = 720;
const WIDTH_KEY = 'daex.chat.dock.width';
function resolveStorage(storage) {
    if (storage)
        return storage;
    try {
        return globalThis.localStorage;
    }
    catch {
        const memory = new Map();
        return {
            getItem: (key) => memory.get(key) ?? null,
            setItem: (key, value) => void memory.set(key, value),
        };
    }
}
/** 右侧常驻对话坞：拖拽宽度、折叠、Cmd/Ctrl+J、历史会话 CRUD。 */
export function ChatDock({ transport, storage: storageProp, initialOpen = true, title, shortcutTarget, api: apiProp, }) {
    const storage = useMemo(() => resolveStorage(storageProp), [storageProp]);
    const api = useMemo(() => apiProp ?? createApiClient(), [apiProp]);
    const { state, busy, send, stop, retry, createSession, selectSession, renameSession, deleteSession, } = useChatDock({ transport, storage });
    const [open, setOpen] = useState(initialOpen);
    const [width, setWidth] = useState(() => {
        const raw = Number(storage.getItem(WIDTH_KEY));
        return Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= MAX_WIDTH ? raw : 380;
    });
    const [draft, setDraft] = useState('');
    // TAN-9899：知识库引用（输入框上方展示，点击可回到来源）
    const [ragReferences, setRagReferences] = useState([]);
    const [controlResult, setControlResult] = useState(null);
    const controlApi = useMemo(() => createChatControlApi(), []);
    const [search, setSearch] = useState('');
    const [includeBodies, setIncludeBodies] = useState(() => loadPrivacy(storage).includeBodies);
    const [removedChips, setRemovedChips] = useState([]);
    const draggingRef = useRef(false);
    // 当前页面上下文（issue/项目/视图/筛选），用于 chips 与随消息发送。
    // 订阅 hashchange/popstate，导航后立即刷新；selection 由真实 API 补全标题/正文。
    const [routeKey, setRouteKey] = useState(() => (typeof location === 'undefined' ? '' : `${location.hash}${location.search}`));
    const [selection, setSelection] = useState();
    const [recent, setRecent] = useState([]);
    useEffect(() => {
        const sync = () => setRouteKey(`${location.hash}${location.search}`);
        window.addEventListener('hashchange', sync);
        window.addEventListener('popstate', sync);
        return () => {
            window.removeEventListener('hashchange', sync);
            window.removeEventListener('popstate', sync);
        };
    }, []);
    useEffect(() => {
        let cancelled = false;
        setSelection(undefined);
        void hydrateRouteContext(api, routeKey, { includeBodies }).then((hydrated) => {
            if (cancelled)
                return;
            if (hydrated.selection) {
                setSelection(hydrated.selection);
                setRecent((previous) => {
                    const next = [
                        {
                            kind: hydrated.selection.type,
                            id: hydrated.selection.id,
                            title: hydrated.selection.title ?? hydrated.selection.identifier ?? hydrated.selection.id,
                        },
                        ...previous.filter((item) => !(item.kind === hydrated.selection.type && item.id === hydrated.selection.id)),
                    ];
                    return next.slice(0, 8);
                });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [api, routeKey, includeBodies]);
    const context = useMemo(() => {
        const hash = typeof location === 'undefined' ? '' : location.hash;
        const searchQuery = typeof location === 'undefined' ? '' : location.search;
        let ctx = collectChatContext({
            hash,
            search: searchQuery,
            ...(selection ? { selection } : {}),
            recent: recent.filter((item) => !(selection && item.kind === selection.type && item.id === selection.id)),
            privacy: { includeBodies },
        });
        for (const chipId of removedChips)
            ctx = removeContextItem(ctx, chipId);
        return trimContext(ctx, 600);
    }, [includeBodies, removedChips, routeKey, selection, recent]);
    const session = activeSession(state);
    const sessions = useMemo(() => searchSessions(state, search), [state, search]);
    useEffect(() => {
        storage.setItem(WIDTH_KEY, String(width));
    }, [storage, width]);
    // Cmd/Ctrl+J 折叠切换。
    useEffect(() => {
        const target = shortcutTarget ?? (typeof window !== 'undefined' ? window : null);
        if (!target)
            return;
        const handler = (event) => {
            const keyboard = event;
            if ((keyboard.metaKey || keyboard.ctrlKey) && keyboard.key.toLowerCase() === 'j') {
                keyboard.preventDefault();
                setOpen((current) => !current);
            }
        };
        target.addEventListener('keydown', handler);
        return () => target.removeEventListener('keydown', handler);
    }, [shortcutTarget]);
    const submit = async () => {
        if (!draft.trim() || busy)
            return;
        const text = draft;
        setDraft('');
        // M3-8：快捷指令（/new /plan /run /summarize /split /standup）走服务端执行，结果用 ResultCard 展示。
        if (parseCommand(text)) {
            try {
                const confirm = () => typeof globalThis.confirm === 'function'
                    ? globalThis.confirm('该指令会写数据，确认执行？')
                    : true;
                let command = await api.post('/api/chat/command', { text });
                if (command.needsConfirm && confirm()) {
                    command = await api.post('/api/chat/command', { text, confirm: true });
                }
                const links = (command.card?.links ?? []).map((link) => ({
                    tool: `/${command.command}`,
                    ok: command.ok,
                    summary: command.card?.summary ?? command.message,
                    link: link.href,
                }));
                setControlResult({
                    intent: 'unknown',
                    ok: command.ok,
                    steps: links,
                    message: formatCommandResult(command),
                    alternatives: [],
                    undo: () => false,
                });
            }
            catch (error) {
                setControlResult({
                    intent: 'unknown',
                    ok: false,
                    steps: [],
                    message: error instanceof Error ? error.message : '指令执行失败',
                    alternatives: ['输入 / 查看可用指令'],
                    undo: () => false,
                });
            }
            return;
        }
        // 操作指令（高优/派给/建项目/自动处理…）走自然语言编排，结果用 ResultCard 展示；
        // 其余文本仍作为普通对话发给模型。
        if (shouldOrchestrate(text)) {
            try {
                // 带上当前 issue/项目上下文（来自 URL），否则「当前 issue」类指令拿不到目标。
                setControlResult(await controlApi.orchestrate(text, chatContextFromLocation()));
            }
            catch (error) {
                setControlResult({
                    intent: 'unknown',
                    ok: false,
                    steps: [],
                    message: error instanceof Error ? error.message : '操作失败',
                    alternatives: ['稍后重试，或直接在事项页手动操作'],
                    undo: () => false,
                });
            }
            return;
        }
        // 自由对话：优先用服务端 prompt 模板（同一份上下文/预算/隐私规则），失败回退本地文本。
        let systemText = contextToPromptText(context);
        let references = [];
        try {
            const built = await api.post('/api/chat/prompt', { context, query: text });
            systemText = built.system;
            references = (built.references ?? []).map((item) => ({
                title: item.title ?? item.citation ?? '知识库片段',
                citation: item.citation ?? '',
            }));
        }
        catch {
            /* 离线/旧服务端：用本地上下文文本 */
        }
        setRagReferences(references);
        send(text, { system: systemText });
    };
    useEffect(() => {
        const handler = (event) => {
            const usage = event.detail;
            if (usage) {
                setOpen(true);
                setDraft(usage);
            }
        };
        document.addEventListener('daex:chat-command', handler);
        return () => document.removeEventListener('daex:chat-command', handler);
    }, []);
    const startResize = (event) => {
        draggingRef.current = true;
        const startX = event.clientX;
        const startWidth = width;
        const move = (moveEvent) => {
            if (!draggingRef.current)
                return;
            const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + (startX - moveEvent.clientX)));
            setWidth(next);
        };
        const up = () => {
            draggingRef.current = false;
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };
    if (!open) {
        return (_jsx("button", { type: "button", className: "chat-dock-toggle", onClick: () => setOpen(true), title: "\u6253\u5F00\u5BF9\u8BDD\u575E (Ctrl/Cmd+J)", children: "AI" }));
    }
    return (_jsxs("aside", { className: "chat-dock", style: { width }, "data-testid": "chat-dock", children: [_jsx(SessionList, {}), _jsx("div", { className: "chat-dock__resizer", role: "separator", "aria-orientation": "vertical", "aria-label": "\u8C03\u6574\u5BF9\u8BDD\u575E\u5BBD\u5EA6", onPointerDown: startResize }), _jsxs("header", { className: "chat-dock__head", children: [_jsx("strong", { children: title ?? '对话' }), _jsx("div", { className: "chat-dock__head-actions", children: _jsx("button", { type: "button", onClick: () => setOpen(false), title: "\u6298\u53E0 (Ctrl/Cmd+J)", children: "\u6298\u53E0" }) })] }), _jsxs("div", { className: "chat-dock__sessions", children: [_jsxs("div", { className: "chat-dock__sessions-bar", children: [_jsx("input", { className: "chat-dock__search", placeholder: "\u641C\u7D22\u4F1A\u8BDD", value: search, onChange: (event) => setSearch(event.target.value), "aria-label": "\u641C\u7D22\u4F1A\u8BDD" }), _jsx("button", { type: "button", onClick: createSession, children: "\u65B0\u5EFA" })] }), _jsx("ul", { className: "chat-dock__session-list", children: sessions.map((item) => (_jsxs("li", { className: item.id === state.activeId ? 'is-active' : '', "data-session-id": item.id, children: [_jsx("button", { type: "button", className: "session-select", onClick: () => selectSession(item.id), children: item.title }), _jsx("button", { type: "button", "aria-label": "\u91CD\u547D\u540D", onClick: () => {
                                        const title = globalThis.prompt?.('会话名称', item.title);
                                        if (title)
                                            renameSession(item.id, title);
                                    }, children: "\u270E" }), _jsx("button", { type: "button", "aria-label": "\u5220\u9664", onClick: () => deleteSession(item.id), children: "\u00D7" })] }, item.id))) })] }), ragReferences.length > 0 && (_jsxs("section", { className: "rag-references", "data-testid": "rag-references", children: [_jsx("h3", { children: "\u77E5\u8BC6\u5E93\u5F15\u7528" }), _jsx("ul", { children: ragReferences.map((item) => (_jsxs("li", { children: [_jsx("span", { children: item.title }), item.citation ? _jsx("code", { children: item.citation }) : null] }, `${item.title}-${item.citation}`))) })] })), _jsx(PendingApprovals, {}), controlResult && (_jsx(ResultCard, { result: controlResult, onUndo: () => {
                    // undo 是可序列化令牌，HTTP 回来不带函数；走后端撤销端点。
                    const token = controlResult.undoToken;
                    if (!token)
                        return;
                    void controlApi.undo(token).then((ok) => {
                        if (ok)
                            setControlResult(null);
                    });
                }, onNavigate: (url) => {
                    location.hash = url;
                } })), _jsx(MessageList, { messages: session?.messages ?? [], onRetry: retry }), _jsxs("footer", { className: "chat-dock__composer", children: [_jsxs("div", { className: "chat-context", "data-testid": "chat-context", children: [_jsx("span", { className: "chat-context__label", children: "\u5DF2\u9644\u5E26\u4E0A\u4E0B\u6587" }), contextChips(context).map((chip) => (_jsxs("button", { type: "button", className: "chat-context__chip", "data-testid": `chat-context-chip-${chip.id}`, title: "\u79FB\u9664\u8BE5\u4E0A\u4E0B\u6587", onClick: () => setRemovedChips((previous) => [...previous, chip.id]), children: [chip.label, " \u00D7"] }, chip.id))), _jsxs("label", { className: "chat-context__privacy", title: "\u5173\u95ED\u540E\u53EA\u53D1\u6807\u9898/\u6807\u8BC6\uFF0C\u4E0D\u53D1\u9001\u63CF\u8FF0\u6216\u8BC4\u8BBA\u6B63\u6587", children: [_jsx("input", { type: "checkbox", "data-testid": "chat-context-bodies", checked: includeBodies, onChange: (event) => {
                                            const next = event.target.checked;
                                            setIncludeBodies(next);
                                            savePrivacy(storage, next);
                                        } }), "\u53D1\u9001\u63CF\u8FF0/\u8BC4\u8BBA\u6B63\u6587"] })] }), draft.trim().startsWith('/') && (_jsx("ul", { className: "chat-dock__commands", role: "listbox", "aria-label": "\u5FEB\u6377\u6307\u4EE4", children: completeCommands(draft).map((command) => (_jsx("li", { role: "option", "aria-selected": false, children: _jsxs("button", { type: "button", onClick: () => setDraft(command.usage), title: command.description, children: [_jsx("code", { children: command.usage }), _jsx("span", { children: command.description })] }) }, command.name))) })), _jsx("textarea", { className: "chat-composer", value: draft, onChange: (event) => setDraft(event.target.value), onKeyDown: (event) => {
                            if (event.key === 'Enter' && !event.shiftKey) {
                                event.preventDefault();
                                void submit();
                            }
                        }, placeholder: "\u95EE\u70B9\u4EC0\u4E48\u2026\uFF08Enter \u53D1\u9001\uFF0CShift+Enter \u6362\u884C\uFF09", rows: 2, "aria-label": "\u8F93\u5165\u6D88\u606F" }), busy ? (_jsx("button", { type: "button", onClick: stop, children: "\u505C\u6B62" })) : (_jsx("button", { type: "button", onClick: submit, disabled: !draft.trim() || !transport, children: "\u53D1\u9001" }))] }), !transport && _jsx("p", { className: "chat-dock__hint", children: "\u672A\u63A5\u5165\u6A21\u578B\u4F20\u8F93\u5C42\uFF08transport\uFF09" })] }));
}
//# sourceMappingURL=ChatDock.js.map