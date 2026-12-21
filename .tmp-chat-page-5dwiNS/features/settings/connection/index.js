import { createSessionClient, createSharedTokenStorage, } from "../../auth/session.js";
const PLATFORMS = [
    { id: 'codex', label: 'Codex', mode: 'native' },
    { id: 'workbuddy', label: 'WorkBuddy', mode: 'native' },
    { id: 'deepseek-harness', label: 'DeepSeek Harness', mode: 'native' },
    { id: 'coze', label: '扣子（Coze）', mode: 'bridge' },
    { id: 'doubao', label: '豆包（Doubao）', mode: 'bridge' },
];
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[char] ?? char);
}
function desktopBridge() {
    return globalThis.daexDesktop ?? null;
}
export function createConnectionApi(session) {
    return {
        list: () => session.get('/api/mcp/connections'),
        create: (input) => session.post('/api/mcp/connections', input),
        test: (id, token) => session.post(`/api/mcp/connections/${encodeURIComponent(id)}/test`, {
            token,
        }),
        reconnect: (id) => session.post(`/api/mcp/connections/${encodeURIComponent(id)}/reconnect`, {}),
        revoke: async (id) => {
            await session.del(`/api/mcp/connections/${encodeURIComponent(id)}`);
        },
    };
}
export function createDefaultConnectionApi() {
    const staticToken = typeof localStorage === 'undefined' ? '' : (localStorage.getItem('daex.token') ?? '');
    return createConnectionApi(createSessionClient({
        storage: createSharedTokenStorage(),
        ...(staticToken ? { headers: { 'x-daex-token': staticToken } } : {}),
    }));
}
export function describeError(error) {
    const status = typeof error === 'object' && error !== null && 'status' in error
        ? Number(error.status)
        : 0;
    const message = error instanceof Error ? error.message : String(error);
    if (status === 401)
        return '权限错误：登录态无效或已过期，请重新登录。';
    if (status === 403)
        return `权限错误：${message}`;
    if (status === 503)
        return `服务错误：${message}`;
    if (status === 400)
        return `地址或参数错误：${message}`;
    if (status === 404)
        return `地址错误：服务入口不存在（${message}）。`;
    if (status === 429)
        return '网络错误：请求过于频繁，请稍后重试。';
    if (status >= 500)
        return `服务错误：服务端暂时不可用（HTTP ${status}）。`;
    if (/failed to fetch|network|fetch failed|ECONN|ENOTFOUND/i.test(message)) {
        return '网络错误：无法连接服务，请检查地址、网络和 TLS 证书。';
    }
    return message || '未知错误';
}
function initialState() {
    return {
        items: [],
        remoteEnabled: false,
        secureStorageAvailable: false,
        loading: true,
        loadError: '',
        actionError: '',
        notice: '',
        busy: null,
        pendingRevoke: null,
        saved: {},
        revealed: null,
        credential: null,
        testResults: {},
        form: {
            name: 'Codex',
            platformId: 'codex',
            mode: 'native',
            binding: 'local',
            read: true,
            write: false,
            agentId: '',
        },
    };
}
function credentialState(connection, state) {
    if (connection.status === 'expired')
        return '已过期';
    if (connection.connection.binding === 'remote' && !state.remoteEnabled)
        return '远程入口已关闭';
    return state.saved[connection.id] ? '已授权 · 凭据已安全保存' : '有效 · 本机未保存凭据';
}
function connectionCard(connection, state) {
    const result = state.testResults[connection.id];
    const scopes = connection.scopes.includes('write') ? '读取 + 写入' : '只读';
    const unavailable = connection.status === 'expired' || (connection.connection.binding === 'remote' && !state.remoteEnabled);
    return `<article class="kv-card" data-connection="${escapeHtml(connection.id)}">
    <header class="kv-card-head">
      <div class="kv-card-title"><h3>${escapeHtml(connection.name)}</h3><span class="kv-default">${escapeHtml(connection.platformId)}</span></div>
      <span class="kv-status ${unavailable ? 'is-error' : 'is-ok'}">${credentialState(connection, state)}</span>
    </header>
    <dl class="kv-meta">
      <div><dt>连接地址</dt><dd class="mono kv-url" data-testid="mcp-endpoint">${escapeHtml(connection.connection.endpoint)}</dd></div>
      <div><dt>连接方式</dt><dd>${connection.connection.binding === 'remote' ? '远程 HTTPS' : '本机回环'} · ${connection.mode === 'bridge' ? 'Worker 桥接' : '官方 MCP'}</dd></div>
      <div><dt>权限</dt><dd>${scopes}${connection.teamIds.length ? ` · 团队 ${connection.teamIds.length} 个` : ''}</dd></div>
      <div><dt>到期时间</dt><dd>${connection.expiresAt ? escapeHtml(new Date(connection.expiresAt).toLocaleString()) : '未返回'}</dd></div>
    </dl>
    <p class="kv-hint">${escapeHtml(connection.connection.remoteNotice)}</p>
    ${connection.connection.restriction ? `<p class="kv-hint">${escapeHtml(connection.connection.restriction)}</p>` : ''}
    <details><summary>查看连接配置</summary><pre>${escapeHtml(JSON.stringify(connection.connection.mcpJson, null, 2))}</pre></details>
    ${result ? `<p class="${result.discovery.ok ? 'kv-test-ok' : 'kv-test-error'}" role="status">${result.discovery.ok ? `连接成功，发现 ${result.discovery.tools.length} 个工具` : `连接失败：${escapeHtml(result.discovery.detail ?? '未知错误')}`}</p>` : ''}
    ${state.credential?.id === connection.id ? `<div class="kv-token"><input aria-label="MCP 凭据" type="${state.revealed === connection.id ? 'text' : 'password'}" readonly value="${escapeHtml(state.credential.token)}" /><button class="ghost-btn" data-action="reveal" data-id="${escapeHtml(connection.id)}" type="button">${state.revealed === connection.id ? '隐藏' : '显示'}</button></div>` : ''}
    <footer class="kv-card-foot">
      <button class="ghost-btn" data-action="test" data-id="${escapeHtml(connection.id)}" ${state.busy ? 'disabled' : ''}>测试连接</button>
      <button class="ghost-btn" data-action="reconnect" data-id="${escapeHtml(connection.id)}" ${state.busy ? 'disabled' : ''}>重新授权</button>
      <button class="ghost-btn kv-danger" data-action="revoke" data-id="${escapeHtml(connection.id)}" ${state.busy ? 'disabled' : ''}>撤销授权</button>
    </footer>
  </article>`;
}
export function renderPage(state) {
    return `<section class="kv-page" aria-label="MCP 连接设置">
    <style>
      .kv-page{display:grid;gap:16px;max-width:980px}.kv-page h1{font-size:22px;margin:0}.kv-page h2{font-size:16px;margin:0}.kv-page p{line-height:1.6}
      .kv-card{border:1px solid var(--border);border-radius:10px;background:var(--panel);padding:16px;display:grid;gap:12px}.kv-card-head,.kv-card-title{display:flex;align-items:center;gap:8px}.kv-card-head{justify-content:space-between}.kv-card-title h3{margin:0;font-size:14px}
      .kv-status,.kv-default{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);color:var(--muted)}.kv-status.is-ok{color:#2f9e66}.kv-status.is-error{color:#d64545}.kv-default{background:var(--accent-soft);color:var(--accent)}
      .kv-meta{display:grid;gap:6px;margin:0;font-size:12px}.kv-meta>div{display:grid;grid-template-columns:84px 1fr;gap:8px}.kv-meta dt{color:var(--muted)}.kv-meta dd{margin:0;overflow-wrap:anywhere}.kv-url{color:var(--muted)}
      .kv-form{border:1px solid var(--border);border-radius:10px;background:var(--panel);padding:16px;display:grid;gap:12px}.kv-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.kv-grid label{display:grid;gap:6px;font-size:12px;color:var(--muted)}.kv-grid input,.kv-grid select{height:34px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);padding:0 8px}.kv-checks{display:flex;gap:16px;font-size:12px}.kv-form-actions,.kv-card-foot{display:flex;gap:8px;flex-wrap:wrap}
      .kv-hint,.kv-empty{font-size:12px;color:var(--muted)}.kv-empty{padding:20px;border:1px dashed var(--border);border-radius:10px;text-align:center}.kv-danger{color:#d64545}.kv-error{color:#d64545;font-size:12px}.kv-ok{color:#2f9e66;font-size:12px}.kv-token{display:flex;gap:8px;align-items:center}.kv-token input{min-width:0;flex:1;height:32px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);padding:0 8px}.kv-page pre{overflow:auto;font-size:11px;background:var(--bg);padding:10px;border-radius:6px}.kv-page details{font-size:12px}.kv-page summary{cursor:pointer;color:var(--accent)}
      @media(max-width:720px){.kv-grid{grid-template-columns:1fr}.kv-meta>div{grid-template-columns:72px 1fr}}
    </style>
    <header><h1>MCP 连接</h1><p class="kv-hint">为桌面客户端生成官方 MCP 连接配置，并查看、测试或撤销授权。远程地址只允许 HTTPS。</p></header>
    ${state.notice ? `<p class="kv-ok" role="status">${escapeHtml(state.notice)}</p>` : ''}
    ${state.loadError || state.actionError ? `<p class="kv-error" role="alert">${escapeHtml(state.loadError || state.actionError)}</p>` : ''}
    <section class="kv-form" aria-label="新建 MCP 连接">
      <h2>新建连接</h2>
      <div class="kv-grid">
        <label>名称<input id="mcp-name" value="${escapeHtml(state.form.name)}" maxlength="80" /></label>
        <label>客户端<select id="mcp-platform">${PLATFORMS.map((p) => `<option value="${p.id}" ${state.form.platformId === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}</select></label>
        <label>连接地址<select id="mcp-binding"><option value="local" ${state.form.binding === 'local' ? 'selected' : ''}>本机地址（回环 HTTP）</option><option value="remote" ${state.form.binding === 'remote' ? 'selected' : ''} ${state.remoteEnabled ? '' : 'disabled'}>远程地址（HTTPS）</option></select></label>
        <label>连接方式<select id="mcp-mode"><option value="native" ${state.form.mode === 'native' ? 'selected' : ''}>官方 MCP</option><option value="bridge" ${state.form.mode === 'bridge' ? 'selected' : ''}>Worker 桥接</option></select></label>
        ${state.form.mode === 'bridge' ? '<label>外部 Agent ID<input id="mcp-agent" placeholder="桥接必填" /></label>' : ''}
      </div>
      <div class="kv-checks"><label><input id="mcp-read" type="checkbox" ${state.form.read ? 'checked' : ''} /> 读取</label><label><input id="mcp-write" type="checkbox" ${state.form.write ? 'checked' : ''} /> 写入（高风险）</label></div>
      <p class="kv-hint">${state.secureStorageAvailable ? '凭据将保存到系统安全存储。' : '当前环境没有系统安全存储；凭据仅在本次页面会话中保留，刷新后需重新授权。'}</p>
      <div class="kv-form-actions"><button class="create-btn" id="mcp-create" type="button" ${state.busy ? 'disabled' : ''}>授权并生成配置</button></div>
    </section>
    ${state.pendingRevoke ? `<div class="kv-form" role="alertdialog" aria-label="撤销确认"><strong>确认立即撤销此连接？撤销后现有凭据会马上失效。</strong><div class="kv-form-actions"><button class="ghost-btn kv-danger" id="mcp-revoke-confirm" type="button">确认撤销</button><button class="ghost-btn" id="mcp-revoke-cancel" type="button">取消</button></div></div>` : ''}
    <section aria-label="已有连接"><h2>已有连接</h2><div id="mcp-list" style="display:grid;gap:12px;margin-top:10px">${state.loading ? '<p class="kv-empty">加载中…</p>' : state.items.length ? state.items.map((item) => connectionCard(item, state)).join('') : '<p class="kv-empty">还没有 MCP 连接</p>'}</div></section>
  </section>`;
}
export function mountConnectionSettings(root, options = {}) {
    const api = options.api ?? createDefaultConnectionApi();
    const desktop = options.desktop === undefined ? desktopBridge() : options.desktop;
    const credentials = options.credentials ??
        (desktop?.getMcpCredential && desktop.saveMcpCredential && desktop.deleteMcpCredential
            ? {
                get: (id) => desktop.getMcpCredential(id),
                save: (id, token) => desktop.saveMcpCredential(id, token),
                delete: (id) => desktop.deleteMcpCredential(id),
            }
            : null);
    const state = initialState();
    const tokens = new Map();
    const render = () => {
        root.innerHTML = renderPage(state);
    };
    const saveToken = async (id, token) => {
        tokens.set(id, token);
        state.credential = { id, token };
        state.revealed = null;
        if (!credentials) {
            state.secureStorageAvailable = false;
            return;
        }
        await credentials.save(id, token);
        state.saved[id] = true;
    };
    const load = async () => {
        state.loading = true;
        state.loadError = '';
        render();
        try {
            const result = await api.list();
            state.items = result.items;
            state.remoteEnabled = result.remoteEnabled;
            if (state.form.binding === 'remote' && !result.remoteEnabled)
                state.form.binding = 'local';
            if (desktop?.appInfo)
                state.secureStorageAvailable = Boolean((await desktop.appInfo()).secureStorageAvailable);
            if (credentials) {
                for (const item of result.items)
                    state.saved[item.id] = Boolean(await credentials.get(item.id));
            }
        }
        catch (error) {
            state.loadError = describeError(error);
        }
        finally {
            state.loading = false;
            render();
        }
    };
    root.addEventListener('input', (event) => {
        const target = event.target;
        if (target.id === 'mcp-name')
            state.form.name = target.value;
        if (target.id === 'mcp-agent')
            state.form.agentId = target.value;
        if (target.id === 'mcp-read')
            state.form.read = target.checked;
        if (target.id === 'mcp-write')
            state.form.write = target.checked;
    });
    root.addEventListener('change', (event) => {
        const target = event.target;
        if (target.id === 'mcp-platform') {
            state.form.platformId = target.value;
            state.form.mode = PLATFORMS.find((item) => item.id === target.value)?.mode ?? 'native';
        }
        if (target.id === 'mcp-binding')
            state.form.binding = target.value;
        if (target.id === 'mcp-mode')
            state.form.mode = target.value;
        render();
    });
    root.addEventListener('click', (event) => {
        const el = event.target.closest('[data-action], #mcp-create, #mcp-revoke-confirm, #mcp-revoke-cancel');
        if (!el || state.busy)
            return;
        if (el.id === 'mcp-create') {
            void (async () => {
                state.busy = 'create';
                state.actionError = '';
                state.notice = '';
                render();
                try {
                    if (!state.form.read && !state.form.write)
                        throw new Error('请至少选择读取或写入权限');
                    if (state.form.binding === 'remote' && !state.remoteEnabled)
                        throw new Error('远程 MCP 入口尚未发布');
                    const issued = await api.create({
                        name: state.form.name.trim() || 'MCP 客户端',
                        platformId: state.form.platformId,
                        mode: state.form.mode,
                        binding: state.form.binding,
                        scopes: [
                            ...(state.form.read ? ['read'] : []),
                            ...(state.form.write ? ['write'] : []),
                        ],
                        ...(state.form.mode === 'bridge' ? { agentId: state.form.agentId.trim() } : {}),
                    });
                    await saveToken(issued.id, issued.token);
                    state.notice = '连接已创建，请复制配置并将凭据保存到客户端环境变量。';
                    await load();
                }
                catch (error) {
                    state.actionError = describeError(error);
                }
                finally {
                    state.busy = null;
                    render();
                }
            })();
            return;
        }
        const id = el.dataset['id'];
        if (el.id === 'mcp-revoke-cancel') {
            state.pendingRevoke = null;
            render();
            return;
        }
        if (el.id === 'mcp-revoke-confirm' && state.pendingRevoke) {
            void (async () => {
                state.busy = 'revoke';
                state.actionError = '';
                render();
                try {
                    await api.revoke(state.pendingRevoke);
                    tokens.delete(state.pendingRevoke);
                    if (state.credential?.id === state.pendingRevoke)
                        state.credential = null;
                    if (credentials)
                        await credentials.delete(state.pendingRevoke);
                    delete state.saved[state.pendingRevoke];
                    state.pendingRevoke = null;
                    state.notice = '授权已撤销，旧凭据立即失效。';
                    await load();
                }
                catch (error) {
                    state.actionError = describeError(error);
                }
                finally {
                    state.busy = null;
                    render();
                }
            })();
            return;
        }
        if (!id)
            return;
        if (el.dataset['action'] === 'reveal') {
            state.revealed = state.revealed === id ? null : id;
            render();
            return;
        }
        if (el.dataset['action'] === 'revoke') {
            state.pendingRevoke = id;
            render();
            return;
        }
        if (el.dataset['action'] === 'test' || el.dataset['action'] === 'reconnect') {
            void (async () => {
                state.busy = id;
                state.actionError = '';
                state.notice = '';
                render();
                try {
                    if (el.dataset['action'] === 'reconnect') {
                        const rotated = await api.reconnect(id);
                        await saveToken(id, rotated.token);
                        state.notice = '已重新授权并安全保存新凭据，旧凭据已失效。';
                    }
                    else {
                        const token = tokens.get(id) ?? (credentials ? await credentials.get(id) : null);
                        if (!token)
                            throw new Error('本机未保存凭据，请点击“重新授权”后测试');
                        state.testResults[id] = await api.test(id, token);
                        state.notice = state.testResults[id].discovery.ok
                            ? '连接测试成功。'
                            : '连接测试失败，请检查地址和网络。';
                    }
                    await load();
                }
                catch (error) {
                    state.actionError = describeError(error);
                }
                finally {
                    state.busy = null;
                    render();
                }
            })();
        }
    });
    void load();
}
//# sourceMappingURL=index.js.map