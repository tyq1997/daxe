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

const ACCOUNTS_CACHE_STORAGE_KEY = 'daxe.chat-accounts.cache.v1';
const TURN_REFRESH_THROTTLE_MS = 60_000;
const EMPTY_RETRY_COOLDOWN_MS = 30_000;

type CachedAccountEntry = { profiles: ChatAccount[]; partial?: boolean; fetchedAt: number };
const memoryAccountsCache = new Map<string, CachedAccountEntry>();
let storageCacheHydrated = false;

function hydrateAccountsCache(): void {
  if (storageCacheHydrated) return;
  storageCacheHydrated = true;
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(ACCOUNTS_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, CachedAccountEntry>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [k, v] of Object.entries(parsed)) {
      if (v && Array.isArray(v.profiles) && typeof v.fetchedAt === 'number') {
        memoryAccountsCache.set(k, v);
      }
    }
  } catch {
    /* ignore corrupt cache */
  }
}

function writeAccountsCache(key: string, entry: CachedAccountEntry): void {
  hydrateAccountsCache();
  memoryAccountsCache.set(key, entry);
  if (entry.partial) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const obj: Record<string, CachedAccountEntry> = {};
    for (const [k, v] of memoryAccountsCache.entries()) {
      if (!v.partial) obj[k] = v;
    }
    localStorage.setItem(ACCOUNTS_CACHE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    /* ignore storage quota errors */
  }
}

function readAccountsCache(key: string): CachedAccountEntry | undefined {
  hydrateAccountsCache();
  return memoryAccountsCache.get(key);
}

