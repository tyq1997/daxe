/**
 * TAN-10097 后台管理 · 用户管理（列表/搜索/角色/禁用/重置密码）。
 * 仅平台账号治理，不接课程业务。
 */
import { createSessionClient, createSharedTokenStorage } from "../auth/session.js";
function escapeHtml(value) {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}
function fmt(value) {
    if (!value)
        return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
export function mountAdminUsers(host, client = createSessionClient({ storage: createSharedTokenStorage() })) {
    let q = '';
    let role = '';
    let status = '';
    let offset = 0;
    const limit = 20;
    let timer = null;
    let disposed = false;
    host.innerHTML = `
    <section class="admin-page" data-testid="admin-users">
      <header class="admin-page__head">
        <div>
          <h1>用户管理</h1>
          <p class="admin-page__hint">平台账号：搜索、调整角色、禁用/启用、重置临时密码（不涉及课程业务）。</p>
        </div>
        <span class="admin-page__badge" data-testid="admin-total">—</span>
      </header>
      <div class="admin-toolbar">
        <input class="admin-search" data-testid="admin-search" type="search" placeholder="搜索邮箱或姓名…" aria-label="搜索用户" />
        <select class="admin-filter" data-testid="admin-role-filter" aria-label="按角色筛选">
          <option value="">全部角色</option>
          <option value="admin">管理员</option>
          <option value="user">普通用户</option>
        </select>
        <select class="admin-filter" data-testid="admin-status-filter" aria-label="按状态筛选">
          <option value="">全部状态</option>
          <option value="active">正常</option>
          <option value="disabled">已禁用</option>
        </select>
      </div>
      <p class="admin-status" data-testid="admin-status" role="status"></p>
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr><th>用户</th><th>角色</th><th>邮箱验证</th><th>状态</th><th>最近登录</th><th>创建时间</th><th>操作</th></tr>
          </thead>
          <tbody data-testid="admin-rows"><tr><td colspan="7">加载中…</td></tr></tbody>
        </table>
      </div>
      <footer class="admin-pager">
        <button type="button" class="admin-button" data-testid="admin-prev">上一页</button>
        <span data-testid="admin-page">第 1 页</span>
        <button type="button" class="admin-button" data-testid="admin-next">下一页</button>
      </footer>
      <div class="admin-secret" data-testid="admin-secret" hidden></div>
    </section>`;
    const rows = host.querySelector('[data-testid="admin-rows"]');
    const totalEl = host.querySelector('[data-testid="admin-total"]');
    const pageEl = host.querySelector('[data-testid="admin-page"]');
    const statusEl = host.querySelector('[data-testid="admin-status"]');
    const secretEl = host.querySelector('[data-testid="admin-secret"]');
    const searchEl = host.querySelector('[data-testid="admin-search"]');
    const setStatus = (message, tone = 'info') => {
        statusEl.textContent = message;
        statusEl.dataset.tone = tone;
    };
    const load = async () => {
        setStatus('加载中…');
        try {
            // 前端路由守卫：只接受平台 role=admin 的真实用户 JWT（不再使用静态 x-daex-token）。
            const me = await client.get('/api/auth/me');
            if (me.user?.role !== 'admin') {
                host.innerHTML =
                    '<section class="admin-page" data-testid="admin-denied"><h1>无权访问</h1><p class="admin-page__hint">后台管理仅限管理员账号；请用管理员登录后再打开本页。</p></section>';
                return;
            }
            const params = new URLSearchParams();
            if (q)
                params.set('q', q);
            if (role)
                params.set('role', role);
            if (status)
                params.set('status', status);
            params.set('limit', String(limit));
            params.set('offset', String(offset));
            const data = await client.get(`/api/admin/users?${params.toString()}`);
            if (disposed)
                return;
            totalEl.textContent = `共 ${data.total} 个用户`;
            pageEl.textContent = `第 ${Math.floor(offset / limit) + 1} 页`;
            if (data.items.length === 0) {
                rows.innerHTML = '<tr><td colspan="7">没有匹配的用户</td></tr>';
            }
            else {
                rows.innerHTML = data.items
                    .map((user) => `
          <tr data-user-id="${escapeHtml(user.id)}">
            <td><strong>${escapeHtml(user.name)}</strong><br /><span class="admin-muted">${escapeHtml(user.email)}</span></td>
            <td>
              <select class="admin-filter" data-action="role" aria-label="角色">
                <option value="user"${user.role === 'user' ? ' selected' : ''}>普通用户</option>
                <option value="admin"${user.role === 'admin' ? ' selected' : ''}>管理员</option>
              </select>
            </td>
            <td><span class="admin-chip is-${user.emailVerified ? 'verified' : 'unverified'}">${user.emailVerified ? '已验证' : '未验证'}</span></td>
            <td><span class="admin-chip is-${user.status}">${user.status === 'active' ? '正常' : '已禁用'}</span>${user.disabledReason ? `<br /><span class="admin-muted">${escapeHtml(user.disabledReason)}</span>` : ''}</td>
            <td>${fmt(user.lastLoginAt)}</td>
            <td>${fmt(user.createdAt)}</td>
            <td class="admin-actions">
              <button type="button" class="admin-button" data-action="toggle">${user.status === 'active' ? '禁用' : '启用'}</button>
              <button type="button" class="admin-button is-danger" data-action="reset">重置密码</button>
            </td>
          </tr>`)
                    .join('');
            }
            setStatus(`已加载 ${data.items.length} 条`, 'ok');
        }
        catch (error) {
            if (!disposed) {
                rows.innerHTML = '<tr><td colspan="7">加载失败</td></tr>';
                setStatus(error instanceof Error ? error.message : '加载失败', 'error');
            }
        }
    };
    const patch = async (id, body) => {
        try {
            await client.patch(`/api/admin/users/${encodeURIComponent(id)}`, body);
            setStatus('已保存', 'ok');
            await load();
        }
        catch (error) {
            setStatus(error instanceof Error ? error.message : '保存失败', 'error');
        }
    };
    host.querySelector('[data-testid="admin-prev"]').addEventListener('click', () => {
        offset = Math.max(0, offset - limit);
        void load();
    });
    host.querySelector('[data-testid="admin-next"]').addEventListener('click', () => {
        offset += limit;
        void load();
    });
    host.querySelector('[data-testid="admin-role-filter"]').addEventListener('change', (event) => {
        role = event.target.value;
        offset = 0;
        void load();
    });
    host.querySelector('[data-testid="admin-status-filter"]').addEventListener('change', (event) => {
        status = event.target.value;
        offset = 0;
        void load();
    });
    searchEl.addEventListener('input', () => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            q = searchEl.value.trim();
            offset = 0;
            void load();
        }, 250);
    });
    rows.addEventListener('change', (event) => {
        const select = event.target.closest('select[data-action="role"]');
        if (!select)
            return;
        const id = select.closest('tr')?.dataset['userId'];
        if (id)
            void patch(id, { role: select.value });
    });
    rows.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button)
            return;
        const id = button.closest('tr')?.dataset['userId'];
        if (!id)
            return;
        if (button.dataset['action'] === 'toggle') {
            const disabled = button.textContent?.trim() === '禁用';
            void patch(id, { disabled, ...(disabled ? { reason: '管理员在后台禁用' } : {}) });
            return;
        }
        if (button.dataset['action'] === 'reset') {
            if (!window.confirm('确定重置该用户密码？现有登录会被全部退出。'))
                return;
            void (async () => {
                try {
                    const result = await client.post(`/api/admin/users/${encodeURIComponent(id)}/reset-password`);
                    secretEl.hidden = false;
                    secretEl.textContent = `临时密码（仅显示一次）：${result.temporaryPassword}`;
                    setStatus('密码已重置，请把临时密码交给用户', 'ok');
                }
                catch (error) {
                    setStatus(error instanceof Error ? error.message : '重置失败', 'error');
                }
            })();
        }
    });
    void load();
    return () => {
        disposed = true;
        if (timer)
            clearTimeout(timer);
    };
}
//# sourceMappingURL=AdminUsers.js.map