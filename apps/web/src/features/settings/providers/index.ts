import {
  createProvidersApi,
  displayMask,
  readStoredToken,
  saveStoredToken,
  statusLabel,
  validateKey,
  type ProvidersApi,
} from './api.ts';
import type { KeyDraft, ProbeResult, ProviderView } from './types.ts';

/**
 * `/settings/providers`：API Key 设置页（服务端为准）。
 *
 * 数据全部来自 `/api/providers`（provider 元数据来自 @daex/core 注册表 + 保险库掩码 +
 * provider_settings）。搜索只重绘列表容器，不整页重渲染，避免输入框丢焦点。
 */

export interface MountOptions {
  api?: ProvidersApi;
  onReady?: (state: { providers: ProviderView[] }) => void;
}

interface PageState {
  providers: ProviderView[];
  filter: string;
  editing: string | null;
  draft: KeyDraft;
  formError: string;
  testing: string | null;
  testResults: Record<string, ProbeResult>;
  pendingDelete: string | null;
  loading: boolean;
  loadError: string;
}

const STATUS_CLASS: Record<string, string> = {
  ok: 'is-ok',
  error: 'is-error',
  untested: 'is-untested',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function emptyDraft(provider?: ProviderView): KeyDraft {
  return {
    providerId: provider?.id ?? '',
    key: '',
    label: 'default',
    baseUrl: provider?.settings.baseUrl ?? '',
    model: provider?.settings.model || provider?.defaultModel || '',
    note: provider?.settings.note ?? '',
  };
}

function statusBadge(provider: ProviderView): string {
  const status = provider.settings.status;
  const latency =
    provider.settings.latencyMs !== null ? ` · ${provider.settings.latencyMs}ms` : '';
  return `<span class="kv-status ${STATUS_CLASS[status] ?? 'is-untested'}" data-status="${status}">${statusLabel(status)}${latency}</span>`;
}

function card(provider: ProviderView, state: PageState): string {
  const result = state.testResults[provider.id];
  const testing = state.testing === provider.id;
  return `
  <article class="kv-card" data-provider="${provider.id}">
    <header class="kv-card-head">
      <div class="kv-card-title">
        <h3>${escapeHtml(provider.name)}</h3>
        ${provider.settings.isDefault ? '<span class="kv-default">默认</span>' : ''}
      </div>
      ${statusBadge(provider)}
    </header>
    <dl class="kv-meta">
      <div><dt>密钥</dt><dd class="mono" data-masked>${escapeHtml(displayMask(provider))}</dd></div>
      <div><dt>模型</dt><dd class="mono">${escapeHtml(provider.settings.model || provider.defaultModel || '—')}</dd></div>
      <div><dt>接口地址</dt><dd class="mono kv-url">${escapeHtml(provider.settings.baseUrl || provider.baseUrl || '由使用方注入')}</dd></div>
      ${provider.settings.testedModel ? `<div><dt>实测模型</dt><dd class="mono">${escapeHtml(provider.settings.testedModel)}</dd></div>` : ''}
      ${provider.settings.errorMessage ? `<div class="kv-error-row"><dt>最近错误</dt><dd>${escapeHtml(provider.settings.errorMessage)}</dd></div>` : ''}
      ${provider.settings.note ? `<div><dt>备注</dt><dd>${escapeHtml(provider.settings.note)}</dd></div>` : ''}
    </dl>
    ${
      result
        ? result.ok
          ? `<p class="kv-test-ok" role="status">连接成功 · ${result.latencyMs}ms · 模型 <span class="mono">${escapeHtml(result.model ?? '未知')}</span></p>`
          : `<div class="kv-test-error" role="alert"><strong>${escapeHtml(result.error.message)}</strong><span>建议：${escapeHtml(result.error.hint)}</span><span class="mono kv-latency">${result.latencyMs}ms${result.error.status ? ` · HTTP ${result.error.status}` : ''}</span></div>`
        : ''
    }
    <footer class="kv-card-foot">
      <button class="ghost-btn" data-action="edit" data-provider="${provider.id}">${provider.key ? '替换 Key' : '添加 Key'}</button>
      <button class="ghost-btn" data-action="test" data-provider="${provider.id}" ${provider.key && !testing ? '' : 'disabled'}>${testing ? '测试中…' : '测试连接'}</button>
      <button class="ghost-btn" data-action="default" data-provider="${provider.id}" ${provider.settings.isDefault ? 'disabled' : ''}>设为默认</button>
      <button class="ghost-btn kv-danger" data-action="delete" data-provider="${provider.id}" ${provider.key ? '' : 'disabled'}>删除</button>
    </footer>
  </article>`;
}

export function filterProviders(providers: ProviderView[], filter: string): ProviderView[] {
  const query = filter.trim().toLowerCase();
  if (!query) return providers;
  return providers.filter(
    (provider) =>
      provider.name.toLowerCase().includes(query) ||
      provider.id.includes(query) ||
      provider.group.includes(query) ||
      provider.settings.note.toLowerCase().includes(query),
  );
}

export function renderGroups(state: PageState): string {
  const visible = filterProviders(state.providers, state.filter);
  if (visible.length === 0) return '<p class="kv-empty">没有匹配的 provider</p>';
  const groups = [...new Set(visible.map((provider) => provider.group))];
  return groups
    .map(
      (group) => `
      <section class="kv-group" data-group="${escapeHtml(group)}">
        <h2 class="kv-group-title">${escapeHtml(group)}<span class="kv-count">${visible.filter((p) => p.group === group).length}</span></h2>
        <div class="kv-cards">${visible.filter((p) => p.group === group).map((p) => card(p, state)).join('')}</div>
      </section>`,
    )
    .join('');
}

function formHtml(state: PageState): string {
  const provider = state.providers.find((item) => item.id === state.editing);
  if (!provider) return '';
  return `
  <section class="kv-form" id="kv-form" aria-label="添加或替换 API Key">
    <h3>${provider.key ? '替换' : '添加'} ${escapeHtml(provider.name)} 的 Key</h3>
    <div class="kv-grid">
      <label>API Key
        <input id="kv-key" type="password" autocomplete="off" spellcheck="false" placeholder="${provider.authStyle === 'bearer' ? 'sk-…' : (provider.authHeader ?? 'key')}" value="${escapeHtml(state.draft.key)}" />
      </label>
      <label>标签
        <input id="kv-label" type="text" value="${escapeHtml(state.draft.label)}" />
      </label>
      <label>Base URL 覆盖（可选）
        <input id="kv-base-url" type="url" placeholder="${escapeHtml(provider.baseUrl || 'https://…/v1')}" value="${escapeHtml(state.draft.baseUrl)}" />
      </label>
      <label>默认模型
        <input id="kv-model" type="text" placeholder="${escapeHtml(provider.defaultModel)}" value="${escapeHtml(state.draft.model)}" />
      </label>
      <label class="kv-span-2">备注（可选）
        <input id="kv-note" type="text" maxlength="120" value="${escapeHtml(state.draft.note)}" />
      </label>
    </div>
    ${state.formError ? `<p class="kv-form-error" role="alert">${escapeHtml(state.formError)}</p>` : ''}
    <div class="kv-form-actions">
      <button class="create-btn" id="kv-save" type="button">保存</button>
      <button class="ghost-btn" id="kv-cancel" type="button">取消</button>
      <span class="kv-hint">保存前会先做一次服务端连通性测试；失败也可保存，稍后重试。</span>
    </div>
  </section>`;
}

export function renderPage(state: PageState): string {
  return `
  <div class="kv-settings" data-testid="provider-settings">
    <style>
      .kv-settings { display: flex; flex-direction: column; gap: 18px; padding: 18px 24px 40px; color: var(--text); }
      .kv-toolbar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
      .kv-token-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
      .kv-token-bar input { flex: 1 1 260px; min-width: 200px; height: 30px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--panel); color: var(--text); }
      .kv-toolbar input[type='search'] { flex: 1 1 240px; min-width: 180px; height: 32px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--panel); color: var(--text); }
      .kv-group-title { display: flex; align-items: center; gap: 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 0 0 10px; }
      .kv-count { font-size: 11px; color: var(--muted); }
      .kv-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
      @media (max-width: 1024px) { .kv-cards { grid-template-columns: 1fr; } }
      .kv-card { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      .kv-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
      .kv-card-title { display: flex; align-items: center; gap: 8px; }
      .kv-card-title h3 { margin: 0; font-size: 14px; font-weight: 600; }
      .kv-default { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
      .kv-status { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); white-space: nowrap; }
      .kv-status.is-ok { color: #4cb782; border-color: rgba(76, 183, 130, .4); }
      .kv-status.is-error { color: #eb5757; border-color: rgba(235, 87, 87, .4); }
      .kv-meta { display: grid; gap: 6px; margin: 0; font-size: 12px; }
      .kv-meta > div { display: grid; grid-template-columns: 84px 1fr; gap: 8px; }
      .kv-meta dt { color: var(--muted); margin: 0; }
      .kv-meta dd { margin: 0; overflow-wrap: anywhere; }
      .kv-url { color: var(--muted); }
      .kv-error-row dd { color: #eb5757; }
      .kv-card-foot { display: flex; gap: 8px; flex-wrap: wrap; }
      .kv-danger { color: #eb5757; }
      .kv-form { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); padding: 16px; display: flex; flex-direction: column; gap: 12px; }
      .kv-form h3 { margin: 0; font-size: 14px; }
      .kv-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      @media (max-width: 1024px) { .kv-grid { grid-template-columns: 1fr; } }
      .kv-grid label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--muted); }
      .kv-grid input { height: 32px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); padding: 0 10px; }
      .kv-span-2 { grid-column: 1 / -1; }
      .kv-form-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .kv-form-error { margin: 0; color: #eb5757; font-size: 12px; }
      .kv-hint { font-size: 12px; color: var(--muted); }
      .kv-test-ok { margin: 0; font-size: 12px; color: #4cb782; }
      .kv-test-error { display: grid; gap: 4px; font-size: 12px; color: #eb5757; }
      .kv-latency { color: var(--muted); }
      .kv-empty { padding: 24px; text-align: center; color: var(--muted); font-size: 13px; border: 1px dashed var(--border); border-radius: 10px; }
      .kv-delete-bar { display: flex; gap: 10px; align-items: center; padding: 10px 12px; border: 1px solid rgba(235,87,87,.4); border-radius: 8px; font-size: 12px; }
    </style>

    <div class="kv-toolbar">
      <input id="kv-search" type="search" placeholder="搜索 provider / 备注" aria-label="搜索 provider" value="${escapeHtml(state.filter)}" />
      <button class="create-btn" id="kv-add" type="button">添加 Key</button>
    </div>

    <div class="kv-token-bar">
      <label for="kv-token">访问令牌（x-daex-token）</label>
      <input id="kv-token" type="password" autocomplete="off" spellcheck="false" placeholder="生产环境必填；本地 DAEX_ALLOW_NO_AUTH=1 可留空" value="${escapeHtml(readStoredToken() ?? '')}" />
      <button class="ghost-btn" id="kv-token-save" type="button">保存令牌</button>
      <span class="kv-hint">${readStoredToken() ? '已保存到本机 localStorage（daex.token）' : '未设置：写操作会 401'}</span>
    </div>

    ${state.pendingDelete ? `<div class="kv-delete-bar" role="alertdialog" aria-label="删除确认">
        <span>确认删除 <strong>${escapeHtml(state.providers.find((p) => p.id === state.pendingDelete)?.name ?? state.pendingDelete ?? '')}</strong> 的 Key？</span>
        <button class="ghost-btn kv-danger" id="kv-delete-confirm" type="button">确认删除</button>
        <button class="ghost-btn" id="kv-delete-cancel" type="button">取消</button>
      </div>` : ''}

    ${state.formError && !state.editing ? `<p class="kv-form-error" role="alert">${escapeHtml(state.formError)}</p>` : ''}
    ${state.editing ? formHtml(state) : ''}

    <div id="kv-groups">${
      state.loading
        ? '<p class="kv-empty">加载中…</p>'
        : state.loadError
          ? `<p class="kv-empty" role="alert">${escapeHtml(state.loadError)}</p>`
          : renderGroups(state)
    }</div>
  </div>`;
}

export function mountProviderSettings(root: HTMLElement, options: MountOptions = {}): void {
  const api = options.api ?? createProvidersApi();
  const state: PageState = {
    providers: [],
    filter: '',
    editing: null,
    draft: emptyDraft(),
    formError: '',
    testing: null,
    testResults: {},
    pendingDelete: null,
    loading: true,
    loadError: '',
  };

  const renderAll = (): void => {
    root.innerHTML = renderPage(state);
  };
  const renderGroupsOnly = (): void => {
    const container = root.querySelector('#kv-groups');
    if (container) container.innerHTML = renderGroups(state);
    const formHost = root.querySelector('#kv-form');
    if (formHost) formHost.outerHTML = formHtml(state);
  };

  async function refresh(): Promise<void> {
    try {
      state.providers = await api.list();
      state.loadError = '';
    } catch (error) {
      const status = (error as { status?: number }).status;
      state.loadError =
        status === 401
          ? '401：缺少或错误的访问令牌，请在页面顶部填写 x-daex-token 后重试'
          : `加载失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      state.loading = false;
      renderAll();
      options.onReady?.({ providers: state.providers });
    }
  }

  function openForm(providerId: string): void {
    const provider = state.providers.find((item) => item.id === providerId);
    state.editing = providerId;
    state.draft = emptyDraft(provider);
    state.formError = '';
    renderAll();
    root.querySelector<HTMLInputElement>('#kv-key')?.focus();
  }

  root.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.id === 'kv-search') {
      state.filter = target.value;
      // 只重绘列表：搜索框本身不重建，光标与焦点保持。
      renderGroupsOnly();
      return;
    }
    const map: Record<string, keyof KeyDraft> = {
      'kv-key': 'key',
      'kv-label': 'label',
      'kv-base-url': 'baseUrl',
      'kv-model': 'model',
      'kv-note': 'note',
    };
    const field = map[target.id];
    if (field) state.draft = { ...state.draft, [field]: target.value };
  });

  root.addEventListener('click', (event) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>('[data-action], #kv-add, #kv-save, #kv-cancel, #kv-delete-confirm, #kv-delete-cancel, #kv-token-save');
    if (!el) return;
    const providerId = el.dataset['provider'];
    const action = el.dataset['action'];

    if (el.id === 'kv-token-save') {
      const input = root.querySelector<HTMLInputElement>('#kv-token');
      saveStoredToken(input?.value ?? '');
      renderAll();
      void refresh();
      return;
    }
    if (el.id === 'kv-add') return openForm(state.providers[0]?.id ?? 'custom');
    if (el.id === 'kv-cancel') {
      state.editing = null;
      state.formError = '';
      return renderAll();
    }
    if (el.id === 'kv-delete-cancel') {
      state.pendingDelete = null;
      return renderAll();
    }
    if (el.id === 'kv-delete-confirm' && state.pendingDelete) {
      void removeProvider(state.pendingDelete);
      return;
    }
    if (action === 'edit' && providerId) return openForm(providerId);
    if (action === 'default' && providerId) {
      void api
        .updateSettings(providerId, { isDefault: true })
        .then(refresh)
        .catch((error: unknown) => {
          state.formError = error instanceof Error ? error.message : String(error);
          renderAll();
        });
      return;
    }
    if (action === 'test' && providerId) {
      void runTest(providerId);
      return;
    }
    if (action === 'delete' && providerId) {
      state.pendingDelete = providerId;
      return renderAll();
    }
    if (el.id === 'kv-save') {
      void save();
    }
  });

  async function runTest(providerId: string): Promise<void> {
    state.testing = providerId;
    renderAll();
    try {
      const result = await api.test(providerId);
      state.testResults = { ...state.testResults, [providerId]: result };
    } catch (error) {
      state.testResults = {
        ...state.testResults,
        [providerId]: {
          ok: false,
          latencyMs: 0,
          error: {
            code: 'unknown',
            message: error instanceof Error ? error.message : String(error),
            hint: '检查服务端日志或稍后重试',
          },
        },
      };
    } finally {
      state.testing = null;
      await refresh();
    }
  }

  async function save(): Promise<void> {
    const providerId = state.editing;
    if (!providerId) return;
    const check = validateKey(state.draft.key);
    if (!check.ok) {
      state.formError = check.message ?? 'Key 不合法';
      renderAll();
      return;
    }
    const provider = state.providers.find((item) => item.id === providerId);
    try {
      await api.saveKey({
        provider: providerId,
        key: state.draft.key,
        label: state.draft.label.trim() || 'default',
        ...(provider?.key ? { existingKeyId: provider.key.id } : {}),
      });
      await api.updateSettings(providerId, {
        model: state.draft.model.trim(),
        baseUrl: state.draft.baseUrl.trim(),
        note: state.draft.note.trim(),
      });
      // 保存后立即测一次，状态/延迟随之落库。
      await api.test(providerId);
      state.editing = null;
      state.formError = '';
      await refresh();
    } catch (error) {
      state.formError = error instanceof Error ? error.message : String(error);
      renderAll();
    }
  }

  async function removeProvider(providerId: string): Promise<void> {
    try {
      await api.remove(providerId);
      state.pendingDelete = null;
      const nextResults = { ...state.testResults };
      delete nextResults[providerId];
      state.testResults = nextResults;
      await refresh();
    } catch (error) {
      state.formError = error instanceof Error ? error.message : String(error);
      state.pendingDelete = null;
      renderAll();
    }
  }

  renderAll();
  void refresh();
}
