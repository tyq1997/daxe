import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient, toast, type ApiClient } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { useVisibilityInterval } from '../../lib/visibility-poll.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import {
  BILLING_TYPE_LABEL,
  SESSION_SHARE_MODE_LABEL,
  faultCodeLabel,
  formatRemaining,
  formatResetTime,
  loginGuide,
  nextPrimaryPriority,
  profileStatusLabel,
  remainingMs,
  sortProfilesByPriority,
  type AccountAgentRef,
  type AccountProfile,
} from '../accounts/model.ts';
import {
  activateAntigravityAccountProfile,
  createAccountProfile,
  deleteAccountProfile,
  deleteProfileSecret,
  launchProfileWebLogin,
  listAccountProfiles,
  listAccountProfilesUsage,
  listProfileSecrets,
  profileSecretMap,
  resetAccountProfile,
  saveAntigravityAccountSnapshot,
  setAccountProfileEnabled,
  storeProfileSecret,
  updateAccountProfile,
  type ProfileSecretView,
  type ProfileUsageSnapshot,
  type ProfileWebLoginResult,
} from '../accounts/api.ts';
import { ProfileQuotaBars } from '../accounts/ProfileQuotaBars.tsx';
import { ProfileForm, type ProfileFormSubmit } from '../accounts/ProfileForm.tsx';

export interface AccountPoolDrawerProps {
  agent: AccountAgentRef;
  teamId?: string | null;
  client?: ApiClient;
  /** 列表在打开抽屉时立即渲染，随后再拉一次最新数据。 */
  initialProfiles?: readonly AccountProfile[];
  onClose(): void;
  onChanged?(profiles: AccountProfile[]): void;
}

type EditTarget = { mode: 'new' } | { mode: 'edit'; profile: AccountProfile };

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * TAN-11217：智能体卡片「账号池」右侧管理抽屉。
 * 复用详情抽屉的右侧浮层布局壳，不离开智能体页即可管理当前智能体的全部 Profile。
 */
export function AccountPoolDrawer({
  agent,
  teamId,
  client,
  initialProfiles,
  onClose,
  onChanged,
}: AccountPoolDrawerProps): JSX.Element {
  const api = useMemo(() => client ?? createApiClient({ onError: () => {} }), [client]);
  const [profiles, setProfiles] = useState<AccountProfile[]>(() =>
    sortProfilesByPriority(initialProfiles ?? []),
  );
  const [secrets, setSecrets] = useState<ProfileSecretView[]>([]);
  const [usageMap, setUsageMap] = useState<Record<string, ProfileUsageSnapshot>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [loginGuideId, setLoginGuideId] = useState('');
  const [loginBusyId, setLoginBusyId] = useState('');
  const [loginResults, setLoginResults] = useState<Record<string, ProfileWebLoginResult>>({});
  const [copied, setCopied] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const closeButton = useRef<HTMLButtonElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const storedTeam =
    typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
  const queryTeamId = teamId ?? agent.teamId ?? storedTeam ?? null;

  useVisibilityInterval(() => setNow(Date.now()), 1_000);

  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setRefreshing(true);
    try {
      const items = await listAccountProfiles(api, { teamId: queryTeamId, agentId: agent.id });
      const next = sortProfilesByPriority(items);
      setProfiles(next);
      onChangedRef.current?.(next);
      setError('');
      setLoading(false);
      const usageItems = await listAccountProfilesUsage(api, {
        teamId: queryTeamId,
        agentId: agent.id,
        refresh: forceRefresh,
      });
      setUsageMap(usageItems);
      if (forceRefresh) toast('已刷新登录状态与实时额度', 'info');
    } catch (cause) {
      setError(messageOf(cause, '加载账号池失败'));
    } finally {
      setLoading(false);
      if (forceRefresh) setRefreshing(false);
    }
  }, [agent.id, api, queryTeamId]);

  const refreshSecrets = useCallback(async () => {
    setSecrets(await listProfileSecrets(api));
  }, [api]);

  useEffect(() => {
    void load();
    void refreshSecrets();
  }, [load, refreshSecrets]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      if (previous && typeof previous.focus === 'function' && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (editing) {
        setEditing(null);
        setFormError('');
      } else {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editing, onClose]);

  const secretMap = useMemo(() => profileSecretMap(secrets), [secrets]);
  const resolvedTeamId =
    teamId ?? agent.teamId ?? profiles[0]?.teamId ?? storedTeam ?? null;
  const teamFor = (profile: AccountProfile): string | null => profile.teamId ?? resolvedTeamId;

  const flashNotice = (text: string): void => {
    setNotice(text);
    toast(text, 'info');
  };

  const copy = (key: string, value: string): void => {
    void copyToClipboard(value).then((ok) => {
      if (!ok) {
        setError('复制失败，请手动选择文本复制');
        return;
      }
      setCopied(key);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(''), 2_000);
    });
  };

  const toggleEnabled = async (profile: AccountProfile, enabled: boolean): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      await setAccountProfileEnabled(api, profile.id, enabled, teamFor(profile));
      flashNotice(`${profile.label} 已${enabled ? '启用' : '停用'}`);
      await load();
    } catch (cause) {
      setError(messageOf(cause, '切换启停失败'));
    } finally {
      setBusyId('');
    }
  };

  const reset = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      await resetAccountProfile(api, profile.id, teamFor(profile));
      flashNotice(profile.state === 'circuit_open' ? `已解除 ${profile.label} 的熔断` : `已重置 ${profile.label} 的冷却`);
      setLoginGuideId('');
      await load();
    } catch (cause) {
      setError(messageOf(cause, '重置失败'));
    } finally {
      setBusyId('');
    }
  };

  const isAntigravityAgent = agent.adapterType === 'antigravity';

  const saveAgySnapshot = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      const res = await saveAntigravityAccountSnapshot(api, profile.id, teamFor(profile));
      flashNotice(`已将当前登录账号 ${res.email} 保存到 ${profile.label}`);
      await load(true);
    } catch (cause) {
      setError(messageOf(cause, '保存 Antigravity 登录快照失败'));
    } finally {
      setBusyId('');
    }
  };

  const activateAgyProfile = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      const res = await activateAntigravityAccountProfile(api, profile.id, teamFor(profile));
      flashNotice(`已切换本机 Antigravity 至 ${res.email}（新会话生效）`);
      await load(true);
    } catch (cause) {
      setError(messageOf(cause, '切换 Antigravity 账号失败'));
    } finally {
      setBusyId('');
    }
  };

  const startWebLogin = async (profile: AccountProfile): Promise<void> => {
    setLoginBusyId(profile.id);
    setLoginGuideId(profile.id);
    setError('');
    try {
      const res = await launchProfileWebLogin(api, profile.id, teamFor(profile));
      setLoginResults((prev) => ({ ...prev, [profile.id]: res }));
      // 原生 CLI 已自动拉起系统浏览器，不再重复 window.open，避免同时弹出两个登录页。
      setTimeout(() => void load(true), 4_000);
      setTimeout(() => void load(true), 10_000);
      if (res.ok) {
        flashNotice(res.message);
      } else {
        setError(res.message);
      }
    } catch (cause) {
      setError(messageOf(cause, '启动网页登录失败'));
    } finally {
      setLoginBusyId('');
    }
  };

  const makePrimary = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      await updateAccountProfile(
        api,
        profile.id,
        { priority: nextPrimaryPriority(profile, profiles) },
        teamFor(profile),
      );
      flashNotice(`已将 ${profile.label} 设为主力`);
      await load();
    } catch (cause) {
      setError(messageOf(cause, '设为主力失败'));
    } finally {
      setBusyId('');
    }
  };

  const submitForm = async (values: ProfileFormSubmit): Promise<void> => {
    setFormBusy(true);
    setFormError('');
    const team = resolvedTeamId;
    const editingProfile = editing?.mode === 'edit' ? editing.profile : null;
    try {
      if (!team) throw new Error('该智能体尚未归属团队，无法保存账号池');
      let saved: AccountProfile;
      if (editingProfile) {
        saved = await updateAccountProfile(
          api,
          editingProfile.id,
          {
            provider: values.provider,
            label: values.label,
            profileDir: values.profileDir,
            sessionShareMode: values.sessionShareMode,
            billingType: values.billingType,
            priority: values.priority,
          },
          teamFor(editingProfile),
        );
      } else {
        saved = await createAccountProfile(api, {
          teamId: team,
          agentId: values.agentId,
          provider: values.provider,
          label: values.label,
          profileDir: values.profileDir,
          sessionShareMode: values.sessionShareMode,
          billingType: values.billingType,
          priority: values.priority,
        });
      }
      if (values.apiKey) {
        const existing = secretMap.get(saved.id);
        try {
          await storeProfileSecret(api, saved.id, values.apiKey, existing?.id);
        } catch (cause) {
          if (!editingProfile) {
            try {
              await deleteAccountProfile(api, saved.id, teamFor(saved));
            } catch {
              /* 回滚失败时仍保留原始错误，由用户决定是否清理账号 */
            }
            throw new Error(`API Key 加密存储失败：${messageOf(cause, '未知错误')}`);
          }
          throw new Error(
            `账号资料已保存，但 API Key 加密存储失败：${messageOf(cause, '未知错误')}`,
          );
        }
      }
      setEditing(null);
      setDeletingId('');
      flashNotice(editingProfile ? `已保存 ${saved.label}` : `已添加账号 ${saved.label}`);
      await load();
      await refreshSecrets();
    } catch (cause) {
      setFormError(messageOf(cause, '保存失败'));
    } finally {
      setFormBusy(false);
    }
  };

  const remove = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      const secret = secretMap.get(profile.id);
      await deleteAccountProfile(api, profile.id, teamFor(profile));
      if (secret) await deleteProfileSecret(api, secret.id);
      if (editing?.mode === 'edit' && editing.profile.id === profile.id) setEditing(null);
      setDeletingId('');
      flashNotice(`已删除账号 ${profile.label}`);
      await load();
      await refreshSecrets();
    } catch (cause) {
      setError(messageOf(cause, '删除失败'));
    } finally {
      setBusyId('');
    }
  };

  const sorted = sortProfilesByPriority(profiles);

  return (
    <>
      <div
        className="acct-drawer-scrim"
        data-testid="account-pool-scrim"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      />
      <aside
        className="acct-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${agent.name} 账号池`}
        data-testid="account-pool-drawer"
        data-agent-id={agent.id}
      >
        <header className="acct-drawer__head">
          <div>
            <p className="acct-drawer__eyebrow">账号池 · 原生 CLI 隔离</p>
            <h2>{agent.name}</h2>
          </div>
          <button
            ref={closeButton}
            type="button"
            className="acct-drawer__close"
            aria-label="关闭账号池"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="acct-drawer__top-actions">
          <button
            type="button"
            className="lw-primary"
            data-testid="account-pool-add"
            disabled={!resolvedTeamId || loading}
            onClick={() => {
              setFormError('');
              setEditing({ mode: 'new' });
            }}
          >
            + 添加账号
          </button>
          <button
            type="button"
            className="lw-secondary"
            data-testid="account-pool-refresh"
            disabled={loading || refreshing}
            onClick={() => void load(true)}
          >
            {refreshing ? '刷新中…' : '刷新'}
          </button>
          <a className="acct-link" href="#/account-usage">
            查看账号管理 ↗
          </a>
        </div>
        {!resolvedTeamId && !loading && (
          <p className="acct-inline-note">该智能体尚未归属团队，请先分配团队后再添加账号。</p>
        )}
        {notice && (
          <p className="acct-notice" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="acct-error" role="alert">
            {error}
          </p>
        )}

        {editing && (
          <section
            className="acct-inline-form"
            data-testid={editing.mode === 'new' ? 'account-pool-create-form' : 'account-pool-edit-form'}
          >
            <h3>{editing.mode === 'new' ? '添加账号' : `编辑账号 · ${editing.profile.label}`}</h3>
            <ProfileForm
              key={editing.mode === 'new' ? 'new' : editing.profile.id}
              agentId={agent.id}
              profile={editing.mode === 'edit' ? editing.profile : null}
              existingDirs={profiles.map((profile) => profile.profileDir)}
              secretMasked={
                editing.mode === 'edit' ? secretMap.get(editing.profile.id)?.masked ?? null : null
              }
              busy={formBusy}
              error={formError}
              onCancel={() => {
                setEditing(null);
                setFormError('');
              }}
              onSubmit={submitForm}
            />
          </section>
        )}

        <div className="acct-drawer__body">
          {loading && (
            <p className="acct-loading" role="status">
              正在读取账号池…
            </p>
          )}
          {!loading && sorted.length === 0 && (
            <div className="acct-empty" data-testid="account-pool-empty">
              <strong>还没有 Profile</strong>
              <p>点击「+ 添加账号」为该智能体创建第一个隔离账号；消费级订阅同机串行执行。</p>
            </div>
          )}
          {sorted.map((profile, index) => {
            const busy = busyId === profile.id;
            const guide = loginGuide(profile);
            const isPrimary = index === 0;
            const remaining = remainingMs(profile.cooldownUntil, now);
            const secret = secretMap.get(profile.id);
            return (
              <article
                key={profile.id}
                className="acct-profile"
                data-testid="account-profile-card"
                data-profile-id={profile.id}
                data-state={profile.state}
                data-enabled={profile.enabled ? 'true' : 'false'}
              >
                <header className="acct-profile__head">
                  <div className="acct-profile__title">
                    <strong>{profile.label}</strong>
                    <span className="acct-badge" data-kind="billing">
                      {BILLING_TYPE_LABEL[profile.billingType] ?? profile.billingType}
                    </span>
                  </div>
                  <span
                    className="acct-status"
                    data-state={
                      profile.state === 'healthy' && profile.billingType !== 'api_key' && usageMap[profile.id]?.loggedIn === false
                        ? 'cooling'
                        : profile.state
                    }
                    data-testid="account-profile-status"
                  >
                    {profile.state === 'healthy' && profile.billingType !== 'api_key' && usageMap[profile.id]?.loggedIn === false
                      ? '未登录'
                      : profileStatusLabel(profile, now)}
                  </span>
                  <label className="acct-switch" title={profile.enabled ? '点击停用' : '点击启用'}>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={profile.enabled}
                      disabled={busy}
                      aria-label={`${profile.enabled ? '停用' : '启用'} ${profile.label}`}
                      onChange={(event) => void toggleEnabled(profile, event.target.checked)}
                    />
                    <span aria-hidden="true" />
                  </label>
                </header>

                <div className="acct-profile__meta">
                  <span className="acct-path-wrap">
                    <code className="acct-path" title={profile.profileDir}>
                      {profile.profileDir}
                    </code>
                    <button
                      type="button"
                      className="acct-copy"
                      aria-label={`复制 ${profile.label} 的隔离目录路径`}
                      onClick={() => copy(`path:${profile.id}`, profile.profileDir)}
                    >
                      {copied === `path:${profile.id}` ? '已复制' : '复制路径'}
                    </button>
                  </span>
                  <span className="acct-badge" data-kind="session">
                    {SESSION_SHARE_MODE_LABEL[profile.sessionShareMode] ?? profile.sessionShareMode}
                  </span>
                  <span className="acct-badge" data-kind="priority" title={`priority=${profile.priority}`}>
                    P{index + 1}
                  </span>
                  {secret && (
                    <span className="acct-badge" data-kind="secret" title="密钥已加密存储，仅显示掩码">
                      密钥 {secret.masked}
                    </span>
                  )}
                </div>

                <ProfileQuotaBars usage={usageMap[profile.id]} now={now} compact />

                {profile.state !== 'healthy' && (
                  <div className="acct-profile__fault" data-state={profile.state}>
                    <p>
                      <strong>{faultCodeLabel(profile.lastFaultCode)}</strong>
                      {' · '}
                      {profile.lastErrorSummary?.trim()
                        ? profile.lastErrorSummary
                        : '暂无脱敏故障摘要'}
                    </p>
                    <p>
                      {profile.cooldownUntil
                        ? `预计恢复时间：${formatResetTime(profile.cooldownUntil)}${
                            profile.state === 'cooling' && remaining !== null
                              ? `（剩余 ${formatRemaining(remaining)}）`
                              : ''
                          }`
                        : profile.state === 'circuit_open'
                          ? '预计恢复时间：需人工解除熔断'
                          : '预计恢复时间：待探测确认'}
                    </p>
                    {profile.state === 'circuit_open' && (
                      <p className="acct-profile__alert" role="alert">
                        检测到 401/403 风控熔断，已暂停自动接力；请核实账号安全后手动解除熔断。
                      </p>
                    )}
                  </div>
                )}

                <div className="acct-profile__actions">
                  {profile.billingType !== 'api_key' ? (
                    <>
                      <button
                        type="button"
                        className="lw-primary"
                        disabled={busy || loginBusyId === profile.id}
                        onClick={() => void startWebLogin(profile)}
                      >
                        {loginBusyId === profile.id ? '正在打开网页…' : '打开网页登录'}
                      </button>
                      {isAntigravityAgent && (
                        <>
                          {usageMap[profile.id]?.vaultSaved && usageMap[profile.id]?.activeInSystem === false && (
                            <button
                              type="button"
                              className="lw-secondary"
                              disabled={busy}
                              onClick={() => void activateAgyProfile(profile)}
                            >
                              切换为此账号
                            </button>
                          )}
                          <button
                            type="button"
                            className="lw-secondary"
                            disabled={busy}
                            title="把当前本机 Antigravity 已登录的 Google 账号存入此 Profile 保险库"
                            onClick={() => void saveAgySnapshot(profile)}
                          >
                            保存当前登录
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-expanded={loginGuideId === profile.id}
                      aria-controls={`login-guide-${profile.id}`}
                      onClick={() =>
                        setLoginGuideId((current) => (current === profile.id ? '' : profile.id))
                      }
                    >
                      登录引导
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy || isPrimary}
                    title={isPrimary ? '已是接力第一顺位主力' : '将该账号调整到最高优先级'}
                    onClick={() => void makePrimary(profile)}
                  >
                    设为主力
                  </button>
                  {profile.state === 'cooling' && (
                    <button type="button" disabled={busy} onClick={() => void reset(profile)}>
                      重置冷却
                    </button>
                  )}
                  {profile.state === 'circuit_open' && (
                    <button
                      type="button"
                      className="acct-action-alert"
                      disabled={busy}
                      onClick={() => void reset(profile)}
                    >
                      解除熔断
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setFormError('');
                      setDeletingId('');
                      setEditing({ mode: 'edit', profile });
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    aria-label={`删除 ${profile.label}`}
                    onClick={() => setDeletingId(profile.id)}
                  >
                    删除
                  </button>
                </div>

                {loginGuideId === profile.id && (() => {
                  const loginRes = loginResults[profile.id];
                  const resolvedCommand = loginRes?.command ?? guide.command;
                  return (
                    <div className="acct-login-guide" id={`login-guide-${profile.id}`}>
                      <strong>{loginRes ? '网页一键登录' : guide.title}</strong>
                      {loginRes?.message && <p>{loginRes.message}</p>}
                      {loginRes?.authUrl && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                          <a
                            href={loginRes.authUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="lw-primary"
                            style={{ textDecoration: 'none', padding: '4px 10px', borderRadius: 6 }}
                          >
                            前往网页登录 ↗
                          </a>
                          {loginRes.userCode && (
                            <button
                              type="button"
                              className="lw-secondary"
                              onClick={() => copy(`code:${profile.id}`, loginRes.userCode!)}
                            >
                              {copied === `code:${profile.id}` ? '已复制验证码' : `复制验证码 ${loginRes.userCode}`}
                            </button>
                          )}
                        </div>
                      )}
                      {resolvedCommand ? (
                        <details>
                          <summary style={{ cursor: 'pointer', fontSize: 12 }}>
                            如浏览器未自动弹出，可展开复制终端命令手动登录
                          </summary>
                          <pre>
                            <code>{resolvedCommand}</code>
                          </pre>
                          <button
                            type="button"
                            className="lw-secondary"
                            onClick={() => copy(`command:${profile.id}`, resolvedCommand)}
                          >
                            {copied === `command:${profile.id}` ? '已复制命令' : '复制命令'}
                          </button>
                        </details>
                      ) : null}
                      {!loginRes && <p>{guide.hint}</p>}
                    </div>
                  );
                })()}

                {deletingId === profile.id && (
                  <div
                    className="acct-confirm"
                    role="alertdialog"
                    aria-label={`确认删除 ${profile.label}`}
                  >
                    <span>确认删除账号「{profile.label}」？该操作不可撤销，隔离目录不会被自动删除。</span>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => void remove(profile)}
                    >
                      {busy ? '删除中…' : '确认删除'}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setDeletingId('')}>
                      取消
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </aside>
    </>
  );
}
