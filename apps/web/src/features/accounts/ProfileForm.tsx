import { useEffect, useId, useState, type FormEvent } from 'react';
import {
  ACCOUNT_PROVIDER_LABEL,
  accountProviderForAgent,
  defaultBillingForProvider,
  suggestProfileDir,
  type AccountAgentRef,
  type AccountProfile,
  type AccountProvider,
  type BillingType,
  type SessionShareMode,
} from './model.ts';

export interface ProfileFormSubmit {
  agentId: string;
  provider: AccountProvider;
  label: string;
  profileDir: string;
  sessionShareMode: SessionShareMode;
  billingType: BillingType;
  priority: number;
  /** 仅当用户输入了新密钥时出现；提交后立即从表单状态清除，绝不回显。 */
  apiKey?: string;
}

export interface ProfileFormProps {
  /** 固定所属智能体（账号池抽屉内）。传了 `agents` 时作为下拉初值。 */
  agentId?: string;
  agents?: readonly AccountAgentRef[];
  profile?: AccountProfile | null;
  existingDirs: readonly string[];
  /** 已存在密钥时只给掩码文案，例如 `sk-…abcd`。 */
  secretMasked?: string | null;
  busy?: boolean;
  error?: string;
  onCancel(): void;
  onSubmit(values: ProfileFormSubmit): void | Promise<void>;
}

/**
 * 新增 / 编辑 Profile 的内联表单（抽屉内联展开，也用于账户用量页的新增弹层）。
 * 风险提示、默认值、API Key 密码框按 TAN-11217 设计规范。
 */
export function ProfileForm({
  agentId: fixedAgentId,
  agents,
  profile,
  existingDirs,
  secretMasked,
  busy = false,
  error = '',
  onCancel,
  onSubmit,
}: ProfileFormProps): JSX.Element {
  const baseId = useId();
  const initialAgentId = profile?.agentId ?? fixedAgentId ?? agents?.[0]?.id ?? '';
  const agentOf = (id: string): AccountAgentRef | undefined =>
    agents?.find((agent) => agent.id === id);
  const initialProvider =
    profile?.provider ??
    accountProviderForAgent(agentOf(initialAgentId) ?? { adapterType: null, platformId: null });
  const [agentId, setAgentId] = useState(initialAgentId);
  const [provider, setProvider] = useState<AccountProvider>(initialProvider);
  const [label, setLabel] = useState(profile?.label ?? '');
  const [billingType, setBillingType] = useState<BillingType>(
    profile?.billingType ?? defaultBillingForProvider(initialProvider),
  );
  const [profileDir, setProfileDir] = useState(
    profile?.profileDir ?? suggestProfileDir(initialAgentId, initialProvider, existingDirs),
  );
  const [dirTouched, setDirTouched] = useState(Boolean(profile));
  const [sessionShareMode, setSessionShareMode] = useState<SessionShareMode>(
    profile?.sessionShareMode ?? 'shared',
  );
  const [priority, setPriority] = useState(String(profile?.priority ?? 100));
  const [apiKey, setApiKey] = useState('');
  const [localError, setLocalError] = useState('');

  // 新建时，智能体 / provider 变化后自动给出新的默认建议路径（用户手改过则不覆盖）。
  useEffect(() => {
    if (profile || dirTouched) return;
    setProfileDir(suggestProfileDir(agentId, provider, existingDirs));
  }, [agentId, provider, dirTouched, existingDirs, profile]);

  const switchAgent = (nextAgentId: string): void => {
    setAgentId(nextAgentId);
    const nextProvider = accountProviderForAgent(
      agentOf(nextAgentId) ?? { adapterType: null, platformId: null },
    );
    setProvider(nextProvider);
    if (!profile) setBillingType(defaultBillingForProvider(nextProvider));
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const cleanLabel = label.trim();
    const cleanDir = profileDir.trim();
    if (!agentId) {
      setLocalError('请选择所属智能体');
      return;
    }
    if (!cleanLabel) {
      setLocalError('账号标签不能为空');
      return;
    }
    if (!cleanDir) {
      setLocalError('隔离目录 profileDir 不能为空');
      return;
    }
    if (/\.\.(?:[\\/]|$)/.test(cleanDir) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleanDir)) {
      setLocalError('隔离目录不能包含 .. 目录穿越或 URL');
      return;
    }
    const priorityNumber = Number(priority);
    if (!Number.isInteger(priorityNumber) || priorityNumber < 0 || priorityNumber > 10_000) {
      setLocalError('优先级需为 0–10000 的整数');
      return;
    }
    const cleanKey = apiKey.trim();
    if (cleanKey && cleanKey.length < 8) {
      setLocalError('API Key 至少 8 位');
      return;
    }
    setLocalError('');
    void onSubmit({
      agentId,
      provider,
      label: cleanLabel,
      profileDir: cleanDir,
      sessionShareMode,
      billingType,
      priority: priorityNumber,
      ...(cleanKey ? { apiKey: cleanKey } : {}),
    });
  };

  const shownError = localError || error;

  return (
    <form className="acct-form" aria-label={profile ? `编辑账号 ${profile.label}` : '添加账号'} onSubmit={submit} noValidate>
      <div className="acct-form__grid">
        {agents && agents.length > 0 && (
          <label className="acct-field acct-field--wide" htmlFor={`${baseId}-agent`}>
            <span>所属智能体</span>
            <select
              id={`${baseId}-agent`}
              value={agentId}
              disabled={Boolean(profile) || busy}
              onChange={(event) => switchAgent(event.target.value)}
            >
              {!agentOf(agentId) && agentId && <option value={agentId}>{agentId}</option>}
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="acct-field acct-field--wide" htmlFor={`${baseId}-label`}>
          <span>
            账号标签 <em aria-hidden="true">*</em>
          </span>
          <input
            id={`${baseId}-label`}
            name="label"
            value={label}
            maxLength={120}
            required
            placeholder="如 Codex-主号"
            disabled={busy}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <label className="acct-field" htmlFor={`${baseId}-billing`}>
          <span>计费类型</span>
          <select
            id={`${baseId}-billing`}
            name="billingType"
            value={billingType}
            disabled={busy}
            onChange={(event) => setBillingType(event.target.value as BillingType)}
          >
            <option value="subscription">订阅制（subscription）</option>
            <option value="api_key">按量 API Key（api_key）</option>
          </select>
        </label>
        <label className="acct-field" htmlFor={`${baseId}-session`}>
          <span>会话共享模式</span>
          <select
            id={`${baseId}-session`}
            name="sessionShareMode"
            value={sessionShareMode}
            disabled={busy}
            onChange={(event) => setSessionShareMode(event.target.value as SessionShareMode)}
          >
            <option value="shared">共享 sessions/</option>
            <option value="isolated">独立会话</option>
          </select>
        </label>
        <label className="acct-field" htmlFor={`${baseId}-priority`}>
          <span>优先级（数字越小越主力）</span>
          <input
            id={`${baseId}-priority`}
            name="priority"
            type="number"
            min={0}
            max={10_000}
            step={1}
            value={priority}
            disabled={busy}
            onChange={(event) => setPriority(event.target.value)}
          />
        </label>
        <label className="acct-field acct-field--wide" htmlFor={`${baseId}-dir`}>
          <span>隔离目录 profileDir</span>
          <span className="acct-field__row">
            <input
              id={`${baseId}-dir`}
              name="profileDir"
              value={profileDir}
              maxLength={1024}
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              onChange={(event) => {
                setDirTouched(true);
                setProfileDir(event.target.value);
              }}
            />
            <button
              type="button"
              className="lw-secondary"
              disabled={busy}
              onClick={() => {
                setDirTouched(false);
                setProfileDir(suggestProfileDir(agentId, provider, existingDirs));
              }}
            >
              重新生成建议
            </button>
          </span>
          <small>
            {profileDir.trim().startsWith('accounts/') ? '相对账号目录根；' : ''}
            每个 Profile 独立目录，互不重叠；登录态只留在该目录内。
          </small>
        </label>
        {billingType === 'api_key' && (
          <label className="acct-field acct-field--wide" htmlFor={`${baseId}-apikey`}>
            <span>API Key（密码框，提交后加密存储）</span>
            <input
              id={`${baseId}-apikey`}
              name="apiKey"
              type="password"
              value={apiKey}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={profile && secretMasked ? '留空保持当前密钥' : '输入 API Key'}
              disabled={busy}
              onChange={(event) => setApiKey(event.target.value)}
            />
            <small>
              {secretMasked
                ? `已加密保存 · ${secretMasked}（留空保持不变）`
                : 'AES-256-GCM 加密存入保险库，接口只返回掩码，绝不回显明文。'}
            </small>
          </label>
        )}
      </div>
      {shownError && (
        <p className="acct-form__error" role="alert">
          {shownError}
        </p>
      )}
      <p className="acct-form__hint">
        采用原生 CLI + Profile 目录隔离，不反代 OAuth；消费级订阅同机自动串行执行。
      </p>
      <div className="acct-form__actions">
        <button type="button" className="lw-secondary" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="lw-primary" disabled={busy}>
          {busy ? '保存中…' : profile ? '保存修改' : '添加账号'}
        </button>
      </div>
    </form>
  );
}

/** 表单里 provider 的人读标签（供组件外部展示/测试）。 */
export function providerLabel(provider: AccountProvider): string {
  return ACCOUNT_PROVIDER_LABEL[provider] ?? provider;
}
