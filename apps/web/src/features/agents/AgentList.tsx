import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccountPoolDrawer } from './AccountPoolDrawer.tsx';
import { listAccountProfiles } from '../accounts/api.ts';
import { accountPoolIndicator, type AccountProfile } from '../accounts/model.ts';
import { CodexMemoryTrust } from './CodexMemoryTrust.tsx';
import { createApiClient } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { watchAgentRegistry } from '../../lib/agent-registry-events.ts';
import { useAgentStatus, type AgentStatusItem } from '../../hooks/use-agent-status.ts';
import { WorkBuddyCliLogin } from './WorkBuddyCliLogin.tsx';
import { remoteLoginNeeds } from './remote-login.ts';
import { RemoteLoginCardNotice } from './RemoteLoginCardNotice.tsx';
import { GrokLoginGuide } from './GrokLoginGuide.tsx';
import { AgentForm } from './AgentForm.tsx';
import { importAgentMemory, type AgentMemoryImport } from './AgentMemoryImport.tsx';
import { AgentMemory } from './AgentMemory.tsx';
import { ConnectionIllustration, WorkbenchIcon } from './WorkbenchIcon.ts';
import { agentTeamHeaders } from './team-auth.ts';
import { labelTeamHeaders } from '../labels/team-auth.ts';
import { readCurrentTeam, resolveInitialTeam, type TeamOption } from '../teams/team-context.ts';
import type { LabelRecord } from '../labels/types.ts';
import { AgentDetail, AgentStatusSummary } from './AgentStatus.tsx';
import type { AgentHealthDimensionData, AgentHealthMatrixData } from './AgentHealthMatrix.tsx';
import { AgentOnboardingWizard } from '../onboarding/AgentOnboardingWizard.tsx';
import { ConnectPromptModal } from './ConnectPromptModal.tsx';
import {
  clearPendingRemoteSetup,
  readPendingRemoteSetups,
  type PendingRemoteSetup,
} from './pending-setup.ts';
import { HEALTH_LABEL, EMPTY_FORM, agentPlatformLabel, codexDisplayAgents, fromAgent, sortAgents, usesDefaultCodexHistory, type AgentFormValues, type RunLike } from './logic.ts';
import type { AgentPresetView, AgentRecord, CreateAgentPayload, UpdateAgentPayload } from './types.ts';
import { McpCardSummary } from './mcp-health/McpHealth.tsx';
import type { McpAgentView } from './mcp-health/logic.ts';
import { ChatAgentIcon } from '../chat/ChatAgentIcon.tsx';
import { MyDevicesPanel, type MyDevicesPanelProps } from './MyDevicesPanel.tsx';

/**
 * `/agents` 卡片墙（TAN-9849）。
 *
 * - 注册表 CRUD：新建/编辑/克隆/删除（删除二次确认）；
 * - 实时状态：`useAgentStatus`（HTTP + SSE），显示状态灯、并发占用、队列、当前 issue、心跳；
 * - 详情抽屉：最近运行、成功率、平均耗时、日志入口、启停与紧急停止；
 * - 空态引导（安装命令 + 文档链接）。
 *
 * TAN-11070 (D03)：可选筛选与「连接详情」回调由工作台传入；不传时行为与 D02 完全一致。
 */
export interface AgentListProps {
  onDevices?: MyDevicesPanelProps['onDevices'];
  visibleIds?: ReadonlySet<string>;
  onRegistryChanged?: () => void;
  onOpenConnection?: (agent: AgentRecord) => void;
  onCreateTeam?: () => void;
  /** M04：由工作台统一的 `/api/mcp/agents` 快照，卡片只负责展示，不重复请求。 */
  mcpHealth?: ReadonlyMap<string, McpAgentView>;
  mcpChecking?: readonly string[];
}

