/** 设备管理面板（M8-1）：配对码、设备列表（在线/延迟/版本）、吊销。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { createVisibilityPoller } from '../../lib/visibility-poll.ts';
import {
  createDevicesApi,
  deviceLatencyLabel,
  deviceStatusLabel,
  type DeviceView,
  type DevicesApi,
} from './devices-api.ts';

export interface DevicesPanelProps {
  api?: DevicesApi;
  /** 轮询间隔，默认 5s。 */
  pollMs?: number;
}

export function DevicesPanel({ api, pollMs = 5_000 }: DevicesPanelProps): JSX.Element {
  const client = useMemo(() => api ?? createDevicesApi(), [api]);
  const [items, setItems] = useState<DeviceView[]>([]);
  const [tunnels, setTunnels] = useState(0);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [deviceName, setDeviceName] = useState('我的设备');
  const [publicKey, setPublicKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [paired, setPaired] = useState<{ token: string; name: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const body = await client.list();
      setItems(body.items);
      setTunnels(body.tunnels);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载设备失败');
    }
  }, [client]);

  useEffect(() => {
    if (!pollMs || pollMs <= 0) {
      void refresh();
      return;
    }
    const poller = createVisibilityPoller(refresh, { intervalMs: pollMs });
    poller.start();
    return () => poller.destroy();
  }, [refresh, pollMs]);

  const createPairing = async (): Promise<void> => {
    setBusy(true);
    try {
      setPairing(await client.createPairing());
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '生成配对码失败');
    } finally {
      setBusy(false);
    }
  };

  const pair = async (): Promise<void> => {
    if (!pairing) return;
    setBusy(true);
    try {
      const result = await client.pair({ code: pairing.code, name: deviceName, publicKey });
      setPaired({ token: result.token, name: result.device.name });
      setPairing(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '配对失败');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await client.revoke(id);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '吊销失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="devices-panel" data-testid="devices-panel">
      <header className="devices-panel__head">
        <h1>设备</h1>
        <span className="devices-panel__tunnels">隧道连接 {tunnels}</span>
        <button type="button" onClick={() => void refresh()} disabled={busy}>
          刷新
        </button>
      </header>
      {error && (
        <p className="devices-panel__error" role="alert">
          {error}
        </p>
      )}

      <div className="devices-panel__pairing">
        <button type="button" data-testid="create-pairing" onClick={() => void createPairing()} disabled={busy}>
          生成配对码
        </button>
        {pairing && (
          <div className="devices-panel__code" data-testid="pairing-code">
            <code>{pairing.code}</code>
            <small>5 分钟内有效，过期时间 {pairing.expiresAt}</small>
            <label>
              设备名称
              <input value={deviceName} onChange={(event) => setDeviceName(event.target.value)} />
            </label>
            <label>
              设备公钥
              <textarea
                value={publicKey}
                onChange={(event) => setPublicKey(event.target.value)}
                placeholder="粘贴设备生成的公钥"
              />
            </label>
            <button type="button" onClick={() => void pair()} disabled={busy || publicKey.trim().length < 32}>
              完成配对
            </button>
          </div>
        )}
        {paired && (
          <p className="devices-panel__token" data-testid="device-token">
            {paired.name} 已配对。设备 token（只显示一次）：<code>{paired.token}</code>
          </p>
        )}
      </div>

      {items.length === 0 ? (
        <p className="devices-panel__empty">还没有设备。生成配对码，在另一台设备上完成配对。</p>
      ) : (
        <table className="devices-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>状态</th>
              <th>延迟</th>
              <th>版本</th>
              <th>最后在线</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((device) => (
              <tr key={device.id} data-device-id={device.id} data-status={device.status}>
                <td>{device.name}</td>
                <td>
                  <span className={`device-status is-${device.status}`}>{deviceStatusLabel(device)}</span>
                </td>
                <td>{deviceLatencyLabel(device)}</td>
                <td>{device.version ?? '—'}</td>
                <td>{device.lastSeenAt?.replace('T', ' ').slice(0, 19) ?? '—'}</td>
                <td>
                  {device.status !== 'revoked' && (
                    <button type="button" disabled={busy} onClick={() => void revoke(device.id)}>
                      吊销
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
