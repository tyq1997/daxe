import { agentTeamHeaders } from '../agents/team-auth.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createApiClient, toast } from '../../lib/api.ts';
import {
  listAccountProfiles,
  listAccountProfilesUsage,
  type ProfileUsageSnapshot,
} from '../accounts/api.ts';
import { sortProfilesByPriority, type AccountProfile } from '../accounts/model.ts';
import { ProfileQuotaBars } from '../accounts/ProfileQuotaBars.tsx';

type ChatProfile = Pick<AccountProfile, 'id' | 'label' | 'state'>;
type AccountScope = 'local' | 'remote';
type ChatAccount = ChatProfile & { usage: ProfileUsageSnapshot };

type AccountResult = { profiles: ChatAccount[]; partial?: boolean };

export function useChatAccounts(agentId: string, scope: AccountScope | undefined,
  teamId: string | null, sessionId: string | null | undefined, preferred: string, checkSystemLogin = false) {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const key = JSON.stringify([teamId, agentId, scope, checkSystemLogin ? sessionId : null]);
  const target = scope === 'local' ? preferred : '';
  const [snapshot, setSnapshot] = useState<AccountResult & { key: string; preferred?: string; failed?: boolean }>();
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async (force = false, initial = false) => {
    if (!scope || !agentId || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    const get = (query: Record<string, string>) =>
      api.get<AccountResult>('/api/chat/native/' + encodeURIComponent(agentId) + '/accounts', {
        signal: controller.signal, headers: agentTeamHeaders(teamId), query, timeoutMs: 25_000,
      });
    try {
      const result = await get(force ? { refresh: '1' } : initial && scope === 'local' ? { preview: '1', preferred: target } : {});
      if (controller.signal.aborted) return;
      if (result.partial) {
        setSnapshot({ key, preferred: target, ...result });
        // Keep the verified selection usable if fetching the other profiles times out.
        const full = await get({}).catch(() => undefined);
        if (full && !controller.signal.aborted) setSnapshot({ key, preferred: target, profiles: full.profiles });
      } else setSnapshot({ key, preferred: target, profiles: result.profiles });
    } catch {
      if (!controller.signal.aborted) setSnapshot({ key, preferred: target, profiles: [], failed: true });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setRefreshing(false);
      }
    }
  }, [agentId, api, key, scope, teamId, target]);
  useEffect(() => {
    if (!scope) return;
    const update = () => { if (!document.hidden) void refresh(); };
    void refresh(false, true);
    const timer = setInterval(update, scope === 'remote' ? 5_000 : 30_000);
    window.addEventListener('focus', update);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', update);
      request.current?.abort();
      request.current = null;
    };
  }, [scope, refresh, sessionId]);
  // A cached pool is reusable across threads only if it contains the requested
  // profile. An incomplete pool must not select the previous profile by default.
  const current = snapshot?.key === key && (snapshot.preferred === target ||
    (!snapshot.partial && (!target || snapshot.profiles.some((p) => p.id === target)))) ? snapshot : undefined;
  return { scope, profiles: current?.profiles ?? [], failed: current?.failed, loading: !current, refreshing, refresh };
}

export interface ChatAccountBadgeProps {
  accounts: ReturnType<typeof useChatAccounts>;
  agentId: string;
  selectedProfileId: string;
  onSelectProfile(profileId: string): void;
  managedLogin?: boolean;
  disabled?: boolean;
}

export function ChatAccountBadge({
  accounts,
  agentId,
  selectedProfileId,
  onSelectProfile,
  managedLogin = false,
  disabled = false,
}: ChatAccountBadgeProps): ReactElement | null {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [localProfiles, setProfiles] = useState<AccountProfile[]>([]);
  const [localUsage, setUsageMap] = useState<Record<string, ProfileUsageSnapshot>>({});
  const [open, setOpen] = useState(false);
  const [localRefreshing, setRefreshing] = useState(false);
  const refreshing = accounts.scope ? accounts.refreshing : localRefreshing;
  const profiles: ChatProfile[] = accounts.scope ? accounts.profiles : localProfiles;
  const usageMap = accounts.scope ? Object.fromEntries(accounts.profiles.map((p) => [p.id, p.usage])) : localUsage;
  const [now, setNow] = useState(() => Date.now());
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const legacyRequest = useRef(0);
  const onSelectRef = useRef(onSelectProfile);
  onSelectRef.current = onSelectProfile;

  const loadProfiles = useCallback(async (forceRefresh = false) => {
    if (!agentId) return;
    const ticket = ++legacyRequest.current;
    if (forceRefresh) setRefreshing(true);
    try {
      const [items, usage] = await Promise.all([
        listAccountProfiles(api, { agentId }),
        listAccountProfilesUsage(api, { agentId, refresh: forceRefresh }),
      ]);
      if (legacyRequest.current !== ticket) return;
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
      if (forceRefresh && legacyRequest.current === ticket) setRefreshing(false);
    }
  }, [agentId, api, selectedProfileId]);

  useEffect(() => {
    if (!accounts.scope) void loadProfiles(false);
    return () => { legacyRequest.current++; };
  }, [agentId, accounts.scope]);

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);

  if (!profiles.length || (managedLogin && !selectedProfileId)) return null;

  const current = profiles.find((p) => p.id === selectedProfileId) ?? profiles[0]!;
  const currentUsage = usageMap[current.id];
  const primaryRem = currentUsage?.primary?.remainingPercent ?? currentUsage?.secondary?.remainingPercent;
  const windowLabel = currentUsage?.primary ? '5h' : '周';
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
        title={`当前账号：${current.label}${primaryRem !== undefined ? `（${windowLabel} 剩余 ${primaryRem}%）` : ''} · 悬浮查看额度`}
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
        {primaryRem === undefined && accounts.scope === 'remote' && (
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{currentUsage?.planType === 'API Key' ? '按量计费' : '额度待更新'}</span>
        )}
        {primaryRem !== undefined && (
          <span style={{ color: 'var(--text-muted, #64748b)', fontSize: 11 }}>{!currentUsage?.primary && '周 '}{primaryRem}%</span>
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
                void (accounts.scope ? accounts.refresh(true) : loadProfiles(true));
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
              <span style={{ fontSize: 11, color: 'var(--text-muted, #64748b)' }}>{managedLogin ? 'AntiGravity 账号' : '切换当前会话账号'}</span>
              {profiles.map((profile) => {
                const isSelected = profile.id === current.id;
                const pUsage = usageMap[profile.id];
                const rem = pUsage?.primary?.remainingPercent;
                if (managedLogin) return (
                  <div key={profile.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
                    <span>{profile.label}</span>
                    {isSelected ? <span>当前登录</span> : (
                      <a className="chat-account-notice__login" onClick={() => setOpen(false)}
                        href={'#/account-usage?agentId=' + encodeURIComponent(agentId) + '&profileId=' + encodeURIComponent(profile.id)}>
                        切换到此账号
                      </a>
                    )}
                  </div>
                );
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
