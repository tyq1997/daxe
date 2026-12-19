import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { codexDisplayAgents } from './logic.ts';
import type { AgentRecord } from './types.ts';
import { WorkbenchIcon } from './WorkbenchIcon.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from '../../lib/api.ts';

/**
 * TAN-11071 (D04)：添加连接向导。
 *
 * 三步：选服务/平台 → 选本机/云端/API 并填配置、授权与测试 → 核对并保存。
 * 边界：
 * - 不创建 Agent / DSH；Agent 连接只绑定已存在的 Agent；
 * - 凭据只经同源 API 写入保险库，保存响应只取引用与掩码；
 * - 未验证连接由服务端自动停用周期调度与派单；
 * - 使用原生 dialog 获得 Escape、模态焦点约束与关闭后焦点归还。
 */

export interface WizardApi {
  get<T>(path: string, options?: { query?: Record<string, unknown>; signal?: AbortSignal }): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

export interface ConnectionWizardProps {
  api?: WizardApi;
  defaultKind?: WizardKind;
  triggerLabel?: string;
  existingAgent?: Pick<AgentRecord, 'id' | 'name' | 'platformId' | 'adapterType' | 'scope'>;
  onSaved?: (result: SavedConnection) => void;
}

type WizardKind = 'models' | 'agents';
type Mode = 'local' | 'cloud' | 'api';

interface SavedConnection {
  id: string;
  kind: WizardKind;
  ref: string;
  masked: string | null;
  status: string;
  schedulingPaused: boolean;
}

interface AgentOption {
  id: string;
  name: string;
}

interface WizardState {
  step: 0 | 1 | 2 | 3;
  kind: WizardKind;
  platform: string;
  mode: Mode;
  name: string;
  baseUrl: string;
  model: string;
  agentId: string;
  sessionKey: string;
  credential: string;
  accountRef: string;
  testResult: string;
  error: string;
  busy: boolean;
}

const PLATFORMS: Record<WizardKind, Array<{ id: string; label: string }>> = {
  models: [
    { id: 'openai-compatible', label: 'OpenAI 兼容网关' },
    // TAN-11053：自托管端点同样走 OpenAI 兼容报文，协议名区分端点默认值与能力说明。
    { id: 'ollama', label: 'Ollama（本机）' },
    { id: 'lmstudio', label: 'LM Studio（本机）' },
    { id: 'anthropic', label: 'Anthropic Messages' },
    { id: 'google', label: 'Google AI' },
    { id: 'dashscope', label: 'DashScope / 方舟' },
  ],
  agents: [
    { id: 'codex', label: 'Codex' },
    { id: 'claude-code', label: 'Claude Code' },
    { id: 'workbuddy', label: 'WorkBuddy' },
    { id: 'coze', label: '扣子' },
    { id: 'dsh', label: 'DSH（仅绑定已有实例）' },
  ],
};

/** 与服务端 lib/self-hosted.ts 的 NO_KEY_PROTOCOLS 保持一致。 */
const NO_KEY_PLATFORMS = new Set(['openai-compatible', 'ollama', 'lmstudio']);
const SELF_HOSTED_BASE_URLS: Record<string, string> = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
};

const MODES: Array<{ id: Mode; label: string }> = [
  { id: 'local', label: '本机' },
  { id: 'cloud', label: '云端' },
  { id: 'api', label: 'API' },
];

const STEP_TITLES = ['选择连接类型与平台', '填写配置、授权与测试', '核对并保存', '连接已保存'];

function initialState(defaultKind: WizardKind): WizardState {
  return {
    step: 0,
    kind: defaultKind,
    platform: '',
    mode: 'cloud',
    name: '',
    baseUrl: '',
    model: '',
    agentId: '',
    sessionKey: '',
    credential: '',
    accountRef: '',
    testResult: '尚未测试',
    error: '',
    busy: false,
  };
}

function safeText(value: unknown, fallback = '未返回'): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

export function ConnectionWizard({
  api: apiProp, defaultKind = 'models', triggerLabel = '添加连接', existingAgent, onSaved,
}: ConnectionWizardProps): JSX.Element {
  const api = useMemo(
    () => apiProp ?? (createApiClient({ onError: () => {} }) as unknown as WizardApi),
    [apiProp],
  );
  const openerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<WizardState>(() => initialState(defaultKind));
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [saved, setSaved] = useState<SavedConnection | null>(null);

  const set = (patch: Partial<WizardState>): void => {
    setState((previous) => ({ ...previous, ...patch, error: '' }));
  };

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-testid="d04-close"]')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const focusTarget =
      state.step === 0
        ? '[data-testid="d04-platform"]'
        : state.step === 1
          ? existingAgent ? '[data-testid="d04-session-key"]' : '[data-testid="d04-name"]'
          : state.step === 2
            ? '[data-testid="d04-save"]'
            : '[data-testid="d04-close"]';
    dialogRef.current?.querySelector<HTMLElement>(focusTarget)?.focus();
  }, [existingAgent, open, state.step]);

  const pickAgent = open && !existingAgent && state.kind === 'agents';
  const registryRevision = useAgentRegistryRevision(pickAgent);
  useEffect(() => {
    if (!pickAgent) return;
    const controller = new AbortController();
    void api
      .get<{ items?: AgentRecord[] }>('/api/agents', { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const items = codexDisplayAgents(body.items ?? []).items;
        setAgents(items.map(({ id, name }) => ({ id, name })));
        setState((previous) => previous.agentId && !items.some(({ id }) => id === previous.agentId)
          ? { ...previous, agentId: '' } : previous);
      })
      .catch(() => { if (!controller.signal.aborted) setAgents([]); });
    return () => controller.abort();
  }, [api, pickAgent, registryRevision]);

  const close = (): void => {
    dialogRef.current?.close();
  };

  const handleClose = (): void => {
    setOpen(false);
    setState((previous) => ({ ...previous, credential: '', busy: false }));
    openerRef.current?.focus();
  };

  const validate = (): string => {
    if (state.step === 0 && !state.platform) return '请选择模型服务或 Agent 平台';
    if (state.step === 1) {
      if (!state.name.trim()) return '请填写连接名称';
      if (state.kind === 'models' && !state.baseUrl.trim()) return '请填写服务地址';
      if (state.kind === 'models' && !/^https?:\/\//i.test(state.baseUrl.trim())) {
        return '服务地址必须以 http:// 或 https:// 开头';
      }
      if (state.kind === 'agents' && !state.agentId) return '请选择已存在的 Agent；向导不会自动创建 Agent';
      if (state.kind === 'agents' && !state.sessionKey.trim()) return '请填写会话名称';
      const noKeyModel = state.kind === 'models' && NO_KEY_PLATFORMS.has(state.platform);
      if (!state.credential.trim() && !state.accountRef.trim() && !noKeyModel) {
        return '请填写凭据或已有凭据引用';
      }
      if (state.credential.trim() && state.credential.trim().length < 8) return '凭据至少 8 个字符';
    }
    return '';
  };

  const testConnection = async (): Promise<void> => {
    const reason = validate();
    if (reason) {
      setState((previous) => ({ ...previous, error: reason }));
      return;
    }
    set({ busy: true });
    try {
      if (state.kind === 'models') {
        // Ollama/LM Studio 走 OpenAI 兼容报文，旧 provider 探测入口统一映射为 openai。
        const provider = NO_KEY_PLATFORMS.has(state.platform) ? 'openai' : state.platform;
        const result = await api.post<{
          ok?: boolean;
          latencyMs?: number;
          error?: { message?: string };
        }>(`/api/providers/${encodeURIComponent(provider)}/test`, {
          ...(state.credential.trim() ? { key: state.credential.trim() } : {}),
          baseUrl: state.baseUrl.trim(),
          ...(state.model.trim() ? { model: state.model.trim() } : {}),
        });
        set({
          testResult: result.ok
            ? `测试通过（${result.latencyMs ?? 0} ms）`
            : `测试失败：${result.error?.message ?? '上游未通过'}`,
        });
      } else {
        await api.post(`/api/agents/${encodeURIComponent(state.agentId)}/probe`, {});
        set({ testResult: '已提交连接探测，最终状态以连接详情为准' });
      }
    } catch (cause) {
      set({ testResult: `测试未通过：${cause instanceof Error ? cause.message : '请求失败'}` });
    } finally {
      setState((previous) => ({ ...previous, busy: false }));
    }
  };

  const save = async (): Promise<void> => {
    set({ busy: true });
    try {
      let body: SavedConnection | null = null;
      if (state.kind === 'models') {
        body = await api.post('/api/model-connections', {
          name: state.name.trim(),
          scope: 'personal',
          protocol: state.platform,
          baseUrl: state.baseUrl.trim(),
          credential: state.credential.trim(),
          ...(state.model.trim() ? { modelAliases: { default: state.model.trim() } } : {}),
        });
      } else {
        body = await api.post('/api/agent-connections/wizard', {
          agentId: state.agentId,
          platformId: state.platform,
          mode: state.mode,
          deviceId: state.mode === 'local' ? '本机' : state.mode === 'cloud' ? '云电脑 Worker' : '云 API',
          sessionKey: state.sessionKey.trim(),
          scope: 'personal',
          ...(state.credential.trim()
            ? { credential: state.credential.trim() }
            : { accountRef: state.accountRef.trim() }),
        });
      }
      // 只保留安全字段：即使响应意外带了其它字段，也不进入渲染树。
      const raw = (body ?? {}) as unknown as Record<string, unknown>;
      const safe: SavedConnection = {
        id: safeText(raw['id']),
        kind: state.kind,
        ref: safeText(raw['credentialRef'] ?? raw['accountRef'], '未提供'),
        masked: typeof raw['masked'] === 'string' ? raw['masked'] : null,
        status: state.kind === 'models' ? '未测试' : '未验证',
        schedulingPaused: true,
      };
      setSaved(safe);
      setState((previous) => ({ ...previous, step: 3, credential: '', busy: false }));
      onSaved?.(safe);
    } catch (cause) {
      setState((previous) => ({
        ...previous,
        error: cause instanceof Error ? cause.message : '保存失败，请重试',
        busy: false,
      }));
    }
  };

  const next = (): void => {
    const reason = validate();
    if (reason) {
      setState((previous) => ({ ...previous, error: reason }));
      return;
    }
    if (state.step === 2) {
      void save();
      return;
    }
    setState((previous) => ({ ...previous, step: (previous.step + 1) as WizardState['step'], error: '' }));
  };

  const previous = (): void => {
    setState((value) => ({ ...value, step: Math.max(existingAgent ? 1 : 0, value.step - 1) as WizardState['step'], error: '' }));
  };

  const platformLabel = PLATFORMS[state.kind].find((item) => item.id === state.platform)?.label ?? state.platform;
  const modeLabel = MODES.find((item) => item.id === state.mode)?.label ?? state.mode;

  return (
    <div className="d04-wizard-host">
      <button
        type="button"
        ref={openerRef}
        className="d04-add"
        data-testid="d04-add-connection"
        onClick={() => {
          setSaved(null);
          setAgents([]);
          setState(existingAgent ? {
            ...initialState('agents'),
            step: 1,
            platform: existingAgent.adapterType === 'dsh' ? 'dsh'
              : existingAgent.adapterType === 'claude' ? 'claude-code'
              : existingAgent.platformId ?? existingAgent.adapterType,
            mode: existingAgent.scope === 'local' ? 'local' : 'cloud',
            name: existingAgent.name,
            agentId: existingAgent.id,
          } : initialState(defaultKind));
          setOpen(true);
        }}
      >
        <WorkbenchIcon name="add" />{triggerLabel}
      </button>

      {open && (
        <dialog
          ref={dialogRef}
          className="d04-dialog"
          data-testid="d04-dialog"
          aria-labelledby="d04-title"
          onClose={handleClose}
          onCancel={() => dialogRef.current?.close()}
        >
          <form onSubmit={(event) => { event.preventDefault(); next(); }}>
            <header className="d04-dialog-head">
              <div>
                <h2 id="d04-title">{triggerLabel}</h2>
                <p className="muted">{STEP_TITLES[state.step]}（{existingAgent ? `${state.step}/3` : `${state.step + 1}/4`}）</p>
              </div>
              <button
                type="button"
                className="d04-close"
                data-testid="d04-close"
                aria-label="关闭向导"
                onClick={close}
              >
                ×
              </button>
            </header>

            {state.step === 0 && (
              <div className="d04-fields">
                <div className="d04-choices" role="group" aria-label="连接类型">
                  {(['models', 'agents'] as const).map((kind) => (
                    <button
                      type="button"
                      key={kind}
                      data-testid={`d04-kind-${kind}`}
                      aria-pressed={state.kind === kind}
                      onClick={() => setState((value) => ({ ...value, kind, platform: '', error: '' }))}
                    >
                      {kind === 'models' ? '模型服务' : 'Agent 平台'}
                    </button>
                  ))}
                </div>
                <label>
                  <span>{state.kind === 'models' ? '模型服务' : 'Agent 平台'}</span>
                  <select
                    data-testid="d04-platform"
                    value={state.platform}
                    onChange={(event) => {
                      const platform = event.target.value;
                      const defaultUrl = state.kind === 'models' ? SELF_HOSTED_BASE_URLS[platform] : undefined;
                      set({
                        platform,
                        ...(defaultUrl && !state.baseUrl ? { baseUrl: defaultUrl } : {}),
                      });
                    }}
                  >
                    <option value="">请选择</option>
                    {PLATFORMS[state.kind].map((item) => (
                      <option key={item.id} value={item.id}>{item.label}</option>
                    ))}
                  </select>
                </label>
                <p className="muted" data-testid="d04-no-implicit">
                  向导不会自动创建 Agent 或 DSH；Agent 连接仅绑定已有实例。
                </p>
              </div>
            )}

            {state.step === 1 && (
              <div className="d04-fields">
                <label>
                  <span>接入方式</span>
                  <select
                    data-testid="d04-mode"
                    value={state.mode}
                    onChange={(event) => set({ mode: event.target.value as Mode })}
                  >
                    {MODES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </select>
                </label>
                {!existingAgent && <label>
                  <span>连接名称</span>
                  <input
                    required
                    data-testid="d04-name"
                    value={state.name}
                    maxLength={80}
                    onChange={(event) => set({ name: event.target.value })}
                  />
                </label>}
                {state.kind === 'models' ? (
                  <>
                    <label>
                      <span>服务地址</span>
                      <input
                        required
                        type="url"
                        data-testid="d04-base-url"
                        placeholder="https://gateway.example.test/v1"
                        value={state.baseUrl}
                        onChange={(event) => set({ baseUrl: event.target.value })}
                      />
                    </label>
                    <label>
                      <span>模型别名（可选）</span>
                      <input
                        data-testid="d04-model"
                        value={state.model}
                        onChange={(event) => set({ model: event.target.value })}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    {!existingAgent && <label>
                      <span>已有 Agent</span>
                      <select
                        required
                        data-testid="d04-agent"
                        value={state.agentId}
                        onChange={(event) => set({ agentId: event.target.value })}
                      >
                        <option value="">请选择</option>
                        {agents.map((agent) => (
                          <option key={agent.id} value={agent.id}>{agent.name}</option>
                        ))}
                      </select>
                    </label>}
                    <label>
                      <span>会话名称</span>
                      <input
                        required
                        data-testid="d04-session-key"
                        value={state.sessionKey}
                        onChange={(event) => set({ sessionKey: event.target.value })}
                      />
                    </label>
                  </>
                )}
                <label>
                  <span>
                    凭据（写入保险库，保存后不可回显）
                    {state.kind === 'models' && NO_KEY_PLATFORMS.has(state.platform) ? '；本机端点可留空' : ''}
                  </span>
                  <input
                    type="password"
                    autoComplete="off"
                    data-testid="d04-credential"
                    value={state.credential}
                    onChange={(event) => set({ credential: event.target.value })}
                  />
                </label>
                <label>
                  <span>或使用已有凭据引用（可选）</span>
                  <input
                    data-testid="d04-account-ref"
                    value={state.accountRef}
                    onChange={(event) => set({ accountRef: event.target.value })}
                  />
                </label>
                <div className="d04-test-row">
                  <button type="button" data-testid="d04-test" disabled={state.busy} onClick={() => void testConnection()}>
                    测试连接
                  </button>
                  <span data-testid="d04-test-result" role="status">{state.testResult}</span>
                </div>
              </div>
            )}

            {state.step === 2 && (
              <dl className="d04-review" data-testid="d04-review">
                <div><dt>类型</dt><dd>{state.kind === 'models' ? '模型服务' : 'Agent 平台'}</dd></div>
                <div><dt>平台</dt><dd>{platformLabel}</dd></div>
                <div><dt>接入方式</dt><dd>{modeLabel}</dd></div>
                <div><dt>名称</dt><dd>{state.name}</dd></div>
                <div><dt>配置</dt><dd>{state.kind === 'models' ? state.baseUrl : state.agentId}</dd></div>
                <div><dt>授权</dt><dd>{state.credential.trim() ? '凭据将写入保险库' : `引用 ${state.accountRef}`}</dd></div>
                <div><dt>测试结果</dt><dd>{state.testResult}</dd></div>
              </dl>
            )}

            {state.step === 3 && saved && (
              <dl className="d04-review" data-testid="d04-result">
                <div><dt>连接 ID</dt><dd>{saved.id}</dd></div>
                <div><dt>凭据引用</dt><dd>{saved.ref}</dd></div>
                <div><dt>掩码</dt><dd>{saved.masked ?? '未提供'}</dd></div>
                <div><dt>验证状态</dt><dd>{saved.status}</dd></div>
                <div><dt>调度</dt><dd>{saved.schedulingPaused ? '已自动停用周期调度与派单' : '未改动'}</dd></div>
              </dl>
            )}

            {state.error && <p className="d04-error" role="alert" data-testid="d04-error">{state.error}</p>}

            <footer className="d04-dialog-actions">
              <button type="button" data-testid="d04-cancel" onClick={close}>
                {state.step === 3 ? '完成' : '取消'}
              </button>
              {state.step > (existingAgent ? 1 : 0) && state.step < 3 && (
                <button type="button" data-testid="d04-back" onClick={previous}>上一步</button>
              )}
              {state.step < 3 && (
                <button
                  type="submit"
                  className="is-primary"
                  data-testid={state.step === 2 ? 'd04-save' : 'd04-next'}
                  disabled={state.busy}
                >
                  {state.step === 2 ? '保存连接' : '下一步'}
                </button>
              )}
              {state.step === 3 && (
                <button type="button" className="is-primary" data-testid="d04-done" onClick={close}>关闭</button>
              )}
            </footer>
          </form>
        </dialog>
      )}
    </div>
  );
}
