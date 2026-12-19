/**
 * TAN-11178：桌面后台自动同步状态客户端。
 *
 * Web 不再直连云端、也不再要求用户「预览 → 确认导入」：同步循环在桌面内置服务里，
 * 浏览器只读取本机状态并处理冲突裁决。这里不读取、不写入 `localStorage['daex.token']`。
 */
import type { ApiClient } from '../api.ts';

export type AutoSyncState =
  'disabled' | 'idle' | 'syncing' | 'offline' | 'error' | 'conflict' | 'reauth';

export interface AutoSyncTeamStatus {
  localTeamId: string;
  cloudTeamId: string;
  name: string;
  key: string;
  pullCursor: number;
}

export interface AutoSyncStatus {
  enabled: boolean;
  running: boolean;
  state: AutoSyncState;
  synced: number;
  pending: number;
  pulled: number;
  conflicts: number;
  lastSyncAt: string | null;
  lastPullAt: string | null;
  lastPushAt: string | null;
  lastError: string | null;
  reauthRequired: boolean;
  retryCount: number;
  nextRetryAt: string | null;
  cursor: number;
  clientId: string;
  teams: AutoSyncTeamStatus[];
}

export interface AutoSyncConflict {
  id: string;
  teamId: string;
  entityType: string;
  entityId: string;
  cloudEntityId: string | null;
  field: string;
  localValue: unknown;
  remoteValue: unknown;
  remoteVersion: number;
  localSeq: number | null;
  remoteSeq: number | null;
  status: 'open' | 'local' | 'cloud' | 'dismissed';
  reason: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AutoSyncApi {
  status(): Promise<AutoSyncStatus>;
  syncNow(): Promise<AutoSyncStatus>;
  retry(): Promise<AutoSyncStatus>;
  conflicts(): Promise<AutoSyncConflict[]>;
  resolve(id: string, choice: 'local' | 'cloud'): Promise<AutoSyncConflict | null>;
}

function ensureStatus(body: { status?: AutoSyncStatus }): AutoSyncStatus {
  if (!body.status) throw new Error('同步状态响应缺少 status');
  return body.status;
}

export function createAutoSyncApi(client: ApiClient): AutoSyncApi {
  return {
    async status() {
      return ensureStatus(await client.get('/api/sync/status'));
    },
    async syncNow() {
      return ensureStatus(await client.post('/api/sync/now'));
    },
    async retry() {
      return ensureStatus(await client.post('/api/sync/retry'));
    },
    async conflicts() {
      const body = await client.get<{ items?: AutoSyncConflict[] }>('/api/sync/conflicts');
      return Array.isArray(body.items) ? body.items : [];
    },
    async resolve(id, choice) {
      const body = await client.post<{ conflict?: AutoSyncConflict | null }>(
        `/api/sync/conflicts/${encodeURIComponent(id)}/resolve`,
        { choice },
      );
      return body.conflict ?? null;
    },
  };
}

export function autoSyncStateLabel(status: AutoSyncStatus): string {
  if (!status.enabled) return '未启用';
  if (status.reauthRequired || status.state === 'reauth') return '需重新登录';
  switch (status.state) {
    case 'syncing':
      return '同步中';
    case 'offline':
      return '网络不可用';
    case 'error':
      return '同步异常';
    case 'conflict':
      return '有冲突待裁决';
    case 'disabled':
      return '未启用';
    default:
      return '自动同步中';
  }
}

export function formatSyncTime(value: string | null, now: number = Date.now()): string {
  if (!value) return '尚未同步';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '尚未同步';
  const seconds = Math.max(0, Math.round((now - parsed) / 1000));
  if (seconds < 5) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return new Date(parsed).toLocaleString();
}
