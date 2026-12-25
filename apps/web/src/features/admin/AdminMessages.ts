/**
 * 后台管理 · 消息发送与发送记录（#/admin/messages）。
 */

import { createSessionClient, createSharedTokenStorage, SessionError } from '../auth/session.ts';

interface AdminUserOption {
  id: string;
  email: string;
  name: string;
  status: 'active' | 'disabled';
}

interface AdminMessageRecord {
  id: string;
  target: 'all' | 'user';
  recipientUserId: string | null;
  recipientEmail: string | null;
  recipientName: string | null;
  title: string;
  body: string;
  sentCount: number;
  createdAt: string;
}

type Client = ReturnType<typeof createSessionClient>;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmt(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function mountAdminMessages(
  host: HTMLElement,
  initialUserId = '',
  client: Client = createSessionClient({ storage: createSharedTokenStorage() }),
): () => void {
  let disposed = false;

  host.innerHTML = `
    <section class="admin-page" data-testid="admin-messages">
      <nav class="settings-subnav" aria-label="后台导航" style="margin-bottom:16px;">
        <a class="settings-subnav__tab" href="#/admin/home">首页</a>
        <a class="settings-subnav__tab" href="#/admin/users">用户管理</a>
        <a class="settings-subnav__tab is-active" href="#/admin/messages">消息发送</a>
        <a class="settings-subnav__tab" href="#/admin/feedback">用户反馈</a>
      </nav>
      <header class="admin-page__head">
        <div>
          <h1>消息发送与记录</h1>
          <p class="admin-page__hint">向全部用户或指定用户发送站内系统通知，并查看历史发送记录。</p>
        </div>
      </header>
      <div style="margin-bottom:20px;padding:16px;border:1px solid var(--border);border-radius:10px;background:var(--panel);max-width:640px;">
        <h2 style="margin:0 0 12px;font-size:15px;">发送新消息</h2>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
            <select class="admin-filter" data-testid="admin-msg-target" aria-label="发送方式">
              <option value="all"${initialUserId ? '' : ' selected'}>全体用户</option>
              <option value="user"${initialUserId ? ' selected' : ''}>指定用户</option>
            </select>
            <select class="admin-filter" data-testid="admin-msg-user" aria-label="选择接收用户" ${initialUserId ? '' : 'hidden'} style="min-width:260px;">
              <option value="">加载用户列表中…</option>
            </select>
          </div>
          <input type="text" class="admin-search" data-testid="admin-msg-title" placeholder="消息标题（必填）" maxlength="120" />
          <textarea class="admin-search" data-testid="admin-msg-body" rows="4" placeholder="消息正文（必填）" maxlength="4000"></textarea>
          <div style="display:flex;gap:10px;align-items:center;">
            <button type="button" class="admin-button" data-testid="admin-msg-send">确认发送</button>
            <span class="admin-status" data-testid="admin-msg-status" role="status"></span>
          </div>
        </div>
      </div>
      <h2 style="margin:0 0 10px;font-size:15px;">发送记录</h2>
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr><th>发送时间</th><th>接收对象</th><th>送达人数</th><th>标题</th><th>正文</th></tr>
          </thead>
          <tbody data-testid="admin-msg-history"><tr><td colspan="5">加载中…</td></tr></tbody>
        </table>
      </div>
    </section>`;

  const targetEl = host.querySelector<HTMLSelectElement>('[data-testid="admin-msg-target"]')!;
  const userEl = host.querySelector<HTMLSelectElement>('[data-testid="admin-msg-user"]')!;
  const titleEl = host.querySelector<HTMLInputElement>('[data-testid="admin-msg-title"]')!;
  const bodyEl = host.querySelector<HTMLTextAreaElement>('[data-testid="admin-msg-body"]')!;
  const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="admin-msg-send"]')!;
  const statusEl = host.querySelector<HTMLElement>('[data-testid="admin-msg-status"]')!;
  const historyEl = host.querySelector<HTMLElement>('[data-testid="admin-msg-history"]')!;

  const setStatus = (message: string, tone: 'ok' | 'error' | 'info' = 'info'): void => {
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
  };

  targetEl.addEventListener('change', () => {
    userEl.hidden = targetEl.value !== 'user';
  });

  const loadUsers = async (): Promise<void> => {
    try {
      const data = await client.get<{ items: AdminUserOption[] }>('/api/admin/users?limit=100');
      if (disposed) return;
      userEl.innerHTML = data.items
        .map((u) => `<option value="${escapeHtml(u.id)}"${u.id === initialUserId ? ' selected' : ''}>${escapeHtml(u.name || u.email)} (${escapeHtml(u.email)})</option>`)
        .join('');
    } catch {
      if (!disposed) userEl.innerHTML = '<option value="">无法加载用户列表</option>';
    }
  };

  const loadHistory = async (): Promise<void> => {
    try {
      const data = await client.get<{ items: AdminMessageRecord[] }>('/api/admin/messages');
      if (disposed) return;
      if (!data.items.length) {
        historyEl.innerHTML = '<tr><td colspan="5">暂无发送记录</td></tr>';
        return;
      }
      historyEl.innerHTML = data.items
        .map((item) => {
          const recipient = item.target === 'all'
            ? '全体用户'
            : `${escapeHtml(item.recipientName || item.recipientEmail || item.recipientUserId || '指定用户')}${item.recipientEmail ? ` (${escapeHtml(item.recipientEmail)})` : ''}`;
          return `
            <tr>
              <td>${fmt(item.createdAt)}</td>
              <td>${recipient}</td>
              <td>${item.sentCount} 人</td>
              <td><strong>${escapeHtml(item.title)}</strong></td>
              <td style="max-width:360px;white-space:pre-wrap;word-break:break-word;">${escapeHtml(item.body)}</td>
            </tr>`;
        })
        .join('');
    } catch (error) {
      if (disposed) return;
      if (error instanceof SessionError && error.status === 403) {
        host.innerHTML =
          '<section class="admin-page" data-testid="admin-denied"><h1>无权访问</h1><p class="admin-page__hint">后台管理仅限管理员账号；请用管理员登录后再打开本页。</p></section>';
        return;
      }
      historyEl.innerHTML = '<tr><td colspan="5">发送记录加载失败</td></tr>';
    }
  };

  sendBtn.addEventListener('click', () => {
    const target = targetEl.value === 'user' ? 'user' : 'all';
    const userId = target === 'user' ? userEl.value : undefined;
    const title = titleEl.value.trim();
    const body = bodyEl.value.trim();
    if (target === 'user' && !userId) {
      setStatus('请选择接收用户', 'error');
      return;
    }
    if (!title || !body) {
      setStatus('请填写消息标题和正文', 'error');
      return;
    }
    sendBtn.disabled = true;
    setStatus('正在发送…');
    void (async () => {
      try {
        const res = await client.post<{ ok: boolean; sentCount: number }>('/api/admin/users/messages', {
          target,
          ...(userId ? { userId } : {}),
          title,
          body,
        });
        titleEl.value = '';
        bodyEl.value = '';
        setStatus(`发送成功（已送达 ${res.sentCount} 位用户）`, 'ok');
        await loadHistory();
      } catch (error) {
        setStatus(error instanceof Error ? error.message : '发送失败', 'error');
      } finally {
        sendBtn.disabled = false;
      }
    })();
  });

  void loadUsers();
  void loadHistory();
  return () => {
    disposed = true;
  };
}