export function AgentList({
  visibleIds,
  onDevices,
  onRegistryChanged,
  onOpenConnection,
  onCreateTeam,
  mcpHealth,
  mcpChecking = [],
}: AgentListProps = {}): JSX.Element {
  const client = useMemo(() => createApiClient({ onError: () => {} }), []);
  const { items: statuses, counts, loading: statusLoading, error: statusError } = useAgentStatus();
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [presets, setPresets] = useState<AgentPresetView[]>([]);
  const [presetError, setPresetError] = useState('');
  const [presetAttempt, setPresetAttempt] = useState(0);
  const [teams, setTeams] = useState<TeamOption[]>([]);
  const [labels, setLabels] = useState<LabelRecord[]>([]);
  const [connection, setConnection] = useState<{ agent: AgentRecord; token?: string; mcpPath?: string } | null>(null);
  const [mcpConnection, setMcpConnection] = useState<{
    agentId: string;
    id: string;
    token: string;
    connection: {
      label: string; recommended: string; mode: string; endpoint: string; credentialKind: string;
      native: { endpoint: string; mcpJson: unknown }; bridge: { endpoint: string; mcpJson: unknown }; restriction: string | null;
    };
  } | null>(null);
  const [mcpResult, setMcpResult] = useState('');
  const [accountProfiles, setAccountProfiles] = useState<AccountProfile[]>([]);
  const [accountPoolAgentId, setAccountPoolAgentId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const storedTeam = readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage);
  const currentTeamId = resolveInitialTeam(teams, storedTeam) ?? '';
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{
    mode: 'create' | 'edit' | 'clone';
    initial?: AgentFormValues;
    id?: string;
    teamId?: string;
    resumeRemote?: PendingRemoteSetup | null;
  } | null>(null);
  const [pendingSetups, setPendingSetups] = useState<Record<string, PendingRemoteSetup>>(() => readPendingRemoteSetups());
  const [selected, setSelected] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunLike[]>([]);
  const [codexReview, setCodexReview] = useState('');
  const [notice, setNotice] = useState('');
  const [quickOnboardOpen, setQuickOnboardOpen] = useState(false);
  const [connectPromptOpen, setConnectPromptOpen] = useState(false);
  const [healthBusyMap, setHealthBusyMap] = useState<Record<string, boolean>>({});
  const healthBusyRef = useRef<Set<string>>(new Set());
  const hasAnyHealthBusy = Object.keys(healthBusyMap).length > 0;
  const [verifying, setVerifying] = useState('');
  const [grokCheckingId, setGrokCheckingId] = useState('');
  const [repairNotes, setRepairNotes] = useState<Record<string, string>>({});
  const [repairPrompts, setRepairPrompts] = useState<Record<string, string>>({});
  const [promptCopy, setPromptCopy] = useState<{ id: string; copied: boolean } | null>(null);
  const quickOnboardButton = useRef<HTMLButtonElement>(null);
  const [healthOverrides, setHealthOverrides] = useState<Record<string, AgentHealthMatrixData>>({});
  const formHost = useRef<HTMLDivElement>(null);
  const addDialog = useRef<HTMLDialogElement>(null);
  const createdForImport = useRef<AgentRecord>();
  const addButton = useRef<HTMLButtonElement>(null);
  const workerPanel = useRef<HTMLElement>(null);
  const connectingAgentId = connection?.agent.id;

  useEffect(() => {
    if (connectingAgentId) {
      workerPanel.current?.focus();
      workerPanel.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [connectingAgentId]);

  useEffect(() => {
    const [path, query] = location.hash.split('?');
    const params = new URLSearchParams(query);
    if (params.get('add') !== '1') return;
    params.delete('add');
    history.replaceState(history.state, '', params.size ? `${path}?${params}` : path);
    setEditing({ mode: 'create', teamId: params.get('teamId') ?? undefined });
  }, []);

  useEffect(() => {
    if (editing?.mode === 'create') {
      const dialog = addDialog.current;
      if (dialog && !dialog.open) {
        dialog.showModal();
        dialog.querySelector<HTMLSelectElement>('[data-testid="agent-platform-select"]')?.focus();
      }
      return;
    }
    if (editing) formHost.current?.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled])')?.focus();
  }, [editing]);

  const closeAddDialog = (): void => {
    createdForImport.current = undefined;
    setEditing(null);
    setPendingSetups(readPendingRemoteSetups());
    addButton.current?.focus();
  };

  const statusOf = useCallback(
    (agent: AgentRecord): AgentStatusItem | undefined => {
      const base = statuses.find((item) => item.agentId === agent.id);
      const override = healthOverrides[agent.id];
      if (!base) return undefined;
      return override && (!base.healthMatrix || override.updatedAt > base.healthMatrix.updatedAt)
        ? { ...base, healthMatrix: override } : base;
    },
    [healthOverrides, statuses],
  );

  // 状态每几秒刷新一次，只按待核验的智能体及其配置版本启动检查。
  const verifyTargets = JSON.stringify(agents.filter(agent => {
    if (!agent.enabled || agent.scope !== 'local' || agent.deviceId || agent.health !== 'connected' ||
        !['codex', 'dsh', 'antigravity', 'workbuddy'].includes(agent.adapterType)) return false;
    const status = statusOf(agent);
    return status?.status === 'idle' && status.healthMatrix?.dimensions.some(d => d.key === 'sessionReady' && d.status === 'unknown');
  }).map(a => [a.id, a.teamId, a.version]));
  const checkedAt = useRef(new Map<string, number>());
  useEffect(() => {
    if (!window.daexDesktop || verifyTargets === '[]' || hasAnyHealthBusy) return;
    const controller = new AbortController();
    const { signal } = controller;
    const targets = JSON.parse(verifyTargets) as Array<[string, string | null, number]>;
    let running = false;
    const verify = async () => {
      if (running || document.hidden || signal.aborted) return;
      running = true;
      for (const [id, teamId, version] of targets) {
        if (signal.aborted || document.hidden) break;
        const key = id + ':' + version;
        if (Date.now() - (checkedAt.current.get(key) ?? 0) < 300_000) continue;
        const headers = agentTeamHeaders(teamId);
        setVerifying(id);
        try {
          const result = await client.post<{ verified: boolean }>(
            '/api/chat/native/' + encodeURIComponent(id) + '/verify-session', {},
            { signal, headers, retries: 0, timeoutMs: 45_000 },
          );
          if (result.verified && !signal.aborted) {
            const matrix = await client.get<AgentHealthMatrixData>(
              '/api/agents/' + encodeURIComponent(id) + '/health-matrix', { signal, headers, retries: 0 },
            );
            if (!signal.aborted) setHealthOverrides(prev => ({ ...prev, [id]: matrix }));
          }
        } catch { /* 暂时无法读到回复时保持待验证。 */ }
        if (!signal.aborted) checkedAt.current.set(key, Date.now());
      }
      running = false;
      if (!signal.aborted) setVerifying('');
    };
    const resume = () => void verify();
    const start = setTimeout(resume, 500);
    const timer = setInterval(resume, 300_000);
    document.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      clearTimeout(start);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      setVerifying('');
    };
  }, [client, hasAnyHealthBusy, verifyTargets]);

  const runHealthCheck = useCallback(
    async (agent: AgentRecord, fix?: AgentHealthDimensionData | 'auto') => {
      if (healthBusyRef.current.has(agent.id)) return;
      healthBusyRef.current.add(agent.id);
      setHealthBusyMap((prev) => ({ ...prev, [agent.id]: true }));
      setError('');
      setRepairNotes(prev => ({ ...prev, [agent.id]: '' }));
      setRepairPrompts(prev => ({ ...prev, [agent.id]: '' }));
      try {
        const updated = await client.post<AgentHealthMatrixData>(
          `/api/agents/${encodeURIComponent(agent.id)}/health-check`,
          fix === 'auto' ? { fix } : fix ? { fix: fix.key } : {},
          { headers: agentTeamHeaders(agent.teamId), timeoutMs: 55_000, retries: 0 },
        );
        setHealthOverrides((prev) => ({ ...prev, [agent.id]: updated }));
        if (updated.repairNote) setRepairNotes(prev => ({ ...prev, [agent.id]: updated.repairNote! }));
        if (updated.repairPrompt) setRepairPrompts(prev => ({ ...prev, [agent.id]: updated.repairPrompt! }));
        else if (!updated.repairNote) setNotice(`${agent.name} · ${updated.aggregateLabel}`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '6 维健康检查失败');
      } finally {
        healthBusyRef.current.delete(agent.id);
        setHealthBusyMap((prev) => {
          if (!prev[agent.id]) return prev;
          const next = { ...prev };
          delete next[agent.id];
          return next;
        });
      }
    },
    [client],
  );

  const load = useCallback(async () => {
    try {
      let labelError = '';
      const [agentList, teamList, labelList] = await Promise.all([
        client.get<{ items?: AgentRecord[] }>('/api/agents'),
        client.get<{ items?: TeamOption[] }>('/api/teams', { headers: agentTeamHeaders() }).catch(() => null),
        (currentTeamId ? client
          .get<{ items?: LabelRecord[] }>('/api/labels', { headers: labelTeamHeaders(currentTeamId) })
          .catch((cause: unknown) => {
            labelError = cause instanceof Error ? cause.message : '标签加载失败';
            return null;
          }) : Promise.resolve(null)),
      ]);
      setAgents(agentList.items ?? []);
      setTeams(teamList?.items ?? []);
      setLabels(labelList?.items ?? []);
      setError(labelError ? `标签加载失败：${labelError}` : '');
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载智能体失败');
    } finally {
      setLoading(false);
    }
  }, [client, currentTeamId]);

  useEffect(() => {
    void load();
    return watchAgentRegistry(() => void load());
  }, [load]);

  const loadAccountProfiles = useCallback(async () => {
    try {
      setAccountProfiles(await listAccountProfiles(client));
    } catch {
      // 旧服务端没有账号池接口时，智能体卡片保持可用且不显示数量。
      setAccountProfiles([]);
    }
  }, [client]);

  useEffect(() => {
    void loadAccountProfiles();
  }, [loadAccountProfiles]);

  useEffect(() => {
    const controller = new AbortController();
    void client.get<{ items: AgentPresetView[] }>('/api/agents/presets', { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        setPresets(items);
        setPresetError('');
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setPresetError(cause instanceof Error ? cause.message : '请求失败');
      });
    return () => controller.abort();
  }, [client, presetAttempt]);

  const selectedAgent = agents.find((agent) => agent.id === selected) ?? null;

  useEffect(() => {
    if (!selectedAgent) {
      setRuns([]);
      return;
    }
    void client
      .get<{ items?: RunLike[] }>('/api/runs', { query: { agentId: selectedAgent.id, limit: 200 } })
      .then((data) => setRuns(data.items ?? []))
      .catch(() => setRuns([]));
  }, [client, selectedAgent]);

  const remove = async (agent: AgentRecord): Promise<void> => {
    if (typeof confirm === 'function' && !confirm(`删除智能体「${agent.name}」？该操作不可撤销。`)) return;
    try {
      await client.delete<void>(`/api/agents/${encodeURIComponent(agent.id)}`, { headers: agent.teamId ? agentTeamHeaders(agent.teamId) : {} });
      clearPendingRemoteSetup(agent.id);
      setPendingSetups(readPendingRemoteSetups());
      setNotice(`已删除 ${agent.name}`);
      setSelected(null);
      onRegistryChanged?.();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败');
    }
  };

  const toggleEnabled = async (agent: AgentRecord, enabled: boolean): Promise<void> => {
    try {
      await client.post(`/api/agents/${encodeURIComponent(agent.id)}/enabled`, { enabled }, { headers: agent.teamId ? agentTeamHeaders(agent.teamId) : {} });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '切换启用状态失败');
    }
  };

  const emergencyStop = async (agent: AgentRecord): Promise<void> => {
    try {
      const result = await client.post<{ canceled?: number }>(`/api/agents/${encodeURIComponent(agent.id)}/stop`, {});
      setNotice(`${agent.name}：已停止 ${result.canceled ?? 0} 个活跃 run`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '紧急停止失败');
    }
  };

  const submit = async (payload: Record<string, unknown>, imported?: AgentMemoryImport): Promise<void> => {
    let reusedCodex = false;
    if (editing?.mode === 'edit' && editing.id) {
      const current = agents.find((agent) => agent.id === editing.id);
      if (!current) throw new Error('请刷新 Agent 列表后重试');
      const patch = { ...payload };
      delete patch['adapterType'];
      await client.patch<AgentRecord>(`/api/agents/${encodeURIComponent(editing.id)}`, {
        ...(patch as UpdateAgentPayload),
        version: current.version,
      }, { headers: current.teamId ? agentTeamHeaders(current.teamId) : {} });
    } else if (editing?.mode === 'clone' && editing.id) {
      await client.post<AgentRecord>(`/api/agents/${encodeURIComponent(editing.id)}/clone`, {
        name: payload['name'],
      }, { headers: editing.initial?.teamId ? agentTeamHeaders(editing.initial.teamId) : {} });
    } else {
      const input = payload as unknown as CreateAgentPayload;
      const sameLocalCodex = input.adapterType === 'codex' && input.name === 'Codex' && !input.deviceId && input.scope !== 'remote'
        && !input.env?.['CODEX_HOME'] && !input.cwd && !imported
        ? agents.filter(agent => usesDefaultCodexHistory(agent) && agent.enabled
          && (input.teamId ? agent.teamId === input.teamId || agent.teamIds?.includes(input.teamId) : !agent.teamId))
          .sort((a, b) => Number(b.health === 'connected') - Number(a.health === 'connected'))[0]
        : undefined;
      const agent = sameLocalCodex ?? createdForImport.current ?? await client.post<AgentRecord>('/api/agents', input,
        { headers: input.teamId ? agentTeamHeaders(input.teamId) : {} });
      reusedCodex = Boolean(sameLocalCodex);
      setCodexReview(agent.adapterType === 'codex' && !agent.deviceId && agent.scope === 'local' &&
        !Object.keys(agent.env ?? {}).some(key => key.toUpperCase() === 'CODEX_HOME') ? agent.id : '');
      if (imported) {
        createdForImport.current = agent;
        try {
          await importAgentMemory(client, agent.id, imported);
        } catch (cause) {
          await load();
          throw new Error(`智能体已添加。记忆导入失败，重试只会导入记忆。 ${cause instanceof Error ? cause.message : ''}`);
        }
      }
      createdForImport.current = undefined;
      if (agent.adapterType === 'external') setConnection({ agent });
    }
    if (editing?.mode === 'create') addDialog.current?.close();
    else setEditing(null);
    setNotice(reusedCodex ? '已沿用本机已接入的 Codex。' :
      editing?.mode === 'create' && imported?.mode === 'local' ? '已添加智能体，可在记忆库查看导入进度。' :
        editing?.mode === 'create' ? '已添加智能体' : '已保存');
    onRegistryChanged?.();
    await load();
  };

  const probe = async (agent: AgentRecord, quiet = false) => {
    try {
      const result = await client.post<AgentRecord>(`/api/agents/${encodeURIComponent(agent.id)}/probe`, {}, { timeoutMs: 55_000, retries: 0 });
      if (!quiet) setNotice(`${agent.name} · ${HEALTH_LABEL[result.health]}${result.healthDetail ? ` · ${result.healthDetail}` : ''}`);
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : '检查连接失败');
    }
  };

  const redetectGrok = async (agent: AgentRecord): Promise<void> => {
    setGrokCheckingId(agent.id);
    try {
      await probe(agent);
    } finally {
      setGrokCheckingId((current) => current === agent.id ? '' : current);
    }
  };

  const changeKey = async (agent: AgentRecord, revoke = false) => {
    setConnecting(true);
    const path = `/api/agents/${encodeURIComponent(agent.id)}/worker-key`;
    try {
      if (revoke) {
        await client.delete(path, { headers: agentTeamHeaders(agent.teamId) });
        setConnection({ agent });
        setNotice('连接密钥已撤销');
      } else {
        const result = await client.post<{ token: string; mcpPath: string }>(path, {}, { headers: agentTeamHeaders(agent.teamId) });
        setConnection({ agent, ...result });
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : '更新连接密钥失败');
    } finally {
      setConnecting(false);
    }
  };

  /** TAN-11025：按 Agent 平台生成原生/兼容桥连接配置，凭据只显示一次。 */
  const createMcpConnection = async (agent: AgentRecord): Promise<void> => {
    setConnecting(true);
    setMcpResult('');
    const platformId = (agent as AgentRecord & { platformId?: string }).platformId
      ?? ({ codex: 'codex', workbuddy: 'workbuddy', dsh: 'deepseek-harness', coze: 'coze', external: 'doubao' } as Record<string, string>)[agent.adapterType]
      ?? 'codex';
    try {
      const bridgePlatforms = ['coze', 'doubao', 'anti-gravity', 'openclaw', 'openclaud', 'deepseek-superagent'];
      const bridge = agent.adapterType === 'external' || bridgePlatforms.includes(platformId);
      const result = await client.post<{
        id: string;
        token: string;
        connection: {
          label: string; recommended: string; mode: string; endpoint: string; credentialKind: string;
          native: { endpoint: string; mcpJson: unknown }; bridge: { endpoint: string; mcpJson: unknown }; restriction: string | null;
        };
      }>('/api/mcp/connections', {
        name: agent.name,
        platformId,
        ...(bridge ? { agentId: agent.id, mode: 'bridge' } : {}),
        scopes: ['read', 'write', ...(bridge ? ['issue:dispatch'] : [])],
        ...(agent.teamId ? { teamIds: [agent.teamId] } : {}),
        binding: agent.scope === 'remote' ? 'remote' : 'local',
      });
      setMcpConnection({ agentId: agent.id, id: result.id, token: result.token, connection: result.connection });
    } catch (error) {
      setMcpResult(error instanceof Error ? error.message : '生成连接配置失败');
    } finally {
      setConnecting(false);
    }
  };

  const testMcpConnection = async (): Promise<void> => {
    if (!mcpConnection) return;
    try {
      const result = await client.post<{
        discovery: { ok: boolean; tools: string[]; detail?: string };
        write: { permitted: boolean; dependency?: string; detail: string };
      }>(`/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}/test`, { token: mcpConnection.token });
      setMcpResult(`工具发现：${result.discovery.ok ? result.discovery.tools.join(', ') : result.discovery.detail ?? '失败'}；写入：${result.write.detail}`);
    } catch (error) {
      setMcpResult(error instanceof Error ? error.message : '测试连接失败');
    }
  };

  const rotateMcpConnection = async (): Promise<void> => {
    if (!mcpConnection) return;
    try {
      const result = await client.post<{ token: string }>(
        `/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}/reconnect`, {},
      );
      setMcpConnection({ ...mcpConnection, token: result.token });
      setMcpResult('已重连：旧密钥立即失效，请更新客户端环境变量');
    } catch (error) {
      setMcpResult(error instanceof Error ? error.message : '重连失败');
    }
  };

  const revokeMcpConnection = async (): Promise<void> => {
    if (!mcpConnection) return;
    try {
      await client.delete(`/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}`);
      setMcpResult('已撤销该连接凭据');
      setMcpConnection(null);
    } catch (error) {
      setMcpResult(error instanceof Error ? error.message : '撤销失败');
    }
  };

  const displayAgents = codexDisplayAgents(agents, currentTeamId ?? undefined).items;
  const ordered = sortAgents(displayAgents, (agent) => statusOf(agent)?.status ?? (agent.enabled ? 'idle' : 'offline'));
  const visible = visibleIds ? ordered.filter((agent) => visibleIds.has(agent.id)) : ordered;
  const working = counts.working ?? 0;

  return (
    <div className="agents-page" data-testid="agents-page">
      <header className="agents-head">
        <div>
          <h2>已注册智能体 <span className="workbench-count">{displayAgents.length}</span></h2>
          {agents.length > 0 && !statusLoading && !statusError && <p className="workbench-health">
            <span>工作中 {working}</span><span>空闲 {counts.idle ?? 0}</span><span>离线 {counts.offline ?? 0}</span>
          </p>}
        </div>
        <div className="agents-head-actions">
          <button
            type="button"
            className="lw-secondary"
            data-testid="agent-connect-prompt"
            onClick={() => setConnectPromptOpen(true)}
          >
            提示词一键连接
          </button>
          <button
            ref={quickOnboardButton}
            type="button"
            className="lw-secondary"
            data-testid="agent-quick-onboard"
            onClick={() => setQuickOnboardOpen(true)}
          >
            快速接入本机智能体
          </button>
          <button ref={addButton} type="button" className="lw-primary" data-testid="agent-create" onClick={() => setEditing({ mode: 'create' })}>
            <WorkbenchIcon name="add" />添加智能体
          </button>
        </div>
      </header>

      <ConnectPromptModal
        open={connectPromptOpen}
        onClose={() => setConnectPromptOpen(false)}
        existingAgents={displayAgents.map((agent) => ({
          name: agent.name,
          platform: agentPlatformLabel(agent) ?? agent.adapterType,
          status: HEALTH_LABEL[agent.health] ?? agent.health,
        }))}
      />

      {quickOnboardOpen && (
        <AgentOnboardingWizard
          client={client}
          teamId={currentTeamId || undefined}
          onClose={() => {
            setQuickOnboardOpen(false);
            quickOnboardButton.current?.focus();
            onRegistryChanged?.();
            void load();
          }}
          onNavigate={(hash) => {
            window.location.hash = hash;
          }}
        />
      )}

      {codexReview && !editing && agents.some(agent => agent.id === codexReview && agent.enabled) &&
        <CodexMemoryTrust key={codexReview} agentId={codexReview} dismiss={() => setCodexReview('')} />}
      {notice && (
        <p className="agents-notice" role="status">
          {notice}
        </p>
      )}
      {error && <p className="agents-error" role="alert">{error}</p>}
      {statusError && <p className="agents-error" role="alert">状态查询失败：{statusError}</p>}
      {presetError && <p className="agents-error" role="alert">
        预设读取失败：{presetError}{' '}
        <button type="button" onClick={() => setPresetAttempt((value) => value + 1)}>重试预设</button>
      </p>}

      {loading && <p className="muted">加载智能体中…</p>}

      {!loading && !error && agents.length === 0 && (
        <section className="agents-empty" data-testid="d03-empty">
          <div data-testid="agents-empty">
            <ConnectionIllustration />
            <h3>添加你的第一个智能体</h3>
            <p>选择平台后，Daxe 会准备该平台的连接配置。</p>
          </div>
        </section>
      )}

      {!loading && <MyDevicesPanel onDevices={onDevices} client={client} refreshKey={agents.length + statuses.length} />}

      <section className="agent-grid" data-testid="agent-grid">
        {visible.map((agent) => {
          const status = statusOf(agent);
          const agentAccountProfiles = accountProfiles.filter(
            (profile) => profile.agentId === agent.id,
          );
          const accountPoolDot = accountPoolIndicator(agentAccountProfiles);
          const repairing = Boolean(healthBusyMap[agent.id]);
          const mcp = mcpHealth?.get(agent.id);
          const platformLabel = agentPlatformLabel(agent);
          const savedPending = pendingSetups[agent.id];
          const isUnfinishedRemote =
            agent.adapterType === 'external' &&
            agent.scope === 'remote' &&
            Boolean(agent.remotePlatform) &&
            (Boolean(savedPending) ||
              Boolean(remoteLoginNeeds(agent, status)) ||
              !(healthOverrides[agent.id] ?? status?.healthMatrix)?.allReady);
          const resumePayload: PendingRemoteSetup | null = isUnfinishedRemote
            ? savedPending ?? {
                agentId: agent.id,
                name: agent.name,
                cloud: null,
                platform: agent.remotePlatform as PendingRemoteSetup['platform'],
                teamId: agent.teamId ?? currentTeamId,
                promptText: '',
                commands: null,
                connState:
                  agent.health === 'connected' || status?.status === 'idle' || status?.status === 'working'
                    ? 'connected'
                    : 'checking',
                updatedAt: new Date().toISOString(),
              }
            : null;
          return (
            <article key={agent.id} className={`agent-card status-${status?.status ?? 'unknown'}`} data-testid="agent-card" data-agent-id={agent.id}>
              <header className="agent-card-head">
                <button type="button" className="agent-card-title" onClick={() => setSelected(agent.id)}>
                  <span className="workbench-agent-mark"><ChatAgentIcon agent={agent} size={18} /></span>
                  {platformLabel && <span className="agent-platform-label">{platformLabel}</span>}
                  <span>{agent.name}</span>
                </button>
                <span className="agent-origin">{agent.deviceId || agent.scope === 'remote' ? '远程' : '本机'}</span>
              </header>
              <AgentStatusSummary agent={agent} status={status} />
              {verifying === agent.id && <p role="status">正在自动核验近期会话回复…</p>}
              {status?.remoteLoad && <div className="muted" data-testid="remote-load">
                <strong>{status.remoteLoad.stale ? '远端失联 · 最后采样' :
                  ({ memory: '内存紧张 · 暂停新任务', cpu: 'CPU 繁忙 · 暂停新任务',
                    recovering: '等待负载稳定', normal: '远程负载' })[status.remoteLoad.pressure]}</strong>
                {' · '}{new Date(status.remoteLoad.at).toLocaleTimeString()}
                <div>CPU {status.remoteLoad.cpu == null ? '—' : status.remoteLoad.cpu + '%'} · 可用内存
                  {' '}{(status.remoteLoad.availableMiB / 1024).toFixed(1)} / {(status.remoteLoad.totalMiB / 1024).toFixed(1)} GB</div>
                <div>桥接宿主{status.remoteLoad.pid ? ' PID ' + status.remoteLoad.pid : ''} · {(status.remoteLoad.rssMiB / 1024).toFixed(1)} GB</div>
                <div>JS 堆 {status.remoteLoad.heapPercent}%{status.remoteLoad.heapLimitMiB ? '（上限 ' + status.remoteLoad.heapLimitMiB + ' MiB）' : ''}
                  {' · '}{status.remoteLoad.active} 个活跃会话</div>
                {status.remoteLoad.incident && <div role="status">{status.remoteLoad.incident}</div>}
              </div>}
              {remoteLoginNeeds(agent, status) && (
                <RemoteLoginCardNotice
                  agent={agent}
                  status={status}
                  onSignedIn={() => { void load(); onRegistryChanged?.(); }}
                />
              )}
              {mcp && <McpCardSummary agent={mcp} checking={mcpChecking.includes(agent.id)} />}
              {agent.adapterType === 'workbuddy' && agent.scope === 'local' && !agent.deviceId && agent.enabled &&
                <WorkBuddyCliLogin card onChecked={(ready) => {
                  if (!agent.command && (ready !== (agent.health === 'connected') || agent.health === 'unknown')) {
                    void probe(agent, true);
                  }
                }} />}
              {agent.platformId === 'grok' && agent.scope === 'local' && !agent.deviceId &&
                agent.health === 'unauthenticated' && (
                  <GrokLoginGuide
                    compact
                    busy={grokCheckingId === agent.id}
                    detail={agent.healthDetail}
                    onRedetect={() => redetectGrok(agent)}
                  />
                )}
              {repairNotes[agent.id] && <p className="agent-repair-note" role="status">{repairNotes[agent.id]}</p>}
              {repairPrompts[agent.id] && (
                <details className="agent-repair-prompt">
                  <summary>
                    <span>未完全修复 · 查看修复提示词</span>
                    <button
                      type="button"
                      className="agent-repair-prompt__copy"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const text = repairPrompts[agent.id]!;
                        const details = event.currentTarget.closest('details');
                        void copyToClipboard(text).then(copied => {
                          const result = { id: agent.id, copied };
                          setPromptCopy(result);
                          if (!copied && details) details.open = true;
                          if (copied) setTimeout(() => setPromptCopy(current => current === result ? null : current), 2000);
                        });
                      }}
                    >
                      {promptCopy?.id === agent.id && promptCopy.copied ? '已复制' : '复制提示词'}
                    </button>
                  </summary>
                  <pre className="agent-repair-prompt__body">{repairPrompts[agent.id]}</pre>
                  {promptCopy?.id === agent.id && !promptCopy.copied && <p role="alert">复制失败，请选择上方提示词手动复制。</p>}
                </details>
              )}
              <footer className="agent-card-actions">
                {resumePayload && (
                  <button
                    type="button"
                    className="lw-primary"
                    data-testid="agent-resume-setup"
                    data-agent-id={agent.id}
                    onClick={() =>
                      setEditing({
                        mode: 'create',
                        teamId: agent.teamId ?? currentTeamId,
                        resumeRemote: resumePayload,
                      })
                    }
                  >
                    继续添加
                  </button>
                )}
                <a className="lw-secondary" href={`#/chat?agent=${encodeURIComponent(agent.id)}`}>会话</a>
                {onOpenConnection && (
                  <button
                    type="button"
                    data-testid="agent-connection-detail"
                    data-detail-agent-id={agent.id}
                    onClick={() => onOpenConnection(agent)}
                  >
                    连接详情
                  </button>
                )}
                <button
                  type="button"
                  className="lw-secondary agent-account-pool"
                  data-testid="agent-account-pool"
                  data-agent-id={agent.id}
                  aria-haspopup="dialog"
                  aria-label={`${agent.name} 账号池${
                    agentAccountProfiles.length >= 1 ? `（${agentAccountProfiles.length}）` : ''
                  }${accountPoolDot === 'circuit_open' ? '，存在已熔断账号' : accountPoolDot === 'cooling' ? '，存在冷却中账号' : ''}`}
                  title={
                    accountPoolDot === 'circuit_open'
                      ? '存在已熔断账号，点击管理账号池'
                      : accountPoolDot === 'cooling'
                        ? '存在冷却中账号，点击管理账号池'
                        : '管理当前智能体的账号池'
                  }
                  onClick={() => setAccountPoolAgentId(agent.id)}
                >
                  账号池{agentAccountProfiles.length >= 1 ? ` (${agentAccountProfiles.length})` : ''}
                  {accountPoolDot && (
                    <span
                      className="account-pool-dot"
                      data-state={accountPoolDot}
                      aria-hidden="true"
                    />
                  )}
                </button>
                <button type="button" className="agent-repair" disabled={repairing}
                  aria-busy={repairing} onClick={() => void runHealthCheck(agent, 'auto')}>
                  {repairing ? '修复中…' : '一键修复'}
                </button>
                <details className="agent-more" onBlur={e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                }} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false; }}>
                  <summary aria-label={`更多操作 · ${agent.name}`} title="更多操作">•••</summary>
                  <div onClick={e => { e.currentTarget.closest('details')!.open = false; }}>
                    {agent.adapterType === 'external' && (
                      <button type="button" onClick={() => setConnection({ agent })}>连接信息</button>
                    )}
                    <button type="button" onClick={() => setEditing({ mode: 'edit', id: agent.id, initial: fromAgent(agent) })}>
                      编辑
                    </button>
                    <button type="button" onClick={() => setEditing({ mode: 'clone', id: agent.id, initial: { ...fromAgent(agent), name: `${agent.name} 副本` } })}>
                      克隆
                    </button>
                    <button type="button" className="danger" onClick={() => void remove(agent)} aria-label={`删除 ${agent.name}`}>
                      删除
                    </button>
                  </div>
                </details>
              </footer>
            </article>
          );
        })}
      </section>

      <AgentMemory api={client} teams={teams} currentTeamId={currentTeamId} />
      {editing?.mode === 'create' && (
        <dialog ref={addDialog} className="agent-add-dialog" aria-labelledby="agent-form-title" onClose={closeAddDialog}>
          <AgentForm
            key={editing.resumeRemote?.agentId ?? 'new'}
            mode="create"
            presets={presets}
            initial={{ ...EMPTY_FORM, platformId: '', adapterType: 'custom' }}
            teams={teams}
            defaultTeamId={editing.teamId ?? currentTeamId}
            addToTeam={editing.teamId}
            labels={labels}
            resumeRemote={editing.resumeRemote}
            onCreateTeam={onCreateTeam}
            onCancel={() => addDialog.current?.close()}
            onSubmit={submit}
            onBatchCreated={async () => {
              setPendingSetups(readPendingRemoteSetups());
              await load();
            }}
          />
        </dialog>
      )}
      {editing && editing.mode !== 'create' && <div ref={formHost}>
        <AgentForm
          mode={editing.mode}
          presets={presets}
          initial={editing.initial ?? { ...EMPTY_FORM, teamId: currentTeamId }}
          teams={teams}
          labels={labels}
          agentId={editing.id}
          onCancel={() => setEditing(null)}
          onSubmit={submit}
        />
      </div>}

      {connection && (
        <section ref={workerPanel} className="agent-form" aria-label="外部 Agent 连接信息" tabIndex={-1}>
          <h2>{connection.agent.name} · 连接信息</h2>
          <p>生成连接密钥后，到智能体所在的客户端添加下方 MCP 地址和密钥。</p>
          <p><code>{window.location.origin}{connection.mcpPath ?? '/api/agent-worker/mcp'}</code></p>
          {connection.token && <label className="agent-field">
            <span>连接密钥（仅在生成后显示）</span>
            <input readOnly value={connection.token} onFocus={(event) => event.target.select()} />
          </label>}
          <button type="button" disabled={connecting} onClick={() => void changeKey(connection.agent)}>生成新密钥（旧密钥失效）</button>{' '}
          <button type="button" disabled={connecting} onClick={() => void changeKey(connection.agent, true)}>撤销密钥</button>{' '}
          {connection.agent.platformId && <button type="button" disabled={connecting} onClick={() => void createMcpConnection(connection.agent)}>生成 MCP 配置</button>}
          <button type="button" disabled={connecting} onClick={() => setConnection(null)}>关闭</button>
        </section>
      )}

      {mcpConnection && (
        <section className="agent-form" data-testid="mcp-connection-config" aria-label="MCP 连接配置">
          <h2>{mcpConnection.connection.label} · MCP 连接配置</h2>
          <p className="muted">推荐：{mcpConnection.connection.recommended} · 本次方式：{mcpConnection.connection.mode}（{mcpConnection.connection.credentialKind === 'worker_key' ? 'Worker 密钥' : '用户作用域凭据'}） · 实际入口：<code>{mcpConnection.connection.endpoint}</code> · 凭据仅显示一次</p>
          {mcpConnection.connection.restriction && <p className="muted">{mcpConnection.connection.restriction}</p>}
          <p>原生端点：<code>{mcpConnection.connection.native.endpoint}</code></p>
          <pre data-testid="mcp-native-config">{JSON.stringify(mcpConnection.connection.native.mcpJson, null, 2)}</pre>
          <p>兼容桥端点：<code>{mcpConnection.connection.bridge.endpoint}</code></p>
          <pre>{JSON.stringify(mcpConnection.connection.bridge.mcpJson, null, 2)}</pre>
          <label className="agent-field">
            <span>一次性凭据（不要写入仓库）</span>
            <input readOnly value={mcpConnection.token} onFocus={(event) => event.target.select()} />
          </label>
          <button type="button" onClick={() => void testMcpConnection()}>发现工具并验证</button>{' '}
          <button type="button" onClick={() => void rotateMcpConnection()}>重连（轮换密钥）</button>{' '}
          <button type="button" onClick={() => void revokeMcpConnection()}>撤销连接</button>{' '}
          <button type="button" onClick={() => setMcpConnection(null)}>关闭</button>
          {mcpResult && <p role="status">{mcpResult}</p>}
        </section>
      )}
      {selectedAgent && (
        <AgentDetail
          agent={selectedAgent}
          status={statusOf(selectedAgent)}
          runs={runs}
          healthBusy={Boolean(healthBusyMap[selectedAgent.id])}
          onRecheckHealth={() => void runHealthCheck(selectedAgent)}
          onFixHealthDimension={(dim) => void runHealthCheck(selectedAgent, dim)}
          onClose={() => setSelected(null)}
          onToggleEnabled={(enabled) => void toggleEnabled(selectedAgent, enabled)}
          onStop={() => void emergencyStop(selectedAgent)}
          onOpenLogs={(runId) => {
            window.location.hash = `#/runs?run=${encodeURIComponent(runId)}`;
          }}
        />
      )}
      {accountPoolAgentId && (() => {
        const poolAgent = agents.find((agent) => agent.id === accountPoolAgentId);
        if (!poolAgent) return null;
        return (
          <AccountPoolDrawer
            agent={poolAgent}
            teamId={poolAgent.teamId ?? currentTeamId ?? null}
            client={client}
            initialProfiles={accountProfiles.filter(
              (profile) => profile.agentId === poolAgent.id,
            )}
            onClose={() => setAccountPoolAgentId(null)}
            onChanged={(items) => {
              setAccountProfiles((previous) => [
                ...previous.filter((profile) => profile.agentId !== poolAgent.id),
                ...items,
              ]);
            }}
          />
        );
      })()}
    </div>
  );
}