function formatCheckedTime(checkedAt?: string): string {
  if (!checkedAt) return '';
  const ts = Date.parse(checkedAt);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function useChatAccounts(agentId: string, scope: AccountScope | undefined,
  teamId: string | null, _sessionId: string | null | undefined, preferred: string, checkSystemLogin = false) {
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const key = JSON.stringify([teamId, agentId, scope]);
  const target = scope === 'local' ? preferred : '';
  const [snapshot, setSnapshot] = useState<AccountResult & { key: string; preferred?: string; failed?: boolean; fetchedAt?: number } | undefined>(() => {
    if (!scope || !agentId) return undefined;
    const cached = readAccountsCache(key);
    if (!cached) return undefined;
    return { key, preferred: target, profiles: cached.profiles, ...(cached.partial ? { partial: true } : {}), fetchedAt: cached.fetchedAt };
  });
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef<AbortController | null>(null);
  const lastTurnRefreshAt = useRef<number>(0);

  // Sync local state immediately when key changes so we never flash another agent's cached accounts.
  useEffect(() => {
    if (!scope || !agentId) {
      setSnapshot(undefined);
      return;
    }
    const cached = readAccountsCache(key);
    if (cached) {
      setSnapshot({
        key,
        preferred: target,
        profiles: cached.profiles,
        ...(cached.partial ? { partial: true } : {}),
        fetchedAt: cached.fetchedAt,
      });
    } else {
      setSnapshot(undefined);
    }
  }, [agentId, key, scope, target]);

  const refresh = useCallback(async (force = false, initial = false) => {
    if (!scope || !agentId || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    const get = (query: Record<string, string>) =>
      api.get<AccountResult>('/api/chat/native/' + encodeURIComponent(agentId) + '/accounts', {
        signal: controller.signal, headers: agentTeamHeaders(teamId), query, timeoutMs: 25_000, retries: 0,
      });
    try {
      const result = await get(force ? { refresh: '1' } : initial && scope === 'local' ? { preview: '1', preferred: target } : {});
      if (controller.signal.aborted) return;
      const nowMs = Date.now();
      if (result.partial) {
        setSnapshot({ key, preferred: target, ...result, fetchedAt: nowMs });
        // Keep the verified selection usable if fetching the other profiles times out.
        const full = await get({}).catch(() => undefined);
        if (full && !controller.signal.aborted) {
          writeAccountsCache(key, { profiles: full.profiles, fetchedAt: Date.now() });
          setSnapshot({ key, preferred: target, profiles: full.profiles, fetchedAt: Date.now() });
        }
      } else {
        writeAccountsCache(key, { profiles: result.profiles, fetchedAt: nowMs });
        setSnapshot({ key, preferred: target, profiles: result.profiles, fetchedAt: nowMs });
      }
    } catch {
      if (!controller.signal.aborted) {
        const cached = readAccountsCache(key);
        if (cached && cached.profiles.length > 0) {
          // 保留上次有效缓存，避免瞬时网络/限流错误清空账号并锁死发送按钮。
          setSnapshot({ key, preferred: target, profiles: cached.profiles, fetchedAt: cached.fetchedAt });
        } else {
          setSnapshot({ key, preferred: target, profiles: [], failed: true });
        }
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setRefreshing(false);
      }
    }
  }, [agentId, api, key, scope, teamId, target]);

  useEffect(() => {
    if (!scope || !agentId) return;
    // 缓存优先：已有缓存时不再在挂载、切换会话或聚焦时频繁请求后端。
    const cached = readAccountsCache(key);
    const shouldFetch =
      !cached ||
      (cached.profiles.length === 0 && Date.now() - cached.fetchedAt > EMPTY_RETRY_COOLDOWN_MS) ||
      (checkSystemLogin && cached.profiles.length > 0 && cached.profiles.every((p) => p.usage.activeInSystem === undefined));
    if (shouldFetch) {
      void refresh(false, true);
    }

    const onDirty = (event: Event) => {
      const detail = (event as CustomEvent<{ agentId?: string; reason?: string }>).detail;
      if (detail?.agentId && detail.agentId !== agentId) return;
      const reason = detail?.reason ?? 'manual';
      if (reason === 'manual' || reason === 'account-change' || reason === 'quota-error') {
        lastTurnRefreshAt.current = Date.now();
        void refresh(true);
        return;
      }
      if (reason === 'turn-complete') {
        const nowMs = Date.now();
        if (nowMs - lastTurnRefreshAt.current < TURN_REFRESH_THROTTLE_MS) return;
        lastTurnRefreshAt.current = nowMs;
        void refresh(true);
      }
    };
    window.addEventListener('daex:account-usage-dirty', onDirty);
    return () => {
      window.removeEventListener('daex:account-usage-dirty', onDirty);
      request.current?.abort();
      request.current = null;
    };
  }, [scope, agentId, key, checkSystemLogin, refresh]);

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
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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

  const updatePopoverPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') {
      setPopoverPos(null);
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setPopoverPos(null);
      return;
    }
    const popoverWidth = Math.min(280, Math.max(220, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - popoverWidth - 12));
    const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 180));
    setPopoverPos({ top, left });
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
    updatePopoverPosition();
    setOpen(true);
    setNow(Date.now());
  };

  const handleLeave = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), 180);
  };

  return (
    <div
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', maxWidth: '100%', minWidth: 0 }}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          updatePopoverPosition();
          setOpen((v) => !v);
        }}
        title={`当前账号：${current.label}${primaryRem !== undefined ? `（${windowLabel} 剩余 ${primaryRem}%）` : ''} · 悬浮查看额度`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 26,
          minHeight: 0,
          maxWidth: '100%',
          minWidth: 0,
          padding: '0 8px',
          borderRadius: 7,
          border: '1px solid var(--border, #e2e8f0)',
          background: 'var(--surface-subtle, rgba(148, 163, 184, 0.08))',
          color: 'var(--text-primary, #0f172a)',
          fontSize: 11.5,
          lineHeight: 1,
          cursor: disabled ? 'not-allowed' : 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <span style={{ width: 7, height: 7, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 108, minWidth: 0 }}>{current.label}</span>
        {primaryRem === undefined && accounts.scope === 'remote' && (
          <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>{currentUsage?.planType === 'API Key' ? '按量计费' : '额度待更新'}</span>
        )}
        {primaryRem !== undefined && (
          <span style={{ color: 'var(--text-muted, #64748b)', fontSize: 11, flexShrink: 0 }}>{!currentUsage?.primary && '周 '}{primaryRem}%</span>
        )}
        <span style={{ fontSize: 10, opacity: 0.65, flexShrink: 0 }}>▾</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="当前会话账号与额度"
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          style={{
            position: popoverPos ? 'fixed' : 'absolute',
            top: popoverPos ? popoverPos.top : 'calc(100% + 6px)',
            left: popoverPos ? popoverPos.left : 0,
            zIndex: 2000,
            width: 276,
            maxWidth: 'calc(100vw - 16px)',
            maxHeight: 'calc(100vh - 24px)',
            overflowY: 'auto',
            padding: 12,
            borderRadius: 10,
            background: 'var(--surface, var(--panel, #ffffff))',
            color: 'var(--text-primary, var(--text, #0f172a))',
            border: '1px solid var(--border, #e2e8f0)',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.18)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <strong style={{ fontSize: 12.5 }}>{current.label} · 额度缓存</strong>
              {currentUsage?.checkedAt && (
                <span style={{ fontSize: 10.5, color: 'var(--text-muted, #64748b)' }}>
                  更新于 {formatCheckedTime(currentUsage.checkedAt)}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={refreshing}
              title="手动刷新额度"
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
