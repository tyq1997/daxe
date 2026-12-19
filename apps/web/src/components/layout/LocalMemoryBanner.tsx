import { useEffect, useState } from 'react';

export interface LocalMemoryInstallState {
  status: 'ready' | 'installing' | 'needs-reboot' | 'restart-required' | 'failed' | 'disabled';
  percent: number;
  message: string;
  error: string | null;
}

export interface LocalMemoryBridge {
  getLocalMemoryState?: () => Promise<LocalMemoryInstallState>;
  retryLocalMemoryInstall?: () => Promise<LocalMemoryInstallState>;
  restartAppForMemory?: () => Promise<void>;
  onLocalMemoryStatus?: (listener: (state: LocalMemoryInstallState) => void) => () => void;
}

export function LocalMemoryBanner({ bridge }: { bridge?: LocalMemoryBridge }): JSX.Element | null {
  const desktop = bridge ?? (typeof window !== 'undefined'
    ? (window as unknown as { daexDesktop?: LocalMemoryBridge }).daexDesktop
    : undefined);
  const [state, setState] = useState<LocalMemoryInstallState | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!desktop?.getLocalMemoryState) return;
    let active = true;
    void desktop.getLocalMemoryState().then((initial) => {
      if (active) setState(initial);
    }).catch(() => {});
    const unsubscribe = desktop.onLocalMemoryStatus?.((next) => {
      if (active) {
        setState(next);
        setDismissed(false);
      }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [desktop]);

  if (!state || state.status === 'ready' || state.status === 'disabled' || dismissed) return null;

  const retry = async () => {
    if (!desktop?.retryLocalMemoryInstall || busy) return;
    setBusy(true);
    try {
      setState(await desktop.retryLocalMemoryInstall());
    } finally {
      setBusy(false);
    }
  };

  const restart = async () => {
    if (!desktop?.restartAppForMemory || busy) return;
    setBusy(true);
    try {
      await desktop.restartAppForMemory();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="local-memory-banner"
      aria-live="polite"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '8px 16px',
        borderBottom: '1px solid var(--border)',
        background: 'var(--panel)',
        fontSize: 12,
      }}
    >
      <div style={{ display: 'grid', gap: 4, minWidth: 240, flex: '1 1 320px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong>本机记忆（Honcho）</strong>
          <span data-testid="local-memory-message">{state.message}</span>
          {state.status === 'installing' && (
            <span className="muted" data-testid="local-memory-percent">{state.percent}%</span>
          )}
        </div>
        {state.status === 'installing' && (
          <progress value={state.percent} max={100} style={{ width: '100%', maxWidth: 420, height: 6 }} />
        )}
        {state.error && (
          <small className="muted" data-testid="local-memory-error">{state.error}</small>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {(state.status === 'failed' || state.status === 'needs-reboot') && (
          <button
            type="button"
            className="lw-primary"
            disabled={busy}
            data-testid="local-memory-retry-btn"
            onClick={() => void retry()}
          >
            {busy ? '处理中…' : state.status === 'needs-reboot' ? '重启后点此继续' : '授权 / 断点续传重试'}
          </button>
        )}
        {state.status === 'restart-required' && (
          <button
            type="button"
            className="lw-primary"
            disabled={busy}
            data-testid="local-memory-restart-btn"
            onClick={() => void restart()}
          >
            立即重启启用记忆
          </button>
        )}
        {state.status !== 'installing' && (
          <button type="button" className="lw-secondary" onClick={() => setDismissed(true)}>
            暂时隐藏
          </button>
        )}
      </div>
    </section>
  );
}
