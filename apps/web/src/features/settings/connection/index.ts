import {
  ACCESS_TOKEN_KEY,
  createSessionClient,
  createSharedTokenStorage,
  type SessionClient,
} from '../../auth/session.ts';
import { watchAgentRegistry } from '../../../lib/agent-registry-events.ts';
import { codexDisplayAgents } from '../../agents/logic.ts';
import type { AgentRecord } from '../../agents/types.ts';
import { defaultToken } from '../../../lib/api.ts';

export type McpBinding = 'local' | 'remote';
export type McpScope = 'read' | 'write';

export interface McpConnectionConfig {
  endpoint: string;
  header: string;
  credentialRef: string;
  credentialKind: 'mcp_token' | 'worker_key';
  mcpJson: Record<string, unknown>;
  installSteps: string[];
  binding: McpBinding;
  scopes: readonly McpScope[];
  teamIds: readonly string[];
  remoteNotice: string;
  restriction: string | null;
}

export interface McpConnection {
  id: string;
  name: string;
  platformId: string;
  mode: 'native' | 'bridge';
  credentialId: string | null;
  agentId: string | null;
  scopes: McpScope[];
  teamIds: string[];
  createdAt: string;
  expiresAt: string | null;
  status: 'active' | 'expired';
  connection: McpConnectionConfig;
}

export interface McpConnectionList {
  remoteEnabled: boolean;
  items: McpConnection[];
}

export interface McpAgent {
  id: string;
  name: string;
  teamName: string | null;
  kind: 'managed' | 'native' | 'worker' | null;
  state: 'connected' | 'on-demand' | 'authorized' | 'pending';
}

export interface McpConnectionTest {
  endpoint: string;
  discovery: { ok: boolean; tools: string[]; detail?: string };
  write: { permitted: boolean; detail: string; dependency?: string };
}

export interface McpCredentialStore {
  get(connectionId: string): Promise<string | null>;
  save(connectionId: string, token: string): Promise<void>;
  delete(connectionId: string): Promise<void>;
}

export interface ConnectionApi {
  agents(): Promise<{ items: McpAgent[] }>;
  list(): Promise<McpConnectionList>;
  test(connectionId: string, token: string): Promise<McpConnectionTest>;
  reconnect(connectionId: string): Promise<{ token: string; connection: McpConnectionConfig }>;
  revoke(connectionId: string): Promise<void>;
}

interface DesktopBridge {
  getMcpCredential?: (connectionId: string) => Promise<string | null>;
  saveMcpCredential?: (connectionId: string, token: string) => Promise<void>;
  deleteMcpCredential?: (connectionId: string) => Promise<void>;
}

export interface MountOptions {
  api?: ConnectionApi;
  credentials?: McpCredentialStore;
  desktop?: DesktopBridge | null;
}

interface PageState {
  agents: McpAgent[];
  selectedAgentId: string;
  items: McpConnection[];
  remoteEnabled: boolean;
  loading: boolean;
  loadError: string;
  actionError: string;
  notice: string;
  busy: string | null;
  pendingRevoke: string | null;
  saved: Record<string, boolean>;
  revealed: string | null;
  credential: { id: string; token: string } | null;
  testResults: Record<string, McpConnectionTest>;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char,
  );
}

function desktopBridge(): DesktopBridge | null {
  return (globalThis as { daexDesktop?: DesktopBridge }).daexDesktop ?? null;
}

export function createConnectionApi(session: SessionClient): ConnectionApi {
  return {
    agents: async () => {
      const [{ items }, { items: registry }] = await Promise.all([
        session.get<{ items: McpAgent[] }>('/api/mcp/agents'),
        session.get<{ items: AgentRecord[] }>('/api/agents'),
      ]);
      const byId = new Map(items.map((agent) => [agent.id, agent]));
      const { items: visible } = codexDisplayAgents(registry.filter(({ id }) => byId.has(id)));
      return { items: visible.map(({ id, name }) => ({ ...byId.get(id)!, name })) };
    },
    list: () => session.get<McpConnectionList>('/api/mcp/connections'),
    test: (id, token) =>
      session.post<McpConnectionTest>(`/api/mcp/connections/${encodeURIComponent(id)}/test`, {
        token,
      }),
    reconnect: (id) =>
      session.post<{ token: string; connection: McpConnectionConfig }>(
        `/api/mcp/connections/${encodeURIComponent(id)}/reconnect`,
        {},
      ),
    revoke: async (id) => {
      await session.del(`/api/mcp/connections/${encodeURIComponent(id)}`);
    },
  };
}

