import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createApiClient, toast } from '../../lib/api.ts';
import {
  listAccountProfiles,
  listAccountProfilesUsage,
  type ProfileUsageSnapshot,
} from '../accounts/api.ts';
import { sortProfilesByPriority, type AccountProfile } from '../accounts/model.ts';
import { ProfileQuotaBars } from '../accounts/ProfileQuotaBars.tsx';

export interface ChatAccountBadgeProps {
  agentId: string;
  selectedProfileId: string;
  onSelectProfile(profileId: string): void;
  disabled?: boolean;
}

export function ChatAccountBadge({
  agentId,
  selectedProfileId,
  onSelectProfile,
  disabled = false,
}: ChatAccountBadgeProps): ReactElement | null {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [profiles, setProfiles] = useState<AccountProfile[]>([]);
  const [usageMap, setUsageMap] = useState<Record<string, ProfileUsageSnapshot>>({});
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSelectRef = useRef(onSelectProfile);
  onSelectRef.current = onSelectProfile;

  const loadProfiles = useCallback(async (forceRefresh = false) => {
    if (!agentId) return;
    if (forceRefresh) setRefreshing(true);
    try {
      const [items, usage] = await Promise.all([
        listAccountProfiles(api, { agentId }),
        listAccountProfilesUsage(api, { agentId, refresh: forceRefresh }),
      ]);
      const enabled = sortProfilesByPriority(items).filter((p) => p.enabled);
      setProfiles(enabled);
      setUsageMap(usage);
      setNow(Date.now());
      if (enabled.length > 0 && (!selectedProfileId || !enabled.some((p) => p.id === selectedProfileId))) {
        onSelectRef.current(enabled[0]!.id);
      }
    } catch {
      /* ignore when agent has no account pool */
    } finally {
      if (forceRefresh) setRefreshing(false);
    }
  }, [agentId, api, selectedProfileId]);

  useEffect(() => {
    void loadProfiles(false);
  }, [agentId]);

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);

  if (!profiles.length) return null;

  const current = profiles.find((p) => p.id === selectedProfileId) ?? profiles[0]!;
  const currentUsage = usageMap[current.id];
  const primaryRem = currentUsage?.primary?.remainingPercent;
  const dotColor =
    current.state === 'circuit_open'
      ? '#dc2626'
      : current.state === 'cooling' || currentUsage?.loggedIn === false
        ? '#d97706'
        : primaryRem !== undefined && primaryRem <= 15
          ? '#dc2626'
          : '#16a34a';

  const handleEnter = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setOpen(true);
    setNow(Date.now());
  };

  const handleLeave = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), 180);
  };

  return (
    <div
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={`当前账号：${current.label}${primaryRem !== undefined ? `（5h 剩余 ${primaryRem}%）` : ''} · 悬浮查看额度 / 点击切换`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 26,
          padding: '0 8px',
          borderRadius: 7,
          border: '1px solid var(--border, #e2e8f0)',
          background: 'var(--surface-subtle, rgba(148, 163, 184, 0.08))',
          color: 'var(--text-primary, #0f172a)',
          fontSize: 12,
          cursor: disabled ? 'not-allowed' : 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <span style={{ width: 7, height: 7, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
        <span>{current.label}</span>
        {primaryRem !== undefined && (
          <span style={{ color: 'var(--text-muted, #64748b)', fontSize: 11 }}>{primaryRem}%</span>
        )}
        <span style={{ fontSize: 10, opacity: 0.65 }}>▾</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="当前会话账号与额度"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            zIndex: 1200,
            minWidth: 270,
            padding: 12,
            borderRadius: 10,
            background: 'var(--surface, #ffffff)',
            color: 'var(--text-primary, #0f172a)',
            border: '1px solid var(--border, #e2e8f0)',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.16)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ fontSize: 12.5 }}>{current.label} · 实时额度</strong>
            <button
              type="button"
              disabled={refreshing}
              title="刷新实时额度"
              aria-label="刷新实时额度"
              onClick={(e) => {
                e.stopPropagation();
                void loadProfiles(true);
              }}
              style={{
                border: '1px solid var(--border, #e2e8f0)',
                background: 'transparent',
                borderRadius: 6,
                width: 24,
                height: 24,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: refreshing ? 'wait' : 'pointer',
                fontSize: 13,
                color: 'var(--text-secondary, #475569)',
              }}
            >
              {refreshing ? '…' : '↻'}
            </button>
          </div>

          <ProfileQuotaBars usage={currentUsage} now={now} compact />

          {profiles.length > 1 && (
            <div style={{ borderTop: '1px solid var(--border, #e2e8f0)', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 11, color: 'var(--text-muted, #64748b)' }}>切换当前会话账号</span>
              {profiles.map((profile) => {
                const isSelected = profile.id === current.id;
                const pUsage = usageMap[profile.id];
                const rem = pUsage?.primary?.remainingPercent;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      onSelectProfile(profile.id);
                      setOpen(false);
                      toast(`已切换当前会话账号为 ${profile.label}`, 'info');
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 8px',
                      borderRadius: 6,
                      border: 'none',
                      background: isSelected ? 'rgba(59, 130, 246, 0.12)' : 'transparent',
                      color: 'inherit',
                      fontSize: 12,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    <span>
                      {isSelected ? '✓ ' : ''}
                      {profile.label}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted, #64748b)' }}>
                      {rem !== undefined ? `5h ${rem}%` : pUsage?.loggedIn === false ? '未登录' : '已登录'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
