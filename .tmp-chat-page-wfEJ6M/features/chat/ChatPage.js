import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { MessageList } from "./MessageList.js";
import { useChatDock } from "./useChatDock.js";
import { createChatTransport } from "./sseTransport.js";
export function ChatPage() {
    const transport = useMemo(() => createChatTransport(), []);
    const agentId = useMemo(() => {
        if (typeof location === 'undefined')
            return null;
        return new URLSearchParams(location.hash.split('?')[1] ?? '').get('agent');
    }, []);
    // 每个智能体独立一份本地会话；否则切换 agent 时左侧会话/消息会串台。
    const storage = useMemo(() => {
        const prefix = `daex.chat.agent.${agentId ?? 'default'}.`;
        return {
            getItem: (key) => typeof localStorage === 'undefined' ? null : localStorage.getItem(prefix + key),
            setItem: (key, value) => {
                if (typeof localStorage !== 'undefined')
                    localStorage.setItem(prefix + key, value);
            },
        };
    }, [agentId]);
    const { state, busy, send, stop, retry, createSession, selectSession, deleteSession } = useChatDock({
        transport,
        storage,
    });
    const [agentName, setAgentName] = useState('');
    useEffect(() => {
        if (!agentId) {
            setAgentName('');
            return;
        }
        if (agentId === 'assistant') {
            setAgentName('daxe 助手');
            return;
        }
        let cancelled = false;
        void createApiClient()
            .get('/api/agents')
            .then((result) => {
            if (cancelled)
                return;
            setAgentName(result.items?.find((item) => item.id === agentId)?.name ?? '智能体对话');
        })
            .catch(() => {
            if (!cancelled)
                setAgentName('智能体对话');
        });
        return () => {
            cancelled = true;
        };
    }, [agentId]);
    // 空状态：进入页面自动建一个会话，避免左右空白。
    useEffect(() => {
        if (state.sessions.length === 0)
            createSession();
    }, [state.sessions.length, createSession]);
    const active = state.sessions.find((session) => session.id === state.activeId) ?? state.sessions[0];
    const [draft, setDraft] = useState('');
    const inputRef = useRef(null);
    const requestAgentId = agentId && agentId !== 'assistant' ? agentId : undefined;
    const submit = () => {
        const text = draft.trim();
        if (!text || busy)
            return;
        setDraft('');
        send(text, {
            ...(agentName ? { system: `你是「${agentName}」，请以该智能体身份回答。` } : {}),
            ...(requestAgentId ? { agentId: requestAgentId } : {}),
        });
    };
    return createElement('div', { className: 'chat-page', 'data-agent-id': agentId ?? '' }, createElement('aside', { className: 'chat-page__sessions', 'aria-label': '会话列表' }, createElement('div', { className: 'chat-page__sessions-head' }, createElement('h2', null, '会话'), createElement('button', { type: 'button', className: 'chat-page__new', onClick: () => createSession(), title: '新建会话' }, '＋ 新建')), createElement('ul', { className: 'chat-page__session-list' }, ...state.sessions.map((session) => createElement('li', {
        key: session.id,
        className: `chat-page__session${session.id === active?.id ? ' is-active' : ''}`,
    }, createElement('button', {
        type: 'button',
        className: 'chat-page__session-main',
        onClick: () => selectSession(session.id),
    }, createElement('span', { className: 'chat-page__session-title' }, session.title), createElement('span', { className: 'chat-page__session-time' }, new Date(session.updatedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }))), createElement('button', {
        type: 'button',
        className: 'chat-page__session-del',
        title: '删除会话',
        onClick: () => deleteSession(session.id),
    }, '×'))))), createElement('section', { className: 'chat-page__main', 'aria-label': '对话' }, createElement('header', { className: 'chat-page__head' }, createElement('h1', { className: 'chat-page__title' }, agentName || '对话'), createElement('span', { className: 'chat-page__subtitle' }, requestAgentId ? '智能体对话' : '与 daxe 助手对话')), createElement('div', { className: 'chat-page__messages' }, active && active.messages.length > 0
        ? createElement(MessageList, { messages: active.messages, onRetry: retry })
        : createElement('div', { className: 'chat-page__empty' }, createElement('strong', null, agentName || '开始一段对话'), createElement('p', null, '输入消息后回车发送，支持流式回复与工具调用。'))), createElement('footer', { className: 'chat-page__composer' }, createElement('div', { className: 'chat-page__composer-box' }, createElement('button', { type: 'button', className: 'chat-page__icon', title: '附件（即将支持）', disabled: true }, '📎'), createElement('textarea', {
        ref: inputRef,
        className: 'chat-page__input',
        value: draft,
        rows: 1,
        placeholder: '输入消息…',
        'aria-label': '输入消息',
        onChange: (event) => setDraft(event.target.value),
        onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
            }
        },
    }), createElement('button', { type: 'button', className: 'chat-page__icon', title: '表情', onClick: () => setDraft((current) => current + '🙂') }, '🙂'), busy
        ? createElement('button', { type: 'button', className: 'chat-page__send is-stop', onClick: () => stop(), title: '停止生成' }, '停止')
        : createElement('button', { type: 'button', className: 'chat-page__send', onClick: submit, title: '发送 (Enter)' }, '发送')), createElement('p', { className: 'chat-page__hint' }, 'Enter 发送 · Shift+Enter 换行'))));
}
//# sourceMappingURL=ChatPage.js.map