export function createDefaultConnectionApi(): ConnectionApi {
  const staticToken = defaultToken();
  return createConnectionApi(
    createSessionClient({
      storage: createSharedTokenStorage(),
      ...(staticToken ? { headers: { 'x-daex-token': staticToken } } : {}),
    }),
  );
}

export function describeError(error: unknown): string {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : 0;
  const message = error instanceof Error ? error.message : String(error);
  if (status === 401) return '权限错误：登录态无效或已过期，请重新登录。';
  if (status === 403) return `权限错误：${message}`;
  if (status === 503) return `服务错误：${message}`;
  if (status === 400) return `地址或参数错误：${message}`;
  if (status === 404) return `地址错误：服务入口不存在（${message}）。`;
  if (status === 429) return '网络错误：请求过于频繁，请稍后重试。';
  if (status >= 500) return `服务错误：服务端暂时不可用（HTTP ${status}）。`;
  if (/failed to fetch|network|fetch failed|ECONN|ENOTFOUND/i.test(message)) {
    return '网络错误：无法连接服务，请检查地址、网络和 TLS 证书。';
  }
  return message || '未知错误';
}

function initialState(): PageState {
  return {
    agents: [],
    selectedAgentId: '',
    items: [],
    remoteEnabled: false,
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
  };
}

const agentStatus = {
  connected: '已连接',
  'on-demand': '随会话连接',
  authorized: '已授权',
  pending: '待连接',
};

const connectionKind = {
  managed: '本机自动连接',
  native: '会话内接入',
  worker: 'Worker 桥接',
};

function selectedAgentCard(agent: McpAgent): string {
  const detail = agent.state === 'connected' ? '工具发现已通过，Daxe 恢复后会自动重连。'
    : agent.state === 'on-demand' ? '从 Daxe 发起会话时自动接入 MCP。'
    : agent.state === 'authorized' ? '使用该智能体已绑定的 Worker 凭据。'
    : agent.kind === 'managed' ? '自动连接尚未通过检查，可刷新重查。'
    : '该智能体尚未配置 MCP。';
  return `<article class="kv-card" aria-label="智能体 MCP 状态">
    <header class="kv-card-head">
      <div class="kv-card-title"><h3>${escapeHtml(agent.name)}</h3></div>
      <span class="kv-status ${agent.state === 'connected' ? 'is-ok' : ''}" data-mcp-state="${agent.state}">${agentStatus[agent.state]}</span>
    </header>
    <p class="kv-hint">${detail}</p>
    <dl class="kv-meta">
      ${agent.kind ? `<div><dt>连接方式</dt><dd>${connectionKind[agent.kind]}</dd></div>` : ''}
      <div><dt>归属</dt><dd>${agent.teamName ? escapeHtml(agent.teamName) : '个人'}</dd></div>
    </dl>
  </article>`;
}

function credentialState(connection: McpConnection, state: PageState): string {
  if (connection.status === 'expired') return '已过期';
  if (connection.connection.binding === 'remote' && !state.remoteEnabled) return '远程入口已关闭';
  return state.saved[connection.id] ? '已授权 · 凭据已安全保存' : '有效 · 本机未保存凭据';
}

function connectionCard(connection: McpConnection, state: PageState): string {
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

export function renderPage(state: PageState): string {
  const selected = state.agents.find((agent) => agent.id === state.selectedAgentId);
  const credentials = state.items.filter((connection) => !connection.agentId || connection.agentId === selected?.id);
  return `<section class="kv-page" aria-label="MCP 连接设置">
    <style>
      .kv-page{display:grid;gap:16px;max-width:980px}.kv-page h1{font-size:22px;margin:0}.kv-page h2{font-size:16px;margin:0}.kv-page p{line-height:1.6}
      .kv-card{border:1px solid var(--border);border-radius:10px;background:var(--panel);padding:16px;display:grid;gap:12px}.kv-card-head,.kv-card-title{display:flex;align-items:center;gap:8px}.kv-card-head{justify-content:space-between}.kv-card-title h3{margin:0;font-size:14px}
      .kv-status,.kv-default{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);color:var(--muted)}.kv-status.is-ok{color:var(--success)}.kv-status.is-error{color:var(--danger)}.kv-default{background:var(--accent-soft);color:var(--accent)}
      .kv-meta{display:grid;gap:6px;margin:0;font-size:12px}.kv-meta>div{display:grid;grid-template-columns:84px 1fr;gap:8px}.kv-meta dt{color:var(--muted)}.kv-meta dd{margin:0;overflow-wrap:anywhere}.kv-url{color:var(--muted)}
      .kv-form{border:1px solid var(--border);border-radius:10px;background:var(--panel);padding:16px;display:grid;gap:12px}.kv-form-actions,.kv-card-foot{display:flex;gap:8px;flex-wrap:wrap}
      .kv-agent-picker{display:flex;align-items:end;gap:8px}.kv-agent-picker label{display:grid;flex:1;min-width:0;max-width:330px;gap:6px;font-size:12px;color:var(--muted)}.kv-agent-picker select{width:100%;min-width:0}
      .kv-hint,.kv-empty{font-size:12px;color:var(--muted);margin:0}.kv-empty{padding:20px;border:1px dashed var(--border);border-radius:10px;text-align:center}.kv-danger,.kv-error{color:var(--danger)}.kv-error,.kv-ok{font-size:12px}.kv-ok{color:var(--success)}.kv-token{display:flex;gap:8px;align-items:center}.kv-token input{min-width:0;flex:1;height:32px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);padding:0 8px}.kv-page pre{overflow:auto;font-size:11px;background:var(--bg);padding:10px;border-radius:6px}.kv-page details{font-size:12px}.kv-page summary{cursor:pointer;color:var(--accent)}.kv-credentials{display:grid;gap:12px;margin-top:10px}
    </style>
    <header><h1>MCP 连接</h1></header>
    ${state.notice ? `<p class="kv-ok" role="status">${escapeHtml(state.notice)}</p>` : ''}
    ${state.loadError || state.actionError ? `<p class="kv-error" role="alert">${escapeHtml(state.loadError || state.actionError)}</p>` : ''}
    <div class="kv-agent-picker">
      <label>智能体<select id="mcp-agent-select" ${state.loading || !state.agents.length ? 'disabled' : ''}>
        ${state.agents.length ? state.agents.map((agent) => `<option value="${escapeHtml(agent.id)}"${agent.id === selected?.id ? ' selected' : ''}>${escapeHtml(agent.name)}</option>`).join('') : '<option>选择智能体</option>'}
      </select></label>
      <button class="ghost-btn" id="mcp-agent-refresh" type="button" ${state.loading || state.busy ? 'disabled' : ''}>刷新状态</button>
    </div>
    ${state.loading ? '<p class="kv-hint" role="status">正在检查 MCP 连接…</p>' : selected ? selectedAgentCard(selected)
      : state.loadError ? '' : '<p class="kv-empty">暂无可用的智能体。<a href="#/agents">打开智能体设置</a></p>'}
    ${state.pendingRevoke ? `<div class="kv-form" role="alertdialog" aria-label="撤销确认"><strong>确认立即撤销此连接？撤销后现有凭据会马上失效。</strong><div class="kv-form-actions"><button class="ghost-btn kv-danger" id="mcp-revoke-confirm" type="button">确认撤销</button><button class="ghost-btn" id="mcp-revoke-cancel" type="button">取消</button></div></div>` : ''}
    ${credentials.length ? `<details${state.busy || state.notice || state.pendingRevoke || state.actionError ? ' open' : ''}>
      <summary>已有授权</summary><div class="kv-credentials">${credentials.map((item) => connectionCard(item, state)).join('')}</div>
    </details>` : ''}
  </section>`;
}

export function mountConnectionSettings(root: HTMLElement, options: MountOptions = {}): { unmount(): void } {
  const api = options.api ?? createDefaultConnectionApi();
  const desktop = options.desktop === undefined ? desktopBridge() : options.desktop;
  const credentials: McpCredentialStore | null =
    options.credentials ??
    (desktop?.getMcpCredential && desktop.saveMcpCredential && desktop.deleteMcpCredential
      ? {
          get: (id) => desktop.getMcpCredential!(id),
          save: (id, token) => desktop.saveMcpCredential!(id, token),
          delete: (id) => desktop.deleteMcpCredential!(id),
        }
      : null);
  const state = initialState();
  const tokens = new Map<string, string>();

  const render = (): void => {
    root.innerHTML = renderPage(state);
  };
  const saveToken = async (id: string, token: string): Promise<void> => {
    tokens.set(id, token);
    state.credential = { id, token };
    state.revealed = null;
    if (!credentials) return;
    await credentials.save(id, token);
    state.saved[id] = true;
  };
  let loadSequence = 0;
  const load = async (background = false): Promise<void> => {
    const sequence = ++loadSequence;
    if (!background) { state.loading = true; render(); }
    try {
      const { items } = await api.agents();
      if (sequence !== loadSequence) return;
      state.loadError = '';
      state.agents = items;
      if (!items.some((agent) => agent.id === state.selectedAgentId)) state.selectedAgentId = items[0]?.id ?? '';
      if (options.api || createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) {
        try {
          const result = await api.list();
          if (sequence !== loadSequence) return;
          state.items = result.items;
          state.remoteEnabled = result.remoteEnabled;
          if (credentials) {
            await Promise.all(result.items.map(async ({ id }) => {
              state.saved[id] = Boolean(await credentials.get(id));
            }));
          }
        } catch (error) {
          if (state.items.length) state.actionError = describeError(error);
        }
      }
    } catch (error) {
      if (sequence === loadSequence) {
        state.loadError = describeError(error);
        state.agents = [];
        state.selectedAgentId = '';
      }
    } finally {
      if (sequence === loadSequence) { state.loading = false; render(); }
    }
  };

  root.addEventListener('change', (event) => {
    const target = event.target as HTMLSelectElement;
    if (target.id !== 'mcp-agent-select') return;
    state.selectedAgentId = target.value;
    render();
    root.querySelector<HTMLSelectElement>('#mcp-agent-select')?.focus();
  });
  root.addEventListener('click', (event) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-action], #mcp-agent-refresh, #mcp-revoke-confirm, #mcp-revoke-cancel',
    );
    if (!el || state.busy) return;
    if (el.id === 'mcp-agent-refresh') {
      if (!state.loading) void load();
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
          await api.revoke(state.pendingRevoke!);
          tokens.delete(state.pendingRevoke!);
          if (state.credential?.id === state.pendingRevoke) state.credential = null;
          if (credentials) await credentials.delete(state.pendingRevoke!);
          delete state.saved[state.pendingRevoke!];
          state.pendingRevoke = null;
          state.notice = '授权已撤销，旧凭据立即失效。';
          await load();
        } catch (error) {
          state.actionError = describeError(error);
        } finally {
          state.busy = null;
          render();
        }
      })();
      return;
    }
    if (!id) return;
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
          } else {
            const token = tokens.get(id) ?? (credentials ? await credentials.get(id) : null);
            if (!token) throw new Error('本机未保存凭据，请点击“重新授权”后测试');
            state.testResults[id] = await api.test(id, token);
            state.notice = state.testResults[id]!.discovery.ok
              ? '连接测试成功。'
              : '连接测试失败，请检查地址和网络。';
          }
          await load();
        } catch (error) {
          state.actionError = describeError(error);
        } finally {
          state.busy = null;
          render();
        }
      })();
    }
  });

  void load();
  const unwatch = watchAgentRegistry(() => void load(true));
  return { unmount() { unwatch(); loadSequence++; } };
}
