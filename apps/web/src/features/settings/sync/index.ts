/**
 * `/settings/sync` 云端同步状态面板（TAN-11178）。
 *
 * 同步主循环在桌面内置服务后台运行：这里不再有「预览首次导入 → 确认导入」的阻塞流，
 * 也不读取/写入 `localStorage['daex.token']` 直连云端。页面只做三件事：
 * 1. 展示自动同步状态（运行中 / 已同步 / 待推送 / 最近同步 / 需重登）；
 * 2. 手动「立即同步」与失败重试；
 * 3. 仅在冲突发生时展示裁决入口。
 */
import {
  autoSyncStateLabel,
  createAutoSyncApi,
  formatSyncTime,
  type AutoSyncApi,
  type AutoSyncConflict,
  type AutoSyncStatus,
} from '../../../lib/sync/auto-sync.ts';
import { createSessionApiClient } from '../../auth/session.ts';

export interface SyncSettingsOptions {
  /** 测试注入；缺省走登录会话客户端（Bearer，不依赖 daex.token）。 */
  api?: AutoSyncApi;
  /** 状态轮询间隔，默认 3 秒。 */
  pollMs?: number;
  now?: () => number;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function previewValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 160)}…` : value;
  try {
    const text = JSON.stringify(value);
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  } catch {
    return String(value);
  }
}

function defaultApi(): AutoSyncApi {
  return createAutoSyncApi(createSessionApiClient());
}

export function mountSyncSettings(
  root: HTMLElement,
  options: SyncSettingsOptions = {},
): { unmount(): void; refresh(): Promise<void> } {
  const api = options.api ?? defaultApi();
  const now = options.now ?? (() => Date.now());
  const pollMs = Math.max(200, options.pollMs ?? 3_000);
  let status: AutoSyncStatus | null = null;
  let conflicts: AutoSyncConflict[] = [];
  let busy = false;
  let message = '';
  let messageKind: 'ok' | 'error' = 'ok';
  let disposed = false;

  const say = (text: string, kind: 'ok' | 'error' = 'ok'): void => {
    message = text;
    messageKind = kind;
  };

  const render = (): void => {
    if (disposed) return;
    if (!status) {
      root.innerHTML = `
        <section class="sync-settings" data-testid="sync-settings">
          <header><h2>云端同步</h2></header>
          <p class="muted" data-testid="sync-loading">正在读取桌面后台同步状态…</p>
        </section>`;
      return;
    }
    const open = conflicts.filter((item) => item.status === 'open');
    root.innerHTML = `
      <section class="sync-settings" data-testid="sync-settings">
        <header class="sync-header">
          <div>
            <h2>云端同步</h2>
            <p class="muted">电脑后台自动同步：不需要打开本页，也不用手动导入。手机和电脑共用同一账号。</p>
          </div>
          <div class="sync-status-line">
            <span data-testid="sync-status">状态：${escapeHtml(autoSyncStateLabel(status))}</span>
            <button type="button" class="secondary" data-sync-now data-testid="sync-now" ${busy || !status.enabled ? 'disabled' : ''}>立即同步</button>
            <button type="button" class="secondary" data-sync-retry data-testid="sync-retry" ${busy || !status.enabled ? 'disabled' : ''}>失败重试</button>
          </div>
        </header>
        ${
          message
            ? `<p class="${messageKind === 'error' ? 'hint-error' : 'hint-ok'}" role="${messageKind === 'error' ? 'alert' : 'status'}" data-testid="sync-message">${escapeHtml(message)}</p>`
            : ''
        }
        ${
          status.reauthRequired || status.state === 'reauth'
            ? `<p class="hint-error" role="alert" data-testid="sync-reauth">云端登录已失效，请重新登录后自动恢复同步（不会丢失本地数据）。<a href="#/login" style="margin-left:8px;text-decoration:underline;color:inherit">前往重新登录</a></p>`
            : ''
        }
        ${
          status.lastError && !status.reauthRequired
            ? `<p class="hint-error" role="alert" data-testid="sync-error">${escapeHtml(status.lastError)}</p>`
            : ''
        }
        <section class="sync-section sync-stats" data-testid="sync-stats">
          <div><span class="muted">已同步</span><strong data-testid="sync-synced">${status.synced}</strong></div>
          <div><span class="muted">待推送</span><strong data-testid="sync-pending">${status.pending}</strong></div>
          <div><span class="muted">已拉取</span><strong data-testid="sync-pulled">${status.pulled}</strong></div>
          <div><span class="muted">最近同步</span><strong data-testid="sync-last-sync">${escapeHtml(formatSyncTime(status.lastSyncAt, now()))}</strong></div>
          <div><span class="muted">冲突</span><strong data-testid="sync-conflict-count">${open.length}</strong></div>
        </section>
        ${
          status.teams.length > 0
            ? `<p class="muted" data-testid="sync-teams">${status.teams
                .map((team) => `${escapeHtml(team.name)}（${escapeHtml(team.key)}）`)
                .join(' · ')}</p>`
            : '<p class="muted" data-testid="sync-teams">尚未对齐团队；登录云端账号后会自动建立。</p>'
        }
        ${
          open.length > 0
            ? `<section class="sync-section" data-testid="sync-conflicts">
                 <h3>冲突裁决</h3>
                 <p class="muted">只有本地待推送修改和云端更新撞在同一字段时才出现；未裁决前不会自动覆盖任何一方。</p>
                 <table class="sync-table" data-testid="sync-conflict-table">
                   <thead><tr><th>实体</th><th>字段</th><th>本地</th><th>云端</th><th></th></tr></thead>
                   <tbody>
                     ${open
                       .map(
                         (conflict) => `
                       <tr data-testid="sync-conflict-row" data-conflict-id="${escapeHtml(conflict.id)}">
                         <td>${escapeHtml(conflict.entityType)} · ${escapeHtml(conflict.entityId)}</td>
                         <td>${escapeHtml(conflict.field === '*' ? '整条记录' : conflict.field)}</td>
                         <td>${escapeHtml(previewValue(conflict.localValue))}</td>
                         <td>${escapeHtml(previewValue(conflict.remoteValue))}</td>
                         <td>
                           <button type="button" class="secondary" data-conflict-local="${escapeHtml(conflict.id)}" ${busy ? 'disabled' : ''}>保留本地</button>
                           <button type="button" class="secondary" data-conflict-remote="${escapeHtml(conflict.id)}" ${busy ? 'disabled' : ''}>采用云端</button>
                         </td>
                       </tr>`,
                       )
                       .join('')}
                   </tbody>
                 </table>
               </section>`
            : `<section class="sync-section" data-testid="sync-no-conflicts"><p class="muted">没有冲突。后台会持续自动同步，无需操作。</p></section>`
        }
      </section>`;
  };

  const load = async (): Promise<void> => {
    const [nextStatus, nextConflicts] = await Promise.all([api.status(), api.conflicts()]);
    if (disposed) return;
    status = nextStatus;
    conflicts = nextConflicts;
  };

  const refresh = async (): Promise<void> => {
    try {
      await load();
    } catch (error) {
      say(error instanceof Error ? error.message : '无法读取同步状态', 'error');
    }
    render();
  };

  const run = async (task: () => Promise<void>): Promise<void> => {
    if (busy) return;
    busy = true;
    render();
    try {
      await task();
    } catch (error) {
      say(error instanceof Error ? error.message : '操作失败', 'error');
    } finally {
      busy = false;
      await refresh();
    }
  };

  const onClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('[data-sync-now]')) {
      void run(async () => {
        status = await api.syncNow();
        conflicts = await api.conflicts();
        say('已触发同步');
      });
      return;
    }
    if (target.closest('[data-sync-retry]')) {
      void run(async () => {
        status = await api.retry();
        say('已重置失败退避，正在重试');
      });
      return;
    }
    const localId = target.getAttribute('data-conflict-local');
    if (localId) {
      void run(async () => {
        await api.resolve(localId, 'local');
        say('已保留本地修改');
      });
      return;
    }
    const remoteId = target.getAttribute('data-conflict-remote');
    if (remoteId) {
      void run(async () => {
        await api.resolve(remoteId, 'cloud');
        say('已采用云端修改');
      });
    }
  };

  root.addEventListener('click', onClick);
  const timer = setInterval(() => {
    void refresh();
  }, pollMs);
  render();
  void refresh();

  return {
    unmount: () => {
      disposed = true;
      clearInterval(timer);
      root.removeEventListener('click', onClick);
    },
    refresh,
  };
}
