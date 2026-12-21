import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** 登录/注册页（TAN-10095）：H143 左右分栏；复用 M7 auth，注册自动登录。 */
import { useMemo, useState } from 'react';
import { createSessionClient, createSharedTokenStorage, REMEMBER_SESSION_KEY } from "./session.js";
function friendlyError(status, message, mode) {
    if (status === 409 && mode === 'register')
        return '该邮箱已注册，请直接登录或使用「忘记密码」';
    if (status === 401)
        return '邮箱或密码不正确';
    if (status === 429)
        return '尝试次数过多，请稍后再试';
    if (status === 400)
        return message || '请输入有效邮箱与至少 8 位密码';
    return message || '请求失败，请稍后重试';
}
function defaultSession() {
    const staticToken = (() => {
        try {
            return globalThis.localStorage?.getItem('daex.token') ?? '';
        }
        catch {
            return '';
        }
    })();
    return createSessionClient({
        storage: createSharedTokenStorage(),
        ...(staticToken ? { headers: { 'x-daex-token': staticToken } } : {}),
    });
}
export function AuthPage({ mode, session: sessionProp, onSuccess, onSwitchMode, onSkip }) {
    const [remember, setRemember] = useState(true);
    const session = useMemo(() => sessionProp ?? defaultSession(), [sessionProp]);
    const [email, setEmail] = useState('');
    const [name, setName] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [loggedIn, setLoggedIn] = useState(() => session.hasSession());
    const [registered, setRegistered] = useState(false);
    const submit = async () => {
        setBusy(true);
        setError('');
        try {
            try {
                globalThis.localStorage?.setItem(REMEMBER_SESSION_KEY, String(remember));
            }
            catch { /* ignore */ }
            if (mode === 'register') {
                if (!name.trim())
                    throw new Error('请填写显示名称');
                if (password.length < 8)
                    throw new Error('密码至少 8 位');
                if (password !== confirm)
                    throw new Error('两次输入的密码不一致');
                await session.register(email.trim(), name.trim(), password);
                setRegistered(true);
                return;
            }
            else {
                await session.login(email.trim(), password);
            }
            setLoggedIn(true);
            onSuccess?.();
        }
        catch (cause) {
            const status = cause.status ?? 0;
            setError(friendlyError(status, cause instanceof Error ? cause.message : '', mode));
        }
        finally {
            setBusy(false);
        }
    };
    const logout = async () => {
        setBusy(true);
        try {
            await session.logout();
            setLoggedIn(false);
            setError('');
        }
        finally {
            setBusy(false);
        }
    };
    if (loggedIn) {
        return (_jsxs("section", { className: "auth-page", "data-testid": "auth-page", children: [_jsx("h1", { children: "\u5DF2\u767B\u5F55" }), _jsx("p", { className: "auth-page__hint", children: "\u4F1A\u8BDD\u5DF2\u4FDD\u5B58\uFF0C\u5237\u65B0/\u91CD\u542F\u540E\u81EA\u52A8\u6062\u590D\u3002" }), _jsx("button", { type: "button", "data-testid": "auth-logout", disabled: busy, onClick: () => void logout(), children: "\u9000\u51FA\u767B\u5F55" })] }));
    }
    if (registered) {
        return (_jsxs("section", { className: "auth-page", "data-testid": "auth-verification-pending", children: [_jsx("h1", { children: "\u8BF7\u9A8C\u8BC1\u90AE\u7BB1" }), _jsxs("p", { className: "auth-page__hint", children: ["\u9A8C\u8BC1\u90AE\u4EF6\u5DF2\u53D1\u9001\u5230 ", email.trim(), "\u3002\u6253\u5F00\u90AE\u4EF6\u4E2D\u7684\u94FE\u63A5\u540E\u5373\u53EF\u767B\u5F55\u3002"] }), _jsx("button", { type: "button", disabled: busy, onClick: () => {
                        setBusy(true);
                        void session.requestEmailVerification(email.trim())
                            .then(() => setError('验证邮件已重新发送'))
                            .catch((cause) => setError(cause instanceof Error ? cause.message : '发送失败'))
                            .finally(() => setBusy(false));
                    }, children: "\u91CD\u65B0\u53D1\u9001\u9A8C\u8BC1\u90AE\u4EF6" }), error && _jsx("p", { role: "status", className: "auth-page__hint", children: error }), _jsx("button", { type: "button", onClick: () => onSwitchMode?.('login'), children: "\u8FD4\u56DE\u767B\u5F55" })] }));
    }
    return (_jsxs("div", { className: "auth-split", "data-testid": "auth-page", children: [_jsx("main", { className: "auth-panel", children: _jsxs("div", { className: "auth-panel__inner", children: [_jsxs("div", { className: "auth-brand-mobile", "aria-hidden": "true", children: [_jsx("span", { className: "auth-logo", children: "D" }), _jsx("strong", { children: "daxe" })] }), _jsx("h1", { children: mode === 'register' ? '创建你的账号' : '欢迎回来' }), _jsx("p", { className: "auth-sub", children: mode === 'register' ? '注册后请验证邮箱，再登录开始协作。' : '登录继续你的工作区。' }), _jsxs("form", { onSubmit: (event) => {
                                event.preventDefault();
                                void submit();
                            }, children: [mode === 'register' && (_jsxs("label", { className: "auth-field", children: [_jsx("span", { children: "\u59D3\u540D" }), _jsx("input", { value: name, "data-testid": "auth-name", autoComplete: "name", placeholder: "\u4F60\u7684\u540D\u5B57", onChange: (event) => setName(event.target.value) })] })), _jsxs("label", { className: "auth-field", children: [_jsx("span", { children: "\u90AE\u7BB1" }), _jsx("input", { type: "email", value: email, "data-testid": "auth-email", autoComplete: "email", placeholder: "you@example.com", onChange: (event) => setEmail(event.target.value) })] }), _jsxs("label", { className: "auth-field", children: [_jsx("span", { children: "\u5BC6\u7801" }), _jsx("input", { type: "password", value: password, "data-testid": "auth-password", autoComplete: mode === 'register' ? 'new-password' : 'current-password', placeholder: "\u81F3\u5C11 8 \u4F4D", onChange: (event) => setPassword(event.target.value) })] }), mode === 'register' && (_jsxs("label", { className: "auth-field", children: [_jsx("span", { children: "\u786E\u8BA4\u5BC6\u7801" }), _jsx("input", { type: "password", value: confirm, "data-testid": "auth-confirm", autoComplete: "new-password", placeholder: "\u518D\u6B21\u8F93\u5165\u5BC6\u7801", onChange: (event) => setConfirm(event.target.value) })] })), _jsxs("label", { className: "auth-remember", children: [_jsx("input", { type: "checkbox", checked: remember, "data-testid": "auth-remember", onChange: (event) => {
                                                setRemember(event.target.checked);
                                                try {
                                                    globalThis.localStorage?.setItem(REMEMBER_SESSION_KEY, String(event.target.checked));
                                                }
                                                catch { /* ignore */ }
                                            } }), "\u8BB0\u4F4F\u4F1A\u8BDD\uFF08\u5173\u95ED\u6D4F\u89C8\u5668\u540E\u4ECD\u4FDD\u6301\u767B\u5F55\uFF09"] }), _jsx("button", { type: "submit", className: "auth-submit", "data-testid": "auth-submit", disabled: busy, children: busy ? '处理中…' : mode === 'register' ? '注册并发送验证邮件' : '登录' })] }), error && (_jsx("p", { role: "alert", className: "auth-error", "data-testid": "auth-error", children: error })), _jsx("p", { className: "auth-switch", children: mode === 'register' ? (_jsxs(_Fragment, { children: ["\u5DF2\u6709\u8D26\u53F7\uFF1F", _jsx("button", { type: "button", onClick: () => onSwitchMode?.('login'), "data-testid": "auth-to-login", children: "\u53BB\u767B\u5F55" })] })) : (_jsxs(_Fragment, { children: ["\u6CA1\u6709\u8D26\u53F7\uFF1F", _jsx("button", { type: "button", onClick: () => onSwitchMode?.('register'), "data-testid": "auth-to-register", children: "\u6CE8\u518C" })] })) }), onSkip ? (_jsx("button", { type: "button", className: "auth-skip", onClick: onSkip, "data-testid": "auth-skip", children: "\u8DF3\u8FC7\uFF0C\u5148\u6D4F\u89C8" })) : null] }) }), _jsx("aside", { className: "auth-brand", "aria-label": "daxe \u54C1\u724C\u4ECB\u7ECD", children: _jsxs("div", { className: "auth-brand__card", children: [_jsx("span", { className: "auth-logo auth-logo--large", children: "D" }), _jsx("h2", { children: "\u8BA9\u591A\u667A\u80FD\u4F53\u66FF\u4F60\u5E72\u6D3B" }), _jsx("p", { children: "\u628A issue \u6D3E\u7ED9 Codex\u3001Claude\u3001DSH\uFF0C\u5B9E\u65F6\u770B\u5230\u8FD0\u884C\u3001\u5BA1\u6279\u4E0E\u7ED3\u679C\u3002" }), _jsxs("ul", { children: [_jsx("li", { children: "\u4E00\u4E2A\u5DE5\u4F5C\u533A\u7BA1\u7406\u5168\u90E8 Agent" }), _jsx("li", { children: "\u8BC4\u5BA1\u3001\u8FD0\u884C\u3001\u77E5\u8BC6\u5E93\u4E00\u7AD9\u5B8C\u6210" }), _jsx("li", { children: "\u672C\u5730\u4F18\u5148\uFF0C\u56E2\u961F\u5171\u4EAB" })] })] }) })] }));
}
//# sourceMappingURL=AuthPage.js.map