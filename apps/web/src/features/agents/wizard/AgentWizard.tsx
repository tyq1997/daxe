import { useEffect, useMemo, useState } from 'react';
import { createApiClient, type ApiClient } from '../../../lib/api.ts';
import { buildDshInstallPlan, type InstallPlatform } from '@daex/installer';
import { AgentOnboardingWizard } from '../../onboarding/AgentOnboardingWizard.tsx';
import {
  AGENT_TYPES,
  buildCreatePayload,
  canGoNext,
  detectRequest,
  initialState,
  nextStep,
  prevStep,
  probeBadge,
  probeSummary,
  type DeviceView,
  type ProbeAgentView,
  type WizardState,
} from './model.ts';

export interface WizardApi {
  get<T>(path: string, options?: { query?: Record<string, unknown> }): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

export interface AgentWizardProps {
  api?: WizardApi;
  /** 默认展开；测试/嵌入可控制。 */
  initialOpen?: boolean;
  onCreated?: (result: unknown) => void;
}

function platform(): InstallPlatform {
  return /win/i.test(typeof navigator === 'undefined' ? '' : navigator.userAgent) ? 'windows' : 'posix';
}

export function AgentWizard({ api: apiProp, initialOpen = false, onCreated }: AgentWizardProps): JSX.Element {
  const api = useMemo(() => apiProp ?? (createApiClient() as unknown as WizardApi), [apiProp]);
  const [open, setOpen] = useState(initialOpen);
  const [wizardMode, setWizardMode] = useState<'single' | 'batch'>('single');
  const [state, setState] = useState<WizardState>(() => initialState());
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<unknown>(null);

  useEffect(() => {
    if (!open || state.mode !== 'remote' || devices.length > 0) return;
    void api
      .get<{ items?: DeviceView[] }>('/api/devices')
      .then((result) => setDevices(result.items ?? []))
      .catch(() => setDevices([]));
  }, [api, devices.length, open, state.mode]);

  const set = (patch: Partial<WizardState>): void => setState((previous) => ({ ...previous, ...patch, error: '' }));

  const goNext = (): void => {
    if (state.step === 'config') {
      void submit();
      return;
    }
    setState((previous) => nextStep(previous));
  };

  const submit = async (): Promise<void> => {
    setBusy(true);
    try {
      const payload = buildCreatePayload(state);
      const result = await api.post('/api/agents', payload);
      setCreated(result);
      setState((previous) => ({ ...previous, step: 'done' }));
      onCreated?.(result);
    } catch (error) {
      setState((previous) => ({ ...previous, error: error instanceof Error ? error.message : '创建失败' }));
    } finally {
      setBusy(false);
    }
  };

  const probe = async (): Promise<void> => {
    setBusy(true);
    try {
      if (state.mode === 'local') {
        // 真实执行本机 CLI 的 --version（服务端 detect），区分 missing/logged-out/timeout
        const result = await api.post<{
          installed: boolean;
          status: string;
          version: string | null;
          detail?: string | null;
        }>('/api/agents/detect', detectRequest(state));
        set({
          probe: [
            {
              kind: state.agentType,
              installed: result.installed,
              version: result.version,
              status: result.status,
              detail: result.detail ?? null,
            },
          ],
        });
      } else {
        const result = await api.get<{ items?: ProbeAgentView[] }>(
          `/api/devices/${encodeURIComponent(state.deviceId)}/agents`,
          { query: { refresh: 1 } },
        );
        set({ probe: result.items ?? [] });
      }
    } catch (error) {
      setState((previous) => ({ ...previous, error: error instanceof Error ? error.message : '探测失败' }));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="agent-wizard">
        <button type="button" data-testid="agent-wizard-open" onClick={() => setOpen(true)}>
          ＋ 新建 Agent（向导）
        </button>
      </div>
    );
  }

  const installPlan =
    state.agentType === 'dsh' && state.existing === false
      ? buildDshInstallPlan({
          platform: platform(),
          serverUrl: state.serverUrl || (typeof location === 'undefined' ? '' : location.origin),
          deviceName: state.name || 'daex-device',
        })
      : null;

  return (
    <section className="agent-wizard" data-testid="agent-wizard" aria-label="新建 Agent 向导">
      <header>
        <strong>新建 Agent</strong>
        <button
          type="button"
          data-testid="wizard-mode-toggle"
          onClick={() => setWizardMode((m) => (m === 'single' ? 'batch' : 'single'))}
        >
          {wizardMode === 'single' ? '切换 5 步自动接入向导' : '切换单步手动创建'}
        </button>
        <button type="button" onClick={() => setOpen(false)} aria-label="关闭向导">
          ×
        </button>
      </header>

      {wizardMode === 'batch' ? (
        <AgentOnboardingWizard
          client={api as unknown as ApiClient}
          onClose={() => setOpen(false)}
          onCompleted={(ids) => onCreated?.({ ids })}
        />
      ) : (
        <>

      {state.step === 'mode' && (
        <fieldset>
          <legend>运行位置</legend>
          {(['local', 'remote'] as const).map((mode) => (
            <label key={mode} title={mode === 'remote' ? '远程探测依赖 R2 隧道，暂未开放' : undefined}>
              <input
                type="radio"
                name="mode"
                checked={state.mode === mode}
                disabled={mode === 'remote'}
                onChange={() => set({ mode, deviceId: '' })}
                data-testid={`wizard-mode-${mode}`}
              />
              {mode === 'local' ? '本机' : '其他设备（依赖 R2 隧道，暂未开放）'}
            </label>
          ))}
        </fieldset>
      )}

      {state.step === 'device' && (
        <label>
          设备
          <select
            value={state.deviceId}
            data-testid="wizard-device"
            onChange={(event) => set({ deviceId: event.target.value, deviceName: event.target.selectedOptions[0]?.text ?? '' })}
          >
            <option value="">请选择</option>
            {devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.online === false ? '（离线）' : ''}
              </option>
            ))}
          </select>
        </label>
      )}

      {state.step === 'origin' && (
        <fieldset>
          <legend>Agent 来源</legend>
          <label>
            <input
              type="radio"
              name="origin"
              checked={state.existing === true}
              onChange={() => set({ existing: true })}
              data-testid="wizard-existing"
            />
            已有（探测已安装）
          </label>
          <label>
            <input
              type="radio"
              name="origin"
              checked={state.existing === false}
              onChange={() => set({ existing: false })}
              data-testid="wizard-new"
            />
            新建（安装并注册）
          </label>
        </fieldset>
      )}

      {state.step === 'type' && (
        <label>
          类型
          <select
            value={state.agentType}
            data-testid="wizard-type"
            onChange={(event) => set({ agentType: event.target.value as WizardState['agentType'] })}
          >
            {AGENT_TYPES.map((item) => (
              <option key={item.key} value={item.key} disabled={item.apiType}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      )}

      {state.step === 'probe' && (
        <div data-testid="wizard-probe">
          <button type="button" onClick={() => void probe()} disabled={busy}>
            {state.mode === 'remote' ? '探测设备上的 Agent' : '检查本机 Agent'}
          </button>
          <p>{probeSummary(state.probe)}</p>
          <ul>
            {state.probe.map((item) => (
              <li key={item.kind}>
                <code>{item.kind}</code>：{probeBadge(item)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.step === 'config' && (
        <div>
          <label>
            名称
            <input
              value={state.name}
              data-testid="wizard-name"
              onChange={(event) => set({ name: event.target.value })}
              placeholder="例如：本机 DSH"
            />
          </label>
          <label>
            服务端地址
            <input
              value={state.serverUrl}
              onChange={(event) => set({ serverUrl: event.target.value })}
              placeholder="https://www.daxe.online"
            />
          </label>
          {state.agentType === 'coze' && (
            <p data-testid="wizard-coze-note">扣子 Coze 暂未开放：token 必须走密钥保险库，请后续通过 API/密钥引用接入。</p>
          )}
          {installPlan && (
            <details open>
              <summary>DSH 安装助手</summary>
              <p>按顺序复制执行（失败可回滚）：</p>
              <pre data-testid="wizard-install-commands">{installPlan.commands.join('\n')}</pre>
              <p>健康检查：{installPlan.healthcheck}</p>
              <p>回滚：{installPlan.rollback.join('；')}</p>
              <p>{installPlan.retryHint}</p>
            </details>
          )}
        </div>
      )}

      {state.step === 'done' && (
        <p data-testid="wizard-done">
          Agent 已创建：{typeof created === 'object' && created && 'id' in created ? String((created as { id: unknown }).id) : '完成'}
        </p>
      )}

      {state.error && (
        <p role="alert" data-testid="wizard-error">
          {state.error}
        </p>
      )}

      <footer>
        {state.step !== 'mode' && state.step !== 'done' && (
          <button type="button" onClick={() => setState((previous) => prevStep(previous))}>
            上一步
          </button>
        )}
        {state.step !== 'done' && (
          <button type="button" onClick={goNext} disabled={busy || !canGoNext(state)} data-testid="wizard-next">
            {state.step === 'config' ? '创建 Agent' : '下一步'}
          </button>
        )}
      </footer>
        </>
      )}
    </section>
  );
}
