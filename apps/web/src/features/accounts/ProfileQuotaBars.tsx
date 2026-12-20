import type { ProfileQuotaWindow, ProfileUsageSnapshot } from './api.ts';
import { formatRemaining, remainingMs } from './model.ts';

function toneColor(remainingPercent: number): string {
  if (remainingPercent <= 15) return '#dc2626';
  if (remainingPercent <= 40) return '#d97706';
  return '#16a34a';
}

function formatResetCountdown(win: ProfileQuotaWindow, now: number): string {
  const ms = win.resetAt ? remainingMs(win.resetAt, now) : win.resetAfterSeconds !== null ? win.resetAfterSeconds * 1000 : null;
  if (ms === null) return '';
  if (ms <= 0) return '即将重置';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes >= 24 * 60) {
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`;
  }
  return `${formatRemaining(ms)}后重置`;
}

function QuotaRow({ win, now }: { win: ProfileQuotaWindow; now: number }): JSX.Element {
  const color = toneColor(win.remainingPercent);
  const resetText = formatResetCountdown(win, now);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 165 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, gap: 8 }}>
        <span style={{ color: 'var(--text-secondary, #52525b)', fontWeight: 500 }}>{win.label}</span>
        <span style={{ color, fontWeight: 600 }}>
          剩余 {win.remainingPercent}%
          {resetText ? <span style={{ color: 'var(--text-muted, #71717a)', fontWeight: 400 }}> · {resetText}</span> : null}
        </span>
      </div>
      <div
        style={{
          height: 5,
          borderRadius: 999,
          background: 'rgba(128,128,128,0.16)',
          overflow: 'hidden',
        }}
        role="progressbar"
        aria-label={win.label}
        aria-valuenow={win.remainingPercent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          style={{
            width: `${win.remainingPercent}%`,
            height: '100%',
            borderRadius: 999,
            background: color,
            transition: 'width 0.3s ease',
          }}
        />
      </div>
    </div>
  );
}

export function ProfileQuotaBars({
  usage,
  now,
  compact = false,
}: {
  usage?: ProfileUsageSnapshot;
  now: number;
  compact?: boolean;
}): JSX.Element {
  if (!usage) {
    return <span style={{ fontSize: 12, color: 'var(--text-muted, #71717a)' }}>额度检测中…</span>;
  }
  if (!usage.loggedIn) {
    return <span style={{ fontSize: 12, color: '#d97706' }}>未登录（请点击「打开网页登录」）</span>;
  }
  const hasWindows = Boolean(usage.primary || usage.secondary);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 6 : 8, marginTop: compact ? 6 : 0 }}>
      {(usage.planType || usage.accountEmail) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {usage.planType && (
            <span
              className="acct-badge"
              style={{ textTransform: 'capitalize', fontSize: 11 }}
            >
              {usage.planType}
            </span>
          )}
          {usage.accountEmail && (
            <span
              style={{
                fontSize: 11.5,
                color: 'var(--text-secondary, #52525b)',
                wordBreak: 'break-all',
              }}
              title={usage.accountEmail}
            >
              {usage.accountEmail}
            </span>
          )}
        </div>
      )}
      {usage.primary && <QuotaRow win={usage.primary} now={now} />}
      {usage.secondary && <QuotaRow win={usage.secondary} now={now} />}
      {hasWindows && usage.note && (
        <span style={{ fontSize: 11, color: 'var(--text-muted, #71717a)' }}>{usage.note}</span>
      )}
      {!hasWindows && (
        <span style={{ fontSize: 12, color: usage.error ? '#d97706' : 'var(--text-muted, #71717a)' }}>
          {usage.error || usage.note || '已登录'}
        </span>
      )}
    </div>
  );
}
