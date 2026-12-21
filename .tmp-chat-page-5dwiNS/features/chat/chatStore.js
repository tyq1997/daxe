/**
 * 对话坞状态：会话/消息 + 流式生命周期，纯函数便于单测与持久化恢复。
 *
 * 消息状态：`streaming`（生成中）→ `done` / `canceled` / `error`。
 * 刷新恢复依赖 [ChatStorage]（localStorage 实现即可）。
 */
export const CHAT_STORAGE_KEY = 'daex.chat.dock.v1';
let seq = 0;
function nextId(prefix) {
    seq += 1;
    return `${prefix}-${Date.now().toString(36)}-${seq}`;
}
export function emptyChatState() {
    return { sessions: [], activeId: null };
}
export function newSession(state, title = '新会话', now = new Date().toISOString()) {
    const session = {
        id: nextId('s'),
        title,
        createdAt: now,
        updatedAt: now,
        messages: [],
    };
    return { sessions: [session, ...state.sessions], activeId: session.id };
}
export function renameSession(state, id, title) {
    const trimmed = title.trim();
    if (!trimmed)
        return state;
    return {
        ...state,
        sessions: state.sessions.map((session) => session.id === id ? { ...session, title: trimmed, updatedAt: new Date().toISOString() } : session),
    };
}
export function deleteSession(state, id) {
    const sessions = state.sessions.filter((session) => session.id !== id);
    const activeId = state.activeId === id ? (sessions[0]?.id ?? null) : state.activeId;
    return { sessions, activeId };
}
export function selectSession(state, id) {
    return state.sessions.some((session) => session.id === id) ? { ...state, activeId: id } : state;
}
/** 会话搜索：标题 + 消息内容，大小写不敏感。 */
export function searchSessions(state, query) {
    const needle = query.trim().toLowerCase();
    if (!needle)
        return state.sessions;
    return state.sessions.filter((session) => session.title.toLowerCase().includes(needle) ||
        session.messages.some((message) => message.content.toLowerCase().includes(needle)));
}
function updateActive(state, updater) {
    if (!state.activeId)
        return state;
    return {
        ...state,
        sessions: state.sessions.map((session) => session.id === state.activeId ? updater(session) : session),
    };
}
export function appendUserMessage(state, content) {
    return updateActive(state, (session) => ({
        ...session,
        updatedAt: new Date().toISOString(),
        messages: [
            ...session.messages,
            { id: nextId('m'), role: 'user', content, status: 'done', createdAt: new Date().toISOString() },
        ],
    }));
}
/** 一轮提问：追加用户消息 + 打开 assistant 流式消息，返回新状态与消息 id。 */
export function beginExchange(state, prompt) {
    return startAssistantMessage(appendUserMessage(state, prompt));
}
/** 开始一条 assistant 流式消息，返回新状态与该消息 id（供增量追加）。 */
export function startAssistantMessage(state) {
    const messageId = nextId('m');
    const next = updateActive(state, (session) => ({
        ...session,
        updatedAt: new Date().toISOString(),
        messages: [
            ...session.messages,
            {
                id: messageId,
                role: 'assistant',
                content: '',
                status: 'streaming',
                createdAt: new Date().toISOString(),
            },
        ],
    }));
    return { state: next, messageId };
}
function patchMessage(state, messageId, patch) {
    return updateActive(state, (session) => ({
        ...session,
        updatedAt: new Date().toISOString(),
        messages: session.messages.map((message) => (message.id === messageId ? patch(message) : message)),
    }));
}
export function appendDelta(state, messageId, delta) {
    return patchMessage(state, messageId, (message) => ({
        ...message,
        content: message.content + delta,
    }));
}
export function finishMessage(state, messageId, status, error) {
    return patchMessage(state, messageId, (message) => ({
        ...message,
        status,
        ...(error ? { error } : {}),
    }));
}
/** 停止生成：把 streaming 消息标记 canceled（保留已生成内容）。 */
export function stopStreaming(state) {
    return updateActive(state, (session) => ({
        ...session,
        messages: session.messages.map((message) => message.status === 'streaming' ? { ...message, status: 'canceled' } : message),
    }));
}
/** 重试：把指定消息标记为 streaming 并清空错误，调用方随后重新发起请求。 */
export function retryMessage(state, messageId) {
    return patchMessage(state, messageId, (message) => ({
        ...message,
        status: 'streaming',
        content: '',
        error: undefined,
    }));
}
/** 追加工具卡片消息。 */
export function appendToolMessage(state, tool) {
    return updateActive(state, (session) => ({
        ...session,
        updatedAt: new Date().toISOString(),
        messages: [
            ...session.messages,
            {
                id: nextId('m'),
                role: 'tool',
                content: '',
                status: tool.ok === false ? 'error' : 'done',
                createdAt: new Date().toISOString(),
                tool,
            },
        ],
    }));
}
export function activeSession(state) {
    return state.sessions.find((session) => session.id === state.activeId) ?? null;
}
/** 刷新恢复：坏数据直接丢弃，避免整页崩。 */
export function loadChatState(storage) {
    try {
        const raw = storage.getItem(CHAT_STORAGE_KEY);
        if (!raw)
            return emptyChatState();
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed.sessions))
            return emptyChatState();
        const sessions = parsed.sessions.filter((session) => typeof session?.id === 'string' &&
            typeof session?.title === 'string' &&
            Array.isArray(session?.messages));
        const activeId = typeof parsed.activeId === 'string' && sessions.some((s) => s.id === parsed.activeId)
            ? parsed.activeId
            : (sessions[0]?.id ?? null);
        return { sessions, activeId };
    }
    catch {
        return emptyChatState();
    }
}
export function saveChatState(storage, state) {
    storage.setItem(CHAT_STORAGE_KEY, JSON.stringify(state));
}
//# sourceMappingURL=chatStore.js.map