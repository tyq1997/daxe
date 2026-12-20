import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { findAgentPlatform } from '@daex/core/agent-platforms';
import { buildAgentInstallGuide } from '@daex/installer';
import type { ApiClient } from '../../lib/api.ts';
import { AgentHealthMatrix, type AgentHealthDimensionData, type AgentHealthMatrixData } from '../agents/AgentHealthMatrix.tsx';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import type { InstalledAgent } from '../agents/types.ts';

interface PresetItem {
  key: string;
  name: string;
  localCli: boolean;
  command: string | null;
}

export interface DetectedCandidate {
  presetKey: string;
  id: string;
  name: string;
  installed: boolean;
  authenticated: boolean;
  alreadyConnected?: boolean;
  status: InstalledAgent['status'];
  version: string | null;
  command: string | null;
  detail: string | null;
  roleSuggestion: string;
}

export interface PipelineProgress {
  presetKey: string;
  name: string;
  agentId: string | null;
  stage: 'pending' | 'running' | 'done' | 'warn' | 'fail';
  stepLabel: string;
  elapsedMs: number | null;
  error: string | null;
}

export interface AgentOnboardingWizardProps {
  client: ApiClient;
  teamId?: string | null;
  onClose?: () => void;
  onCompleted?: (createdAgentIds: string[]) => void;
  onNavigate?: (hash: string) => void;
}

const WIZARD_STEPS = [
  { num: 1, label: '1. 自动检测' },
  { num: 2, label: '2. 选择智能体' },
  { num: 3, label: '3. 配置与验证' },
  { num: 4, label: '4. 6 维核验' },
  { num: 5, label: '5. 开始使用' },
] as const;

interface ExistingAgentSummary {
  id: string;
  platformId?: string | null;
  adapterType?: string | null;
  scope?: string | null;
  deviceId?: string | null;
}

function canonicalLocalKey(value?: string | null): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'deepseek-harness' || normalized === 'dsh') return 'dsh';
  if (normalized === 'anti-gravity' || normalized === 'antigravity') return 'antigravity';
  if (['codex', 'claude', 'gemini', 'workbuddy', 'trae', 'grok'].includes(normalized)) return normalized;
  return null;
}

function defaultRoleFor(key: string): string {
  if (key === 'dsh') return '代码实现 · 副驾协作';
  if (key === 'codex') return '代码实现 · 自动化执行';
  if (key === 'claude') return '架构规划 · 代码审查';
  if (key === 'antigravity' || key === 'anti-gravity') return '全栈协同 · 复杂规划';
  if (key === 'workbuddy') return '桌面助理 · 对话执行';
  if (key === 'trae') return '代码实现 · ACP 协作';
  if (key === 'grok') return '代码分析 · 对话执行';
  return '通用执行 · 对话协作';
}

function buildFallbackMatrix(agentId: string, candidate: DetectedCandidate, error: string | null): AgentHealthMatrixData {
  return {
    agentId,
    aggregateCode: candidate.installed && candidate.authenticated ? 'login_only' : 'unavailable',
    aggregateLabel: candidate.installed && candidate.authenticated ? '仅已登录 · 未验证' : '不可用',
    aggregateTone: candidate.installed && candidate.authenticated ? 'active' : 'blocked',
    allReady: false,
    okCount: (candidate.installed ? 1 : 0) + (candidate.authenticated ? 1 : 0),
    totalCount: 6,
    updatedAt: new Date().toISOString(),
    dimensions: [
      {
        key: 'installed',
        label: '已安装',
        status: candidate.installed ? 'ok' : 'fail',
        summary: candidate.installed ? (candidate.version ?? 'CLI 已安装') : '未检测到',
        detail: candidate.detail,
        lastCheckedAt: new Date().toISOString(),
        fixAction: candidate.installed ? null : { label: '查看安装指引', action: 'install' },
      },
      {
        key: 'authenticated',
        label: '已登录',
        status: candidate.authenticated ? 'ok' : 'fail',
        summary: candidate.authenticated ? '账号已鉴权' : '未登录 / 待鉴权',
        detail: error ?? candidate.detail,
        lastCheckedAt: new Date().toISOString(),
        fixAction: candidate.authenticated ? null : { label: '去登录', action: 'login' },
      },
      {
        key: 'sessionReady',
        label: '可以会话',
        status: 'unknown',
        summary: '待实测（禁止标绿）',
        detail: error ?? '尚未完成真实会话探活',
        lastCheckedAt: null,
        fixAction: { label: '立即探活', action: 'probe' },
      },
      {
        key: 'taskReady',
        label: '可以执行任务',
        status: 'unknown',
        summary: '待实测',
        detail: null,
        lastCheckedAt: null,
        fixAction: { label: '立即检测', action: 'recheck' },
      },
      {
        key: 'mcpHealthy',
        label: 'MCP 正常',
        status: 'unknown',
        summary: '未写入配置',
        detail: null,
        lastCheckedAt: null,
        fixAction: { label: '写入 MCP', action: 'configure_mcp' },
      },
      {
        key: 'memorySync',
        label: '记忆同步正常',
        status: 'unknown',
        summary: '待实测',
        detail: null,
        lastCheckedAt: null,
        fixAction: { label: '一键配置', action: 'configure_memory' },
      },
    ],
  };
}

/**
 * TAN-11194：5 步零门槛智能体接入向导（严格对照 docs/design/workbench-ui/02-onboarding-and-health.md）。
 */
export function AgentOnboardingWizard({
  client,
  teamId,
  onClose,
  onCompleted,
  onNavigate,
}: AgentOnboardingWizardProps): JSX.Element {
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const [scanBusy, setScanBusy] = useState(true);
  const [scanDone, setScanDone] = useState(0);
  const [scanTotal, setScanTotal] = useState(0);
  const [scanError, setScanError] = useState('');
  const [candidates, setCandidates] = useState<DetectedCandidate[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [manualKey, setManualKey] = useState('codex');
  const [manualCommand, setManualCommand] = useState('');
  const [manualError, setManualError] = useState('');
  const [pipelines, setPipelines] = useState<Record<string, PipelineProgress>>({});
  const [matrices, setMatrices] = useState<Record<string, AgentHealthMatrixData>>({});
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [fixNotice, setFixNotice] = useState('');
  const scanGen = useRef(0);
  const scanController = useRef<AbortController>();

  const runScan = useCallback(async () => {
    const gen = ++scanGen.current;
    scanController.current?.abort();
    const controller = new AbortController();
    scanController.current = controller;
    setScanBusy(true);
    setScanError('');
    setScanDone(0);
    try {
      const [{ items: presets }, existingRes] = await Promise.all([
        client.get<{ items: PresetItem[] }>('/api/agents/presets', { signal: controller.signal }),
        client
          .get<{ items: ExistingAgentSummary[] }>('/api/agents', {
            signal: controller.signal,
            headers: agentTeamHeaders(teamId),
          })
          .catch(() => ({ items: [] as ExistingAgentSummary[] })),
      ]);
      if (gen !== scanGen.current) return;
      const connectedLocalKeys = new Set<string>();
      for (const existing of existingRes.items ?? []) {
        if (existing.scope === 'remote' || existing.deviceId || existing.adapterType === 'external') continue;
        const fromPlatform = canonicalLocalKey(existing.platformId);
        if (fromPlatform) connectedLocalKeys.add(fromPlatform);
        const fromAdapter = canonicalLocalKey(existing.adapterType);
        if (fromAdapter) connectedLocalKeys.add(fromAdapter);
      }
      const localPresets: PresetItem[] = presets.filter((p) => (p.localCli && p.command) || p.key === 'workbuddy');
      for (const extraId of ['trae', 'grok'] as const) {
        if (localPresets.some((p) => p.key === extraId)) continue;
        const platform = findAgentPlatform(extraId);
        if (platform?.localCli && platform.command) {
          localPresets.push({
            key: extraId,
            name: platform.label,
            localCli: true,
            command: platform.command,
          });
        }
      }
      setScanTotal(localPresets.length);

      const detected: DetectedCandidate[] = [];
      await Promise.allSettled(
        localPresets.map(async (preset) => {
          const canonical = canonicalLocalKey(preset.key);
          const alreadyConnected = Boolean(canonical && connectedLocalKeys.has(canonical));
          try {
            const res = await client.post<{ items: InstalledAgent[] }>(
              '/api/agents/detect-installed',
              { presetKey: preset.key },
              { timeoutMs: 25_000, signal: controller.signal },
            );
            const item = res.items?.[0];
            if (item) {
              const installed = item.status !== 'missing';
              const authenticated = item.status === 'connected' || item.status === 'installed';
              detected.push({
                presetKey: preset.key,
                id: item.id || preset.key,
                name: item.name || preset.name,
                installed,
                authenticated,
                alreadyConnected,
                status: item.status,
                version: item.version ?? null,
                command: item.command ?? preset.command,
                detail: item.detail ?? null,
                roleSuggestion: defaultRoleFor(preset.key),
              });
            }
          } catch {
            detected.push({
              presetKey: preset.key,
              id: preset.key,
              name: preset.name,
              installed: false,
              authenticated: false,
              alreadyConnected,
              status: 'missing',
              version: null,
              command: preset.command,
              detail: '检测超时或失败',
              roleSuggestion: defaultRoleFor(preset.key),
            });
          } finally {
            if (gen === scanGen.current) {
              setScanDone((prev) => prev + 1);
            }
          }
        }),
      );

      if (gen !== scanGen.current) return;
      detected.sort(
        (a, b) =>
          Number(b.installed && !b.alreadyConnected) - Number(a.installed && !a.alreadyConnected) ||
          Number(b.authenticated && !b.alreadyConnected) - Number(a.authenticated && !a.alreadyConnected) ||
          Number(b.installed) - Number(a.installed) ||
          Number(b.authenticated) - Number(a.authenticated),
      );
      setCandidates(detected);
      setSelectedKeys(
        detected.filter((c) => c.installed && c.authenticated && !c.alreadyConnected).map((c) => c.presetKey),
      );
    } catch (err) {
      if (gen === scanGen.current) {
        setScanError(err instanceof Error ? err.message : '自动扫描失败，请重试');
      }
    } finally {
      if (gen === scanGen.current) {
        setScanBusy(false);
      }
    }
  }, [client, teamId]);

  useEffect(() => {
    void runScan();
    return () => {
      scanGen.current++;
      scanController.current?.abort();
    };
  }, [runScan]);

  const handleManualDetect = async (): Promise<void> => {
    if (!manualCommand.trim()) {
      setManualError('请输入可执行文件路径或命令名');
      return;
    }
    setManualError('');
    try {
      const res = await client.post<{
        installed: boolean;
        status: string;
        version: string | null;
        detail?: string | null;
      }>('/api/agents/detect', { command: manualCommand.trim() });
      const authenticated = res.status === 'ok';
      setCandidates((prev) => {
        const next = prev.filter((c) => c.presetKey !== manualKey);
        return [
          {
            presetKey: manualKey,
            id: manualKey,
            name: manualKey.toUpperCase(),
            installed: res.installed,
            authenticated,
            status: authenticated ? 'connected' : res.status === 'logged-out' ? 'unauthenticated' : 'missing',
            version: res.version,
            command: manualCommand.trim(),
            detail: res.detail ?? null,
            roleSuggestion: defaultRoleFor(manualKey),
          },
          ...next,
        ];
      });
      if (res.installed && !selectedKeys.includes(manualKey)) {
        setSelectedKeys((prev) => [...prev, manualKey]);
      }
    } catch (err) {
      setManualError(err instanceof Error ? err.message : '手动探测失败');
    }
  };

  const toggleSelect = (key: string): void => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const runOnboardOne = useCallback(
    async (candidate: DetectedCandidate): Promise<void> => {
      const started = Date.now();
      setPipelines((prev) => ({
        ...prev,
        [candidate.presetKey]: {
          presetKey: candidate.presetKey,
          name: candidate.name,
          agentId: prev[candidate.presetKey]?.agentId ?? null,
          stage: 'running',
          stepLabel: '写入 MCP 配置 → 检测登录态 → 发起最小会话探活',
          elapsedMs: null,
          error: null,
        },
      }));

      let agentId = pipelines[candidate.presetKey]?.agentId ?? null;
      try {
        if (!agentId) {
          const platform = findAgentPlatform(candidate.id) ?? findAgentPlatform(candidate.presetKey);
          const resolvedPresetKey =
            candidate.presetKey === 'trae' || candidate.presetKey === 'grok'
              ? (platform?.adapterType ?? 'acp')
              : candidate.presetKey;
          const created = await client.post<{ id: string }>(
            '/api/agents',
            {
              name: candidate.name,
              presetKey: resolvedPresetKey,
              ...(platform ? { platformId: platform.id } : {}),
              ...(candidate.command ? { command: candidate.command } : {}),
              ...(platform?.args?.length && resolvedPresetKey === 'acp' ? { args: platform.args } : {}),
              ...(teamId ? { teamId } : {}),
            },
            { headers: agentTeamHeaders(teamId) },
          );
          agentId = created.id;
        }
        const matrix = await client.post<AgentHealthMatrixData>(
          `/api/agents/${encodeURIComponent(agentId)}/health-check`,
          {},
        );
        const elapsedMs = Date.now() - started;
        setMatrices((prev) => ({ ...prev, [agentId!]: matrix }));
        setPipelines((prev) => ({
          ...prev,
          [candidate.presetKey]: {
            presetKey: candidate.presetKey,
            name: candidate.name,
            agentId,
            stage: matrix.allReady ? 'done' : matrix.aggregateCode === 'unavailable' ? 'fail' : 'warn',
            stepLabel: matrix.allReady
              ? 'MCP 写入 + 最小会话探活 + 6 维核验全部通过'
              : `已接入 · 当前状态：${matrix.aggregateLabel}`,
            elapsedMs,
            error: matrix.allReady
              ? null
              : matrix.dimensions
                  .filter((d) => d.status !== 'ok')
                  .map((d) => `${d.label}(${d.summary})`)
                  .join('、'),
          },
        }));
      } catch (err) {
        const elapsedMs = Date.now() - started;
        const message = err instanceof Error ? err.message : '接入失败';
        if (agentId) {
          setMatrices((prev) => ({
            ...prev,
            [agentId!]: buildFallbackMatrix(agentId!, candidate, message),
          }));
        }
        setPipelines((prev) => ({
          ...prev,
          [candidate.presetKey]: {
            presetKey: candidate.presetKey,
            name: candidate.name,
            agentId,
            stage: 'fail',
            stepLabel: '配置或验证受阻',
            elapsedMs,
            error: message,
          },
        }));
      }
    },
    [client, pipelines, teamId],
  );

  const runBatchOnboard = useCallback(async () => {
    setStep(3);
    const selected = candidates.filter((c) => selectedKeys.includes(c.presetKey));
    await Promise.allSettled(selected.map((c) => runOnboardOne(c)));
  }, [candidates, runOnboardOne, selectedKeys]);

  const handleRecheckAll = async (): Promise<void> => {
    const ids = Object.keys(matrices);
    if (!ids.length) return;
    setRecheckBusy(true);
    try {
      await Promise.allSettled(
        ids.map(async (id) => {
          const updated = await client.post<AgentHealthMatrixData>(
            `/api/agents/${encodeURIComponent(id)}/health-check`,
            {},
          );
          setMatrices((prev) => ({ ...prev, [id]: updated }));
        }),
      );
    } finally {
      setRecheckBusy(false);
    }
  };

  const handleFixDimension = async (agentId: string, dim: AgentHealthDimensionData): Promise<void> => {
    setFixNotice(`正在执行「${dim.label} · ${dim.fixAction?.label ?? '检测'}」…`);
    try {
      const updated = await client.post<AgentHealthMatrixData>(
        `/api/agents/${encodeURIComponent(agentId)}/health-check`,
        { fix: dim.key },
      );
      setMatrices((prev) => ({ ...prev, [agentId]: updated }));
      setFixNotice(`${dim.label}已刷新：${updated.aggregateLabel}`);
    } catch (err) {
      setFixNotice(err instanceof Error ? err.message : '执行修复检测失败');
    }
  };

  const matrixList = useMemo(() => Object.values(matrices), [matrices]);
  const readyCount = matrixList.filter((m) => m.allReady).length;
  const limitedCount = matrixList.length - readyCount;

  const goNext = (): void => {
    if (step === 2) {
      void runBatchOnboard();
      return;
    }
    if (step < 5) {
      setStep((prev) => (prev + 1) as 1 | 2 | 3 | 4 | 5);
      return;
    }
    onCompleted?.(matrixList.map((m) => m.agentId));
    onClose?.();
  };

  return (
    <section className="onb-wizard-card" data-testid="agent-onboarding-wizard" aria-label="首次安装接入引导">
      {onClose && <header className="onb-wizard-title">
        <strong>快速接入本机智能体</strong>
        <button type="button" className="onb-btn" data-testid="onb-cancel" onClick={onClose}>
          {step >= 3 ? '关闭向导' : '取消'}
        </button>
      </header>}
      <div className="stepper" role="tablist" aria-label="接入步骤">
        {WIZARD_STEPS.map((item) => {
          const cls = item.num === step ? 'is-active' : item.num < step ? 'is-done' : '';
          return (
            <button
              key={item.num}
              type="button"
              role="tab"
              aria-selected={item.num === step}
              className={`step-item ${cls}`}
              data-testid={`onb-step-tab-${item.num}`}
              onClick={() => setStep(item.num)}
            >
              <span className="step-num">{item.num < step ? '✓' : item.num}</span>
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      <div className="onb-wizard-body" data-step={step}>
        {step === 1 && (
          <div className="onb-step-pane" data-testid="onb-step-1">
            <div className="onb-step-head">
              <div>
                <strong>正在扫描本机已安装的智能体 CLI 与运行环境</strong>
                <p className="muted">
                  {scanBusy
                    ? `正在扫描 (${scanDone}/${scanTotal || '…'})…`
                    : (() => {
                        const installedCount = candidates.filter((c) => c.installed).length;
                        const connectedCount = candidates.filter((c) => c.alreadyConnected).length;
                        const missingCount = candidates.filter((c) => !c.installed).length;
                        return `已发现 ${installedCount} 个本机智能体${connectedCount > 0 ? `（其中 ${connectedCount} 个已接入）` : ''}，未检测到 ${missingCount} 个。`;
                      })()}
                </p>
              </div>
              <button
                type="button"
                className="onb-btn"
                data-testid="onb-rescan"
                disabled={scanBusy}
                onClick={() => void runScan()}
              >
                {scanBusy ? '扫描中…' : '重新扫描'}
              </button>
            </div>

            {scanError && (
              <p className="onb-error" role="alert">
                {scanError}
              </p>
            )}

            <div className="onb-detect-list">
              {candidates.map((item) => {
                const badge = item.alreadyConnected
                  ? { text: '已接入', tone: 'muted' }
                  : !item.installed
                    ? { text: '未检测到', tone: 'muted' }
                    : item.authenticated
                      ? { text: '已安装 · 已登录', tone: 'ok' }
                      : { text: '已安装 · 未登录', tone: 'warn' };
                return (
                  <div
                    key={item.presetKey}
                    className={`onb-detect-card${item.alreadyConnected ? ' is-connected' : ''}`}
                    data-testid={`onb-detect-${item.presetKey}`}
                    style={item.alreadyConnected ? { opacity: 0.62 } : undefined}
                  >
                    <div className="onb-detect-title">
                      <strong>{item.name}</strong>
                      <span className={`onb-pill tone-${badge.tone}`}>{badge.text}</span>
                    </div>
                    <small className="muted">
                      {item.command ?? '客户端通道'}
                      {item.version ? ` · ${item.version}` : ''}
                    </small>
                  </div>
                );
              })}
            </div>

            <details className="onb-manual-fold">
              <summary>手动指定路径</summary>
              <div className="onb-manual-row">
                <select value={manualKey} onChange={(e) => setManualKey(e.target.value)}>
                  <option value="dsh">DSH</option>
                  <option value="codex">Codex</option>
                  <option value="claude">Claude Code</option>
                  <option value="antigravity">反重力 AntiGravity</option>
                  <option value="workbuddy">WorkBuddy</option>
                  <option value="trae">Trae</option>
                  <option value="grok">Grok</option>
                </select>
                <input
                  type="text"
                  value={manualCommand}
                  onChange={(e) => setManualCommand(e.target.value)}
                  placeholder="输入 CLI 路径，如 C:\Tools\codex.exe"
                />
                <button type="button" className="onb-btn" onClick={() => void handleManualDetect()}>
                  探测路径
                </button>
              </div>
              {manualError && <p className="onb-error">{manualError}</p>}
            </details>
          </div>
        )}

        {step === 2 && (
          <div className="onb-step-pane" data-testid="onb-step-2">
            <div>
              <strong>勾选需要接入 Daxe 的本机智能体</strong>
              <p className="muted">
                已安装且已登录项默认预勾选；未登录项可勾选并在下一步引导登录，未安装项置底附安装指引。
              </p>
            </div>
            <div className="onb-select-grid">
              {candidates.map((item) => {
                const disabled = !item.installed || Boolean(item.alreadyConnected);
                const checked = !item.alreadyConnected && selectedKeys.includes(item.presetKey);
                const guide = !item.installed && !item.alreadyConnected ? buildAgentInstallGuide(item.id) : null;
                return (
                  <label
                    key={item.presetKey}
                    className={`onb-select-card ${disabled ? 'is-uninstalled' : ''}`}
                    data-testid={`onb-select-${item.presetKey}`}
                    style={item.alreadyConnected ? { opacity: 0.58, cursor: 'not-allowed' } : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {
                        if (!disabled) toggleSelect(item.presetKey);
                      }}
                    />
                    <div className="onb-select-meta">
                      <div className="onb-detect-title">
                        <strong>{item.name}</strong>
                        {item.alreadyConnected ? (
                          <span className="onb-pill tone-muted">已接入</span>
                        ) : !item.installed ? (
                          <span className="onb-pill tone-muted">未安装</span>
                        ) : !item.authenticated ? (
                          <span className="onb-pill tone-warn">下一步引导登录</span>
                        ) : (
                          <span className="onb-pill tone-ok">已就绪待验证</span>
                        )}
                      </div>
                      <small className="muted">建议角色：{item.roleSuggestion}</small>
                      {guide && (
                        <small className="muted">
                          安装命令：<code>{guide.installCommands[0]}</code>
                        </small>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="onb-summary-bar" data-testid="onb-select-summary">
              已选择 {selectedKeys.length} 个智能体 · 下一步将自动写入 MCP 配置并执行真实连通验证
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="onb-step-pane" data-testid="onb-step-3">
            <div>
              <strong>自动写入 MCP 配置并执行真实连通验证</strong>
              <p className="muted">单项失败不阻断其他智能体，可在下方独立重试或授权。</p>
            </div>
            <div className="onb-pipeline-list">
              {selectedKeys.map((key) => {
                const candidate = candidates.find((c) => c.presetKey === key);
                const progress = pipelines[key];
                const stage = progress?.stage ?? 'pending';
                return (
                  <div key={key} className={`onb-pipeline-row st-${stage}`} data-testid={`onb-pipeline-${key}`}>
                    <span className={`onb-pill tone-${stage === 'done' ? 'ok' : stage === 'warn' ? 'warn' : stage === 'fail' ? 'fail' : 'muted'}`}>
                      {stage === 'done' ? '✓ 完成' : stage === 'warn' ? '▲ 受限' : stage === 'fail' ? '✕ 失败' : '… 验证中'}
                    </span>
                    <div className="onb-pipeline-info">
                      <strong>{progress?.name ?? candidate?.name ?? key}</strong>
                      <span>{progress?.stepLabel ?? '准备配置…'}</span>
                      {progress?.error && <small className="onb-error">{progress.error}</small>}
                    </div>
                    {progress?.elapsedMs != null && (
                      <span className="muted mono">{(progress.elapsedMs / 1000).toFixed(1)}s</span>
                    )}
                    {(stage === 'fail' || stage === 'warn') && candidate && (
                      <button
                        type="button"
                        className="onb-btn"
                        data-testid={`onb-retry-${key}`}
                        onClick={() => void runOnboardOne(candidate)}
                      >
                        单独重试
                      </button>
                    )}
                  </div>
                );
              })}
              {selectedKeys.length === 0 && <p className="muted">请返回上一步至少选择一个智能体。</p>}
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="onb-step-pane" data-testid="onb-step-4">
            <div className="onb-step-head">
              <div>
                <strong>6 维分层健康诊断总览</strong>
                <p className="muted">仅 6/6 全通过才标「全部就绪」，未实测项绝不显示绿色。</p>
              </div>
              <button
                type="button"
                className="onb-btn onb-btn-primary"
                data-testid="onb-recheck-all"
                disabled={recheckBusy || matrixList.length === 0}
                onClick={() => void handleRecheckAll()}
              >
                {recheckBusy ? '正在全面体检…' : '一键 6 维实测体检'}
              </button>
            </div>
            {fixNotice && (
              <p className="muted" role="status">
                {fixNotice}
              </p>
            )}
            <div className="onb-matrix-stack">
              {matrixList.map((matrix) => {
                const name = Object.values(pipelines).find((p) => p.agentId === matrix.agentId)?.name ?? matrix.agentId;
                return (
                  <AgentHealthMatrix
                    key={matrix.agentId}
                    agentName={name}
                    matrix={matrix}
                    busy={recheckBusy}
                    onFix={(dim) => void handleFixDimension(matrix.agentId, dim)}
                  />
                );
              })}
              {matrixList.length === 0 && <p className="muted">尚未接入任何智能体，请返回上一步完成配置。</p>}
            </div>
          </div>
        )}

        {step === 5 && (
          <div className="onb-step-pane onb-finish-pane" data-testid="onb-step-5">
            <span className={`onb-pill tone-${limitedCount === 0 && readyCount > 0 ? 'ok' : 'warn'}`}>
              接入完成 · 已就绪 {readyCount} 个智能体 · 部分受限 {limitedCount} 个
            </span>
            <h2>现在可以开始使用 Daxe 协同工作台</h2>
            {limitedCount > 0 && (
              <p className="muted">
                受限智能体仅可进行基础会话或等待修复对应维度（MCP / 模型 / 记忆同步），不会误报为全部就绪。
              </p>
            )}
            <div className="onb-finish-actions">
              <button
                type="button"
                className="onb-btn onb-btn-primary"
                onClick={() => {
                  onCompleted?.(matrixList.map((m) => m.agentId));
                  onNavigate?.('#/issues');
                  onClose?.();
                }}
              >
                进入首页工作台
              </button>
              <button
                type="button"
                className="onb-btn"
                onClick={() => {
                  onCompleted?.(matrixList.map((m) => m.agentId));
                  onNavigate?.('#/chat');
                  onClose?.();
                }}
              >
                发起第一段对话
              </button>
              <button
                type="button"
                className="onb-btn"
                onClick={() => {
                  onCompleted?.(matrixList.map((m) => m.agentId));
                  onNavigate?.('#/automation');
                  onClose?.();
                }}
              >
                新建轮巡任务
              </button>
            </div>
          </div>
        )}

        <footer className="onb-wizard-footer">
          <button
            type="button"
            className="onb-btn onb-btn-ghost"
            data-testid="onb-skip"
            onClick={() => onClose?.()}
          >
            {step >= 3 ? '关闭向导，保留已接入智能体' : '取消接入'}
          </button>
          <div className="onb-footer-actions">
            <button
              type="button"
              className="onb-btn"
              disabled={step === 1}
              onClick={() => setStep((prev) => Math.max(1, prev - 1) as 1 | 2 | 3 | 4 | 5)}
            >
              上一步
            </button>
            <button
              type="button"
              className="onb-btn onb-btn-primary"
              data-testid="onb-next"
              disabled={step === 2 && selectedKeys.length === 0}
              onClick={goNext}
            >
              {step === 5 ? '完成' : '下一步 →'}
            </button>
          </div>
        </footer>
      </div>
    </section>
  );
}
