import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient, toast, type ApiClient } from '../../lib/api.ts';
import { useVisibilityInterval } from '../../lib/visibility-poll.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import {
  ACCOUNT_PROVIDER_LABEL,
  BILLING_TYPE_LABEL,
  DEFAULT_ALLOWED_RELAY_ERROR_CODES,
  DEFAULT_MAX_RELAYS_PER_TASK,
  RELAY_ORDERING_STRATEGY_LABEL,
  eventResultLabel,
  earliestCooldownUntil,
  faultCodeLabel,
  formatEventDateTime,
  formatRemaining,
  formatResetTime,
  moveRelayCandidate,
  planModeLabel,
  profileStatusCounts,
  profileStatusLabel,
  relayChainNodes,
  remainingMs,
  sortProfilesByPriority,
  sortProfilesForTable,
  type AccountAgentRef,
  type AccountProfile,
  type AccountProfileState,
  type RelayOrderingStrategy,
  type RelayPolicy,
} from './model.ts';
import {
  createAccountProfile,
  createRelayPolicy,
  deleteAccountProfile,
  listAccountProfiles,
  listProfileSecrets,
  listRelayEventLogs,
  listRelayPolicies,
  profileSecretMap,
  resetAccountProfile,
  setAccountProfileEnabled,
  storeProfileSecret,
  updateAccountProfile,
  updateRelayPolicy,
  type ProfileSecretView,
} from './api.ts';
import { extractRelayEvents } from './relay-events.ts';
import { ProfileForm, type ProfileFormSubmit } from './ProfileForm.tsx';

export interface AccountUsagePageProps {
  client?: ApiClient;
  /** 测试可注入固定时间。 */
  now?: number;
}

type EditorState =
  | { mode: 'new'; agentId?: string }
  | { mode: 'edit'; profile: AccountProfile }
  | null;

type StateFilter = 'all' | AccountProfileState;

const STRATEGIES: readonly RelayOrderingStrategy[] = [
  'cross-tool-first',
  'same-tool-first',
  'custom',
];

const STRATEGY_HINT: Record<RelayOrderingStrategy, string> = {
  'cross-tool-first':
    '实际执行时按「先跨工具 → 同厂商换备用号 → API Key 兜底」动态排序；下方顺序是候选底序。',
  'same-tool-first':
    '实际执行时按「先同厂商换号 → 再跨工具 → API Key 兜底」动态排序；下方顺序是候选底序。',
  custom: '严格按下方候选顺序接力，可用「上移 / 下移」调整。',
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * TAN-11217：左侧栏「账户用量」一级入口页面。
 * 四段式：KPI 概览 → 接力链编排与防封护栏 → 全部账号池状态 → 接力事件时间线。
 */
export function AccountUsagePage({ client, now: fixedNow }: AccountUsagePageProps = {}): JSX.Element {
  const api = useMemo(() => client ?? createApiClient({ onError: () => {} }), [client]);
  const [profiles, setProfiles] = useState<AccountProfile[]>([]);
  const [policies, setPolicies] = useState<RelayPolicy[]>([]);
  const [agents, setAgents] = useState<AccountAgentRef[]>([]);
  const [secrets, setSecrets] = useState<ProfileSecretView[]>([]);
  const [events, setEvents] = useState<ReturnType<typeof extractRelayEvents>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filterAgent, setFilterAgent] = useState('all');
  const [filterState, setFilterState] = useState<StateFilter>('all');
  const [editor, setEditor] = useState<EditorState>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [tick, setTick] = useState(() => fixedNow ?? Date.now());

  useVisibilityInterval(() => setTick(Date.now()), fixedNow === undefined ? 1_000 : null);
  const now = fixedNow ?? tick;

  const load = useCallback(async () => {
    try {
      const [profileItems, policyItems, agentResponse, secretItems, eventRows] = await Promise.all([
        listAccountProfiles(api),
        listRelayPolicies(api),
        api
          .get<{ items?: AccountAgentRef[] }>('/api/agents')
          .catch(() => ({ items: [] as AccountAgentRef[] })),
        listProfileSecrets(api),
        listRelayEventLogs(api, { limit: 50 }).catch(() => []),
      ]);
      setProfiles(sortProfilesByPriority(profileItems));
      setPolicies(policyItems);
      setAgents(agentResponse.items ?? []);
      setSecrets(secretItems);
      setEvents(extractRelayEvents(eventRows));
      setError('');
    } catch (cause) {
      setError(messageOf(cause, '加载账户用量失败'));
    } finally {
      setLoading(false);
    }
  }, [api]);

  /** 周期刷新只更新实时数据，不重置未保存的接力链草稿。 */
  const refreshLive = useCallback(async () => {
    try {
      const [profileItems, eventRows] = await Promise.all([
        listAccountProfiles(api),
        listRelayEventLogs(api, { limit: 50 }).catch(() => []),
      ]);
      setProfiles(sortProfilesByPriority(profileItems));
      setEvents(extractRelayEvents(eventRows));
    } catch {
      /* 周期刷新失败保留上次数据，下一轮继续。 */
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useVisibilityInterval(() => refreshLive(), 15_000, { runOnStart: false });

  const storedTeam =
    typeof localStorage === 'undefined' ? null : readCurrentTeam(localStorage);
  const activeTeamId = useMemo(() => {
    if (storedTeam && profiles.some((profile) => profile.teamId === storedTeam)) {
      return storedTeam;
    }
    return profiles[0]?.teamId ?? storedTeam ?? null;
  }, [profiles, storedTeam]);

  const teamProfiles = useMemo(
    () =>
      activeTeamId
        ? profiles.filter((profile) => profile.teamId === activeTeamId)
        : profiles,
    [activeTeamId, profiles],
  );

  const activePolicy = useMemo(
    () =>
      policies.find(
        (policy) =>
          policy.projectId === null &&
          (policy.teamId === activeTeamId || (policy.teamId === null && activeTeamId === null)),
      ) ?? null,
    [activeTeamId, policies],
  );

  const initialDraft = useMemo(
    () => ({
      strategy: activePolicy?.orderingStrategy ?? 'cross-tool-first',
      maxRelays: activePolicy?.maxRelaysPerTask ?? DEFAULT_MAX_RELAYS_PER_TASK,
      candidateIds:
        activePolicy && activeTeamId
          ? activePolicy.candidates.filter((id) =>
              teamProfiles.some((profile) => profile.id === id),
            )
          : sortProfilesByPriority(teamProfiles)
              .filter((profile) => profile.enabled)
              .map((profile) => profile.id),
    }),
    [activePolicy, activeTeamId, teamProfiles],
  );

  const [draft, setDraft] = useState(initialDraft);
  const draftSignature = `${activePolicy?.id ?? 'new'}|${activePolicy?.updatedAt ?? ''}|${activeTeamId ?? ''}|${teamProfiles
    .map((profile) => `${profile.id}:${profile.enabled}:${profile.priority}`)
    .join(',')}`;
  const lastDraftSignature = useRef('');
  useEffect(() => {
    if (lastDraftSignature.current === draftSignature) return;
    lastDraftSignature.current = draftSignature;
    setDraft(initialDraft);
  }, [draftSignature, initialDraft]);

  const secretMap = useMemo(() => profileSecretMap(secrets), [secrets]);
  const counts = useMemo(() => profileStatusCounts(profiles), [profiles]);
  const earliestReset = useMemo(() => earliestCooldownUntil(profiles), [profiles]);
  const earliestRemaining = remainingMs(earliestReset, now);
  const relayEvents = events;

  const agentName = useCallback(
    (id: string): string => agents.find((agent) => agent.id === id)?.name ?? id,
    [agents],
  );

  const editorAgents = useMemo<AccountAgentRef[]>(() => {
    if (agents.length > 0) return agents;
    const ids = new Set(profiles.map((profile) => profile.agentId));
    return [...ids].map((id) => ({ id, name: id }));
  }, [agents, profiles]);

  const agentFilterOptions = useMemo(() => {
    const ids = new Set(agents.map((agent) => agent.id));
    // 旧服务端拿不到智能体列表时，至少列出已有 Profile 的智能体。
    if (ids.size === 0) for (const profile of profiles) ids.add(profile.agentId);
    return [...ids]
      .map((id) => ({ id, name: agentName(id) }))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  }, [agentName, agents, profiles]);

  const filteredProfiles = useMemo(
    () =>
      sortProfilesForTable(profiles).filter(
        (profile) =>
          (filterAgent === 'all' || profile.agentId === filterAgent) &&
          (filterState === 'all' || profile.state === filterState),
      ),
    [filterAgent, filterState, profiles],
  );

  const chainNodes = useMemo(
    () => relayChainNodes(draft.candidateIds, teamProfiles),
    [draft.candidateIds, teamProfiles],
  );

  const crossToolCount = relayEvents.filter(
    (event) => event.mode === 'cross-tool-handoff',
  ).length;
  const sameToolCount = relayEvents.length - crossToolCount;

  const savePolicy = async (): Promise<void> => {
    if (!activeTeamId) {
      setError('当前没有可保存的团队范围，请先为智能体配置账号池。');
      return;
    }
    if (!Number.isInteger(draft.maxRelays) || draft.maxRelays < 0 || draft.maxRelays > 20) {
      setError('单任务最大接力次数需为 0–20 的整数');
      return;
    }
    setSavingPolicy(true);
    setError('');
    setNotice('');
    const payload = {
      orderingStrategy: draft.strategy,
      candidates: draft.candidateIds,
      maxConcurrentPerVendor: 1,
      allowedErrorCodes: [...DEFAULT_ALLOWED_RELAY_ERROR_CODES],
      maxRelaysPerTask: draft.maxRelays,
      enabled: true,
    };
    try {
      if (activePolicy) {
        await updateRelayPolicy(api, activePolicy.id, payload, activeTeamId);
      } else {
        await createRelayPolicy(api, { ...payload, teamId: activeTeamId });
      }
      setNotice('接力策略已保存');
      toast('接力策略已保存', 'info');
      await load();
    } catch (cause) {
      setError(messageOf(cause, '保存接力策略失败'));
    } finally {
      setSavingPolicy(false);
    }
  };

  const toggleEnabled = async (profile: AccountProfile, enabled: boolean): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      await setAccountProfileEnabled(api, profile.id, enabled, profile.teamId);
      toast(`${profile.label} 已${enabled ? '启用' : '停用'}`, 'info');
      await load();
    } catch (cause) {
      setError(messageOf(cause, '切换启停失败'));
    } finally {
      setBusyId('');
    }
  };

  const resetProfile = async (profile: AccountProfile): Promise<void> => {
    setBusyId(profile.id);
    setError('');
    try {
      await resetAccountProfile(api, profile.id, profile.teamId);
      const message =
        profile.state === 'circuit_open'
          ? `已解除 ${profile.label} 的熔断`
          : `已重置 ${profile.label} 的冷却`;
      setNotice(message);
      toast(message, 'info');
      await load();
    } catch (cause) {
      setError(messageOf(cause, '重置失败'));
    } finally {
      setBusyId('');
    }
  };

  const openNewEditor = (): void => {
    setFormError('');
    const defaultAgent =
      filterAgent !== 'all' ? filterAgent : editorAgents[0]?.id;
    setEditor({ mode: 'new', agentId: defaultAgent });
  };

  const submitForm = async (values: ProfileFormSubmit): Promise<void> => {
    setFormBusy(true);
    setFormError('');
    const editingProfile = editor?.mode === 'edit' ? editor.profile : null;
    try {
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
          editingProfile.teamId,
        );
      } else {
        const team =
          agents.find((agent) => agent.id === values.agentId)?.teamId ??
          profiles.find((profile) => profile.agentId === values.agentId)?.teamId ??
          activeTeamId;
        if (!team) throw new Error('所选智能体尚未归属团队，无法创建账号');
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
              await deleteAccountProfile(api, saved.id, saved.teamId);
            } catch {
              /* 保留原始错误，由用户决定是否手动清理 */
            }
          }
          throw new Error(
            `${editingProfile ? '账号资料已保存，但' : ''}API Key 加密存储失败：${messageOf(cause, '未知错误')}`,
          );
        }
      }
      const message = editingProfile ? '账号资料已保存' : '账号已添加到账号池';
      setEditor(null);
      setNotice(message);
      toast(message, 'info');
      await load();
    } catch (cause) {
      setFormError(messageOf(cause, '保存失败'));
    } finally {
      setFormBusy(false);
    }
  };

  const closeEditor = (): void => {
    setEditor(null);
    setFormError('');
  };

  return (
    <div className="accounts-page" data-testid="account-usage-page">
      <header className="accounts-head">
        <div>
          <p className="accounts-eyebrow">工作区 · 账号池</p>
          <h1>账户用量</h1>
          <p className="accounts-sub">
            管理多账号 Profile 的实时状态、自动接力链与 403/401 风控保护；OAuth
            登录态只保存在各自的原生 CLI 隔离目录中。
          </p>
        </div>
        <a className="lw-secondary" href="#/agents">
          管理智能体账号池 ↗
        </a>
      </header>

      {error && (
        <p className="accounts-error" role="alert" data-testid="accounts-error">
          {error}{' '}
          <button type="button" onClick={() => void load()}>
            重试
          </button>
        </p>
      )}
      {notice && (
        <p className="accounts-notice" role="status" data-testid="accounts-notice">
          {notice}
        </p>
      )}

      {loading && (
        <p className="acc-loading" role="status">
          正在读取账户用量…
        </p>
      )}

      {!loading && (
        <>
          <section className="acc-kpis" aria-label="账号用量概览" data-testid="acc-kpis">
            <div className="acc-kpi" data-testid="acc-kpi-healthy">
              <span className="acc-kpi__label">健康可用账号</span>
              <strong className="acc-kpi__value">
                {counts.healthy}
                <small> / {counts.enabled}</small>
              </strong>
              <span className="acc-kpi__sub">健康数 / 总启用数</span>
            </div>
            <div
              className="acc-kpi"
              data-testid="acc-kpi-cooling"
              data-tone={counts.cooling > 0 ? 'warning' : undefined}
            >
              <span className="acc-kpi__label">冷却中账号</span>
              <strong className="acc-kpi__value">{counts.cooling}</strong>
              <span className="acc-kpi__sub">
                {earliestReset
                  ? `最早恢复 ${formatRemaining(earliestRemaining ?? 0)} · ${formatResetTime(earliestReset)}`
                  : '当前没有冷却账号'}
              </span>
            </div>
            <div
              className={`acc-kpi${counts.circuitOpen > 0 ? ' is-danger' : ''}`}
              data-testid="acc-kpi-circuit"
              role={counts.circuitOpen > 0 ? 'alert' : undefined}
            >
              <span className="acc-kpi__label">已熔断账号</span>
              <strong className="acc-kpi__value">{counts.circuitOpen}</strong>
              <span className="acc-kpi__sub">
                {counts.circuitOpen > 0 ? '401/403 需人工介入' : '无 401/403 熔断'}
              </span>
              {counts.circuitOpen > 0 && (
                <span className="acc-kpi__alert">403/401 风控熔断</span>
              )}
            </div>
            <div className="acc-kpi" data-testid="acc-kpi-relays">
              <span className="acc-kpi__label">近期接力次数</span>
              <strong className="acc-kpi__value">{relayEvents.length}</strong>
              <span className="acc-kpi__sub">
                跨工具 {crossToolCount} · 同工具 {sameToolCount}
              </span>
            </div>
          </section>

          {counts.circuitOpen > 0 && (
            <div className="acc-alert" role="alert" data-testid="acc-circuit-alert">
              <strong>403/401 风控熔断告警</strong>
              <span>
                {counts.circuitOpen} 个账号已熔断并暂停自动接力：
                {profiles
                  .filter((profile) => profile.state === 'circuit_open')
                  .map((profile) => profile.label)
                  .join('、')}
                。请核实账号安全后，在下方列表点击「解除熔断」。
              </span>
            </div>
          )}

          <section
            className="acc-card"
            aria-labelledby="acc-chain-title"
            data-testid="acc-relay-chain"
          >
            <header className="acc-section-head">
              <div>
                <h2 id="acc-chain-title">接力链编排与防封护栏</h2>
                <p>
                  当前团队 {teamProfiles.length} 个 Profile · 接力只处理额度耗尽 / 限流两类可恢复故障
                </p>
              </div>
              <div className="acc-seg" role="group" aria-label="接力排序策略">
                {STRATEGIES.map((strategy) => (
                  <button
                    key={strategy}
                    type="button"
                    className={draft.strategy === strategy ? 'is-active' : ''}
                    aria-pressed={draft.strategy === strategy}
                    data-strategy={strategy}
                    onClick={() => setDraft((current) => ({ ...current, strategy }))}
                  >
                    {RELAY_ORDERING_STRATEGY_LABEL[strategy]}
                  </button>
                ))}
              </div>
            </header>
            <p className="acc-strategy-hint" data-testid="acc-strategy-hint">
              {STRATEGY_HINT[draft.strategy]}
            </p>

            {teamProfiles.length === 0 ? (
              <p className="acc-empty-inline" data-testid="acc-chain-empty">
                当前团队还没有账号 Profile。请先到「智能体」页，点击卡片上的「账号池」添加账号。
              </p>
            ) : (
              <ol className="acc-chain" data-testid="acc-chain-list">
                {chainNodes.map((node) => {
                  const enabled = node.enabled;
                  const order = node.order;
                  return (
                    <li
                      key={node.profile.id}
                      className={`acc-chain-node${enabled ? '' : ' is-off'}`}
                      data-testid="acc-chain-node"
                      data-profile-id={node.profile.id}
                      data-enabled={enabled ? 'true' : 'false'}
                    >
                      <span className="acc-chain-index" aria-label="接力序号">
                        {enabled ? order : '—'}
                      </span>
                      <span className="acc-chain-main">
                        <strong>{node.profile.label}</strong>
                        <small>
                          {agentName(node.profile.agentId)} ·{' '}
                          {ACCOUNT_PROVIDER_LABEL[node.profile.provider] ?? node.profile.provider}
                        </small>
                      </span>
                      <span className="acct-status" data-state={node.profile.state}>
                        {profileStatusLabel(node.profile, now)}
                      </span>
                      <span className="acc-chain-move">
                        <button
                          type="button"
                          disabled={!enabled || order === 1}
                          aria-label={`上移 ${node.profile.label}`}
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              candidateIds: moveRelayCandidate(
                                current.candidateIds,
                                node.profile.id,
                                -1,
                              ),
                            }))
                          }
                        >
                          上移
                        </button>
                        <button
                          type="button"
                          disabled={!enabled || order === draft.candidateIds.length}
                          aria-label={`下移 ${node.profile.label}`}
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              candidateIds: moveRelayCandidate(
                                current.candidateIds,
                                node.profile.id,
                                1,
                              ),
                            }))
                          }
                        >
                          下移
                        </button>
                      </span>
                      <label className="acct-switch" title={enabled ? '从接力链移除' : '纳入接力链'}>
                        <input
                          type="checkbox"
                          role="switch"
                          checked={enabled}
                          aria-label={`纳入接力链 ${node.profile.label}`}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              candidateIds: event.target.checked
                                ? current.candidateIds.includes(node.profile.id)
                                  ? current.candidateIds
                                  : [...current.candidateIds, node.profile.id]
                                : current.candidateIds.filter((id) => id !== node.profile.id),
                            }))
                          }
                        />
                        <span aria-hidden="true" />
                      </label>
                    </li>
                  );
                })}
              </ol>
            )}

            <div className="acc-guardrails">
              <label className="acc-guardrail-field">
                <span>同厂商订阅最大并发</span>
                <input
                  type="number"
                  value={1}
                  disabled
                  readOnly
                  aria-label="同厂商订阅最大并发"
                />
                <small>消费级订阅同厂商强制串行（并发=1），防止同机并发触发风控。</small>
              </label>
              <label className="acc-guardrail-field">
                <span>单任务最大接力次数</span>
                <input
                  type="number"
                  min={0}
                  max={20}
                  step={1}
                  value={draft.maxRelays}
                  aria-label="单任务最大接力次数"
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      maxRelays: Number(event.target.value),
                    }))
                  }
                />
                <small>默认 {DEFAULT_MAX_RELAYS_PER_TASK} 次；超过上限停止接力并转人工。</small>
              </label>
              <div className="acc-guardrail-field">
                <span>允许触发接力的错误码</span>
                <div className="acc-code-list">
                  <code>quota-exhausted</code>
                  <code>rate-limited</code>
                </div>
                <small>仅额度耗尽与限流白名单可自动触发接力。</small>
              </div>
              <div className="acc-guardrail-field">
                <span>风控保护</span>
                <span className="acc-shield" data-testid="acc-circuit-guard">
                  403/401 自动熔断保护
                </span>
                <small>遇到 403/401 立即熔断该账号并暂停自动接力，需人工解除。</small>
              </div>
            </div>

            <footer className="acc-chain-footer">
              <span className="acc-chain-footer__note" role="status">
                {notice}
              </span>
              <button
                type="button"
                className="lw-primary"
                data-testid="acc-save-policy"
                disabled={savingPolicy || !activeTeamId || teamProfiles.length === 0}
                onClick={() => void savePolicy()}
              >
                {savingPolicy ? '保存中…' : '保存接力策略'}
              </button>
            </footer>
          </section>

          <section className="acc-card" aria-labelledby="acc-accounts-title" data-testid="acc-accounts">
            <header className="acc-section-head">
              <div>
                <h2 id="acc-accounts-title">全部账户池状态与用量</h2>
                <p>
                  共 {profiles.length} 个 Profile · 实时状态每 15 秒按页面可见性刷新 · 倒计时每秒刷新
                </p>
              </div>
              <div className="acc-toolbar">
                <label>
                  <span>智能体</span>
                  <select
                    aria-label="按智能体筛选"
                    value={filterAgent}
                    onChange={(event) => setFilterAgent(event.target.value)}
                  >
                    <option value="all">全部</option>
                    {agentFilterOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>状态</span>
                  <select
                    aria-label="按状态筛选"
                    value={filterState}
                    onChange={(event) => setFilterState(event.target.value as StateFilter)}
                  >
                    <option value="all">全部</option>
                    <option value="healthy">健康</option>
                    <option value="cooling">冷却中</option>
                    <option value="circuit_open">已熔断</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="lw-primary"
                  data-testid="acc-add-account"
                  disabled={editorAgents.length === 0}
                  title={
                    editorAgents.length === 0 ? '请先到「智能体」页添加智能体' : '为智能体添加账号 Pool Profile'
                  }
                  onClick={openNewEditor}
                >
                  + 新增账号
                </button>
              </div>
            </header>
            <div className="acc-table-wrap">
              <table className="acc-table">
                <thead>
                  <tr>
                    <th>账号标签 &amp; 智能体</th>
                    <th>计费类型</th>
                    <th>实时状态 &amp; 冷却倒计时</th>
                    <th>最近故障摘要（脱敏）</th>
                    <th>快捷操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProfiles.length === 0 && (
                    <tr>
                      <td colSpan={5} className="acc-table-empty">
                        {profiles.length === 0
                          ? '还没有账号 Profile。点击右上角「+ 新增账号」，或到智能体卡片打开「账号池」。'
                          : '没有符合当前筛选条件的账号。'}
                      </td>
                    </tr>
                  )}
                  {filteredProfiles.map((profile) => {
                    const busy = busyId === profile.id;
                    return (
                      <tr
                        key={profile.id}
                        data-testid="acc-account-row"
                        data-profile-id={profile.id}
                        data-state={profile.state}
                        data-enabled={profile.enabled ? 'true' : 'false'}
                      >
                        <td>
                          <strong className="acc-account-label">{profile.label}</strong>
                          <small className="acc-account-agent">{agentName(profile.agentId)}</small>
                          {!profile.enabled && <span className="acc-paused-badge">已停用</span>}
                        </td>
                        <td>
                          <span className="acct-badge">
                            {BILLING_TYPE_LABEL[profile.billingType] ?? profile.billingType}
                          </span>
                          {secretMap.get(profile.id) && (
                            <small className="acc-secret-mask">
                              密钥 {secretMap.get(profile.id)!.masked}
                            </small>
                          )}
                        </td>
                        <td>
                          <span
                            className="acct-status"
                            data-state={profile.state}
                            data-testid="account-profile-status"
                          >
                            {profileStatusLabel(profile, now)}
                          </span>
                          {profile.state === 'cooling' && profile.cooldownUntil && (
                            <small className="acc-cell-sub">
                              预计恢复 {formatResetTime(profile.cooldownUntil)}
                            </small>
                          )}
                          {profile.state === 'circuit_open' && (
                            <small className="acc-cell-sub acc-cell-alert">
                              401/403 需人工解除熔断
                            </small>
                          )}
                        </td>
                        <td className="acc-fault-cell">
                          {profile.lastErrorSummary?.trim() ? (
                            <>
                              <span className="acc-fault-code">
                                {faultCodeLabel(profile.lastFaultCode)}
                              </span>
                              <span className="acc-fault-text" title={profile.lastErrorSummary}>
                                {profile.lastErrorSummary}
                              </span>
                            </>
                          ) : (
                            <span className="acc-muted">—</span>
                          )}
                        </td>
                        <td>
                          <div className="acc-row-actions">
                            {profile.state === 'cooling' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void resetProfile(profile)}
                              >
                                重置冷却
                              </button>
                            )}
                            {profile.state === 'circuit_open' && (
                              <button
                                type="button"
                                className="acct-action-alert"
                                disabled={busy}
                                onClick={() => void resetProfile(profile)}
                              >
                                解除熔断
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setFormError('');
                                setEditor({ mode: 'edit', profile });
                              }}
                            >
                              编辑
                            </button>
                            <label
                              className="acct-switch"
                              title={profile.enabled ? '点击停用' : '点击启用'}
                            >
                              <input
                                type="checkbox"
                                role="switch"
                                checked={profile.enabled}
                                disabled={busy}
                                aria-label={`${profile.enabled ? '停用' : '启用'} ${profile.label}`}
                                onChange={(event) =>
                                  void toggleEnabled(profile, event.target.checked)
                                }
                              />
                              <span aria-hidden="true" />
                            </label>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="acc-card" aria-labelledby="acc-events-title" data-testid="acc-timeline">
            <header className="acc-section-head">
              <div>
                <h2 id="acc-events-title">账号接力事件时间线</h2>
                <p>时间倒序 · 最近 {relayEvents.length} 条 · 与事项执行记录 / 轮巡展开面板同源</p>
              </div>
            </header>
            {relayEvents.length === 0 ? (
              <p className="acc-empty-inline" data-testid="acc-timeline-empty">
                暂无可展示的接力事件。账号额度耗尽或限流并触发接力后，事件会记录在这里，并同步到事项执行记录与轮巡展开面板。
              </p>
            ) : (
              <ol className="acc-events" data-testid="acc-event-list">
                {relayEvents.map((event) => {
                  const exhausted = event.result === 'exhausted';
                  const remaining = remainingMs(event.earliestResetAt, now);
                  return (
                    <li
                      key={event.id}
                      className="acc-event"
                      data-testid="acc-event"
                      data-result={event.result}
                      data-mode={event.mode}
                    >
                      <time dateTime={event.at} title={event.at}>
                        {formatEventDateTime(event.at)}
                      </time>
                      {event.issueIdentifier ? (
                        <a
                          className="acc-event__issue"
                          href={`#/issues?issue=${encodeURIComponent(event.issueIdentifier)}`}
                        >
                          {event.issueIdentifier}
                        </a>
                      ) : (
                        <span className="acc-event__issue acc-muted">无关联事项</span>
                      )}
                      <span className="acc-event__flow">
                        <strong>{event.sourceProfileLabel}</strong>
                        <span aria-hidden="true"> → </span>
                        <strong>{event.targetProfileLabel ?? '全部候选耗尽'}</strong>
                      </span>
                      <code className="acc-fault-code">{event.faultCode}</code>
                      <span className="acct-badge acc-event__mode">
                        {planModeLabel(event.mode)}
                      </span>
                      <span
                        className="acc-result"
                        data-result={event.result}
                        data-testid="acc-event-result"
                      >
                        {eventResultLabel(event.result)}
                      </span>
                      {exhausted && event.earliestResetAt && (
                        <span className="acc-event__reset" data-testid="acc-event-reset">
                          预计最早恢复时间：{formatEventDateTime(event.earliestResetAt)}
                          {remaining === null
                            ? ''
                            : remaining <= 0
                              ? '（已到恢复时间）'
                              : `（剩余 ${formatRemaining(remaining)}）`}
                        </span>
                      )}
                      {exhausted && !event.earliestResetAt && (
                        <span className="acc-event__reset is-manual">全部候选已熔断，需人工解除</span>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </>
      )}

      {editor && (
        <div
          className="acct-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeEditor();
          }}
        >
          <section
            className="acct-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="acc-editor-title"
            data-testid="acc-account-editor"
          >
            <header className="acct-modal__head">
              <h2 id="acc-editor-title">
                {editor.mode === 'edit' ? `编辑账号 · ${editor.profile.label}` : '新增账号'}
              </h2>
              <button
                type="button"
                className="acct-drawer__close"
                aria-label="关闭账号表单"
                onClick={closeEditor}
              >
                ×
              </button>
            </header>
            {editor.mode === 'new' && editorAgents.length === 0 ? (
              <p className="acc-empty-inline">还没有智能体，请先到「智能体」页添加并接入智能体后再新增账号。</p>
            ) : (
              <ProfileForm
                key={editor.mode === 'edit' ? editor.profile.id : `new-${editor.agentId ?? ''}`}
                agents={editor.mode === 'new' ? editorAgents : undefined}
                agentId={editor.mode === 'edit' ? editor.profile.agentId : editor.agentId}
                profile={editor.mode === 'edit' ? editor.profile : null}
                existingDirs={profiles.map((profile) => profile.profileDir)}
                secretMasked={
                  editor.mode === 'edit'
                    ? secretMap.get(editor.profile.id)?.masked ?? null
                    : null
                }
                busy={formBusy}
                error={formError}
                onCancel={closeEditor}
                onSubmit={submitForm}
              />
            )}
          </section>
        </div>
      )}
    </div>
  );
}
