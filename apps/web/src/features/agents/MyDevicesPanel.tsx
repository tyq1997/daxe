import { useCallback, useEffect, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';

export interface MyDeviceAgentSummary {
  id: string;
  name: string;
  adapterType: string;
  remotePlatform?: string | null;
  online: boolean;
}

export interface MyDeviceView {
  key: string;
  name: string;
  defaultName: string;
  customName: string | null;
  isLocal: boolean;
  host: string | null;
  platform: string | null;
  totalMiB: number | null;
  online: boolean;
  agents: MyDeviceAgentSummary[];
}

export interface MyDevicesPanelProps {
  client: ApiClient;
  refreshKey: number;
  onDevices?: (devices: MyDeviceView[]) => void;
}

function formatPlatform(platform: string | null): string {
  if (!platform) return '';
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

export function MyDevicesPanel({ client, refreshKey, onDevices }: MyDevicesPanelProps): JSX.Element | null {
  const [devices, setDevices] = useState<MyDeviceView[]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await client.get<{ items: MyDeviceView[] }>('/api/agents/my-devices');
      setDevices(res.items ?? []);
      onDevices?.(res.items ?? []);
      setError('');
    } catch {
      // Non-blocking: older server or offline state simply hides the panel.
    }
  }, [client, onDevices]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (!devices.length) return null;

  const startEdit = (device: MyDeviceView) => {
    setEditingKey(device.key);
    setDraftName(device.name);
    setError('');
  };

  const saveName = async (device: MyDeviceView) => {
    const next = draftName.trim();
    setSavingKey(device.key);
    setError('');
    try {
      await client.patch(`/api/agents/my-devices/${encodeURIComponent(device.key)}`, { name: next });
      setEditingKey(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '设备重命名失败');
    } finally {
      setSavingKey(null);
    }
  };

  return (
    <section
      className="my-devices-panel"
      data-testid="my-devices-panel"
      style={{
        marginBottom: 16,
        padding: '12px 14px',
        borderRadius: 12,
        border: '1px solid var(--border, #e2e8f0)',
        background: 'var(--surface, #ffffff)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>我的设备</h3>
          <span className="workbench-count">{devices.length}</span>
          <span style={{ fontSize: 12, color: 'var(--text-muted, #64748b)' }}>
            自动识别本机与远程智能体所在设备，支持自定义命名并在远程会话中按设备筛选
          </span>
        </div>
      </div>
      {error && (
        <p className="agents-error" role="alert" style={{ marginBottom: 8 }}>
          {error}
        </p>
      )}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
          gap: 10,
        }}
      >
        {devices.map((device) => {
          const isEditing = editingKey === device.key;
          const isSaving = savingKey === device.key;
          const memGb = device.totalMiB ? `${Math.round(device.totalMiB / 1024)} GB` : '';
          const osLabel = formatPlatform(device.platform);
          const metaParts = [
            device.isLocal ? '本机' : '远程设备',
            osLabel,
            memGb,
            device.host && device.host !== device.name ? device.host : '',
          ].filter(Boolean);

          return (
            <div
              key={device.key}
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid var(--border, #e2e8f0)',
                background: 'var(--surface-muted, #f8fafc)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                {isEditing ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                    <input
                      type="text"
                      value={draftName}
                      maxLength={64}
                      autoFocus
                      placeholder={device.defaultName}
                      onChange={(e) => setDraftName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void saveName(device);
                        } else if (e.key === 'Escape') {
                          setEditingKey(null);
                        }
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        padding: '3px 7px',
                        fontSize: 13,
                        borderRadius: 6,
                        border: '1px solid var(--border, #cbd5e1)',
                      }}
                    />
                    <button
                      type="button"
                      className="lw-primary"
                      disabled={isSaving}
                      onClick={() => void saveName(device)}
                      style={{ padding: '3px 8px', fontSize: 12 }}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className="lw-secondary"
                      disabled={isSaving}
                      onClick={() => setEditingKey(null)}
                      style={{ padding: '3px 8px', fontSize: 12 }}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span
                        title={device.online ? '在线' : '离线'}
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          flexShrink: 0,
                          background: device.online ? '#10b981' : '#94a3b8',
                        }}
                      />
                      <strong
                        style={{
                          fontSize: 13.5,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={device.name}
                      >
                        {device.name}
                      </strong>
                    </div>
                    <button
                      type="button"
                      className="lw-secondary"
                      onClick={() => startEdit(device)}
                      style={{ padding: '2px 8px', fontSize: 12, flexShrink: 0 }}
                    >
                      命名
                    </button>
                  </>
                )}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted, #64748b)' }}>
                {metaParts.join(' · ')}
              </div>
              {device.agents.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {device.agents.map((ag) => (
                    <span
                      key={ag.id}
                      style={{
                        fontSize: 11,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: ag.online ? 'rgba(16, 185, 129, 0.12)' : 'rgba(148, 163, 184, 0.16)',
                        color: ag.online ? '#047857' : 'var(--text-muted, #64748b)',
                      }}
                    >
                      {ag.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
