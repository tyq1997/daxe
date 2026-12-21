import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createApiClient } from '../../lib/api.ts';
import { TeamAccessPrompt, classifyWorkflowAccess } from '../../components/TeamAccessPrompt.tsx';
import { agentTeamHeaders } from './team-auth.ts';
import type { MyDeviceView } from './MyDevicesPanel.tsx';
import { AgentList } from './AgentList.tsx';
import { ConnectionWizard } from './ConnectionWizard.tsx';
import { ConnectPromptModal } from './ConnectPromptModal.tsx';
import { watchAgentRegistry } from '../../lib/agent-registry-events.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { codexDisplayAgents } from './logic.ts';
import { formatModelLabel } from './model-display.ts';
import { RunSessionSidebar } from './RunSessionSidebar.tsx';
import { AgentHealthMatrix, type AgentHealthDimensionData, type AgentHealthMatrixData } from './AgentHealthMatrix.tsx';
import { useAgentStatus } from '../../hooks/use-agent-status.ts';
import type { AgentRecord } from './types.ts';
import {
  buildMcpView,
  mcpCheckableIds,
  mcpFilterGroup,
  mcpGuidanceFor,
  mergeMcpHealth,
  type McpAgentView,
  type McpApiAgent,
  type McpApiHealth,
  type McpApiRecovery,
} from './mcp-health/logic.ts';
import {
  McpConnectionDetail,
  type McpGuidance,
} from './mcp-health/McpHealth.tsx';

type StatusKey =
  | 'ready'
  | 'unknown'
  | 'working'
  | 'unverified'
  | 'disconnected'
  | 'unauthorized'
  | 'rate-limited'
  | 'awaiting-approval'
  | 'paused'
  | 'disabled'
  | 'error';

interface Filters {
  search: string;
  platform: string;
  device: string;
  status: string;
  mcp: string;
}

interface Recovery {
  label: string;
}

interface WorkbenchItem {
  id: string;
  description?: string;
  name: string;
  platform: string;
  device: string;
  deviceKey: string;
  authorization: string;
  model: string;
  scope: string;
  status: StatusKey;
  statusLabel: string;
  mcp: McpAgentView;
  facts: Array<[string, string]>;
  recovery?: Recovery;
}

interface AgentConnectionView {
  id: string;
  agentId: string;
  platformId: string;
  deviceId: string;
  accountRef: string;
  sessionKey: string;
  state: string;
  probeStatus: string;
  probeDetail: string | null;
  probedAt: string | null;
  capabilities: { model: string; mcp: string; memory: string };
  agentName: string;
  teamId: string | null;
  authorization: { accountRef: string; configured: boolean };
}

const STATUS_LABELS: Record<StatusKey, string> = {
  ready: '可用',
  unknown: '连接状态未知',
  working: '工作中',
  unverified: '未验证',
  disconnected: '已断开',
  unauthorized: '401 未授权',
  'rate-limited': '429 限流',
  'awaiting-approval': '等待审批',
  paused: '已暂停',
  disabled: '已停用',
  error: '异常',
};

const EMPTY_FILTERS: Filters = { search: '', platform: '', device: '', status: '', mcp: '' };
/** hash 切换会重挂载 React 岛；筛选条件在会话内保留，避免反复输入。 */
let rememberedFilters: Filters = { ...EMPTY_FILTERS };

function statusFromText(text: string | null | undefined): StatusKey | null {
  const value = (text ?? '').toLocaleLowerCase();
  if (value.includes('429') || value.includes('rate') || value.includes('限流')) return 'rate-limited';
  if (value.includes('401') || value.includes('unauthor') || value.includes('未授权')) return 'unauthorized';
  if (value.includes('paused') || value.includes('暂停')) return 'paused';
  if (value.includes('offline') || value.includes('disconnect') || value.includes('断开')) return 'disconnected';
  if (value.includes('unverified') || value.includes('未验证')) return 'unverified';
  return null;
}

function shortRef(ref: string): string {
  if (!ref) return '未配置';
  return ref.length <= 12 ? ref : `${ref.slice(0, 8)}…`;
}

function agentDevice(agent: AgentRecord): string {
  return agent.deviceId || (agent.scope === 'local' ? '本机' : '远程 Worker');
}

function agentPlatform(agent: AgentRecord): string {
  // TAN-11085：云任务与 PC 助理必须分开显示；桌面扫码登录不是第三方应用授权。
  // 这两个能力是 Open API 通道，不进入现有 AgentPlatformId 向导枚举。
  const platformId = String(agent.platformId ?? '');
  if (platformId === 'workbuddy-cloud') return 'WorkBuddy 云任务';
  if (platformId === 'workbuddy-localassistant') return 'WorkBuddy PC 助理';
  return agent.platformId ?? agent.adapterType;
}

function mapAgents(
  agents: AgentRecord[],
  connections: AgentConnectionView[] | null,
  statuses: ReturnType<typeof useAgentStatus>['items'],
  mcpViews: ReadonlyMap<string, McpAgentView>,
  devices: MyDeviceView[],
): WorkbenchItem[] {
  const deviceByAgent = new Map(devices.flatMap(device =>
    device.agents.map(agent => [agent.id, device] as const)));
  const byAgent = new Map<string, AgentConnectionView>();
  for (const connection of connections ?? []) {
    if (!byAgent.has(connection.agentId)) byAgent.set(connection.agentId, connection);
  }
  return agents.map((agent) => {
    const connection = byAgent.get(agent.id);
    const device = deviceByAgent.get(agent.id);
    const deviceName = device?.name ?? agentDevice(agent);
    const live = statuses.find(s => s.agentId === agent.id);
    const hasReply = live?.healthMatrix?.dimensions.some(d => d.key === 'sessionReady' && d.status === 'ok');
    const native = agent.scope === 'local' && !agent.deviceId;
    const inferred = statusFromText(connection?.probeDetail);
    let status: StatusKey = 'unknown';
    if (!agent.enabled) status = 'disabled';
    else if (!native && live?.status === 'offline') status = 'disconnected';
    else if (hasReply) status = live?.status === 'working' ? 'working' : 'ready';
    else if (agent.health === 'unauthenticated') status = 'unauthorized';
    else if (connection?.state === 'canceled' || agent.health === 'missing') status = 'disconnected';
    else if (connection?.state === 'awaiting_approval') status = 'awaiting-approval';
    else if (inferred) status = inferred;
    else if (connection?.probeStatus === 'unverified') status = 'unverified';
    else if (connection?.probeStatus === 'ready') status = 'ready';
    const rawModels = agent.models?.length ? agent.models : live?.models;
    const models = rawModels?.length
      ? [...new Set(rawModels.map((id) => formatModelLabel(id, undefined, true)))].join('、')
      : formatModelLabel(agent.modelRef || live?.defaultModel, undefined, true);
    const mcp = mcpViews.get(agent.id) ?? buildMcpView(agent, live, undefined);
    return {
      id: agent.id,
      name: agent.name,
      description: agent.description ?? undefined,
      platform: agentPlatform(agent),
      device: deviceName,
      deviceKey: device?.key ?? 'fallback:' + deviceName,
      authorization: connections === null ? '授权状态未知' : connection?.authorization?.configured
        ? `已配置（${shortRef(connection.authorization.accountRef)}）`
        : agent.teamId
          ? `团队凭据待配置 · ${shortRef(agent.teamId)}`
          : '未配置账号凭据',
      model: models || '未配置模型',
      scope: `${agent.scope === 'local' ? '本机' : '远程'}${agent.teamId ? ` · 团队 ${agent.teamId}` : ' · 个人'}`,
      status,
      statusLabel: STATUS_LABELS[status],
      mcp,
      facts: [
        ['平台', agentPlatform(agent)],
        ['连接设备', deviceName],
        ['授权', connections === null ? '未知' : connection?.authorization?.configured
          ? `已配置账号引用 ${shortRef(connection.authorization.accountRef)}`
          : native ? '沿用本机客户端授权' : '未配置账号凭据'],
        ['模型', models || '未配置模型'],
        ['运行位置', native ? '本机' : '远程'],
        ['归属', agent.teamId ? `团队 ${agent.teamId}` : '个人工作区'],
        ['会话', hasReply ? '已验证可用' : connection?.sessionKey ?? '等待会话回复'],
        ['连接状态', STATUS_LABELS[status]],
      ],
      recovery: status === 'unverified'
        ? { label: '重新探测连接' }
        : status === 'disconnected' || status === 'unauthorized' || status === 'rate-limited'
          ? { label: '重新探测' }
          : undefined,
    };
  });
}

function matches(item: WorkbenchItem, filters: Filters): boolean {
  const corpus = [item.name, item.description, item.platform, item.device, item.authorization, item.model, item.scope, item.statusLabel]
    .join(' ')
    .toLocaleLowerCase();
  return (
    (!filters.search || corpus.includes(filters.search.toLocaleLowerCase())) &&
    (!filters.platform || filters.platform === item.platform) &&
    (!filters.device || filters.device === item.deviceKey) &&
    (!filters.status || filters.status === item.statusLabel) &&
    (!filters.mcp || filters.mcp === mcpFilterGroup(item.mcp.health))
  );
}

export function AgentWorkbench({ teams = [], onCreateTeam }: {
  teams?: readonly { id: string; name: string }[];
  onCreateTeam?: () => void;
}): JSX.Element {
  const client = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [devices, setDevices] = useState<MyDeviceView[]>([]);
  const [filters, setFilters] = useState<Filters>({ ...rememberedFilters });
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [primaryError, setError] = useState<ApiError | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [connections, setConnections] = useState<AgentConnectionView[] | null>(null);
  const [connectionError, setConnectionError] = useState<ApiError | null>(null);
  const [connectionsLoading, setConnectionsLoading] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const connectionRetryRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [sessionRailOpen, setSessionRailOpen] = useState(false);
  const [healthBusy, setHealthBusy] = useState(false);
  const [connectPromptOpen, setConnectPromptOpen] = useState(false);
  const [healthOverrides, setHealthOverrides] = useState<Record<string, AgentHealthMatrixData>>({});
  const { items: agentStatuses } = useAgentStatus();
  const [mcpEntries, setMcpEntries] = useState<Record<string, McpApiAgent>>({});
  const [mcpError, setMcpError] = useState('');
  const [mcpNotice, setMcpNotice] = useState('');
  const [mcpChecking, setMcpChecking] = useState<ReadonlySet<string>>(() => new Set());
  const [mcpActionBusy, setMcpActionBusy] = useState<string | null>(null);
  const [mcpGuidance, setMcpGuidance] = useState<(McpGuidance & { agentId: string }) | null>(null);
  const mcpBusyRef = useRef(false);
  const detailRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!selectedId) return;
    detailRef.current?.focus({ preventScroll: true });
    detailRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedId]);
  useEffect(() => {
    setMcpNotice('');
    setMcpGuidance(null);
  }, [selectedId]);
  const closeDetail = () => {
    setSelectedId(null);
    triggerRef.current?.focus();
  };
  const railTriggerRef = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);

  const load = useCallback(async (background = false): Promise<void> => {
    const current = ++generation.current;
    const fresh = (): boolean => current === generation.current;
    if (!background) setLoading(true);
    setError(null);
    setActionError('');
    try {
      const { items } = await client.get<{ items: AgentRecord[] }>('/api/agents');
      if (fresh()) {
        setAgents(items);
        setSelectedId((id) => items.some((agent) => agent.id === id) ? id : null);
      }
    } catch (cause) {
      if (fresh()) setError(ApiError.from(cause));
    } finally {
      if (fresh()) setLoading(false);
    }
  }, [client]);

  const loadMcp = useCallback(async (background = false): Promise<void> => {
    if (!background) setMcpError('');
    try {
      const { items } = await client.get<{ items: McpApiAgent[] }>('/api/mcp/agents', { retries: 0 });
      const next: Record<string, McpApiAgent> = {};
      for (const item of items) next[item.id] = item;
      setMcpEntries(next);
      setMcpError('');
    } catch (cause) {
      setMcpError(cause instanceof Error ? cause.message : 'MCP 状态读取失败');
    }
  }, [client]);

  useEffect(() => {
    void load();
    const unwatch = watchAgentRegistry(() => void load(true));
    return () => { unwatch(); generation.current++; };
  }, [load, reloadToken]);

  // 巡检或实际工具调用产生新证据时刷新详情。普通状态心跳不重复请求。
  const mcpRevision = agentStatuses.map(s => {
    const dim = s.healthMatrix?.dimensions.find(d => d.key === 'mcpHealthy');
    return [s.agentId, dim?.status, dim?.lastCheckedAt, dim?.evidenceSource].join('/');
  }).sort().join('|');
  useEffect(() => {
    const timer = setTimeout(() => void loadMcp(), 200);
    return () => clearTimeout(timer);
  }, [loadMcp, reloadToken, mcpRevision]);

  useEffect(() => {
    const controller = new AbortController();
    setConnectionsLoading(true);
    void client.get<{ items: AgentConnectionView[] }>('/api/agent-connections', { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        if (connectionRetryRef.current && document.activeElement === connectionRetryRef.current) {
          headingRef.current?.focus();
        }
        setConnections(items);
        setConnectionError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setConnections(null);
        setConnectionError(ApiError.from(cause));
      })
      .finally(() => { if (!controller.signal.aborted) setConnectionsLoading(false); });
    return () => controller.abort();
  }, [client, reloadToken, connectionAttempt]);

  const updateFilters = (patch: Partial<Filters>): void => {
    const next = { ...filters, ...patch };
    rememberedFilters = next;
    setFilters(next);
  };
  const clearFilters = (): void => {
    rememberedFilters = { ...EMPTY_FILTERS };
    setFilters({ ...EMPTY_FILTERS });
  };

  const currentTeam = readCurrentTeam(globalThis.localStorage) ?? undefined;
  const mcpViews = useMemo(() => {
    const map = new Map<string, McpAgentView>();
    for (const agent of agents) {
      const status = agentStatuses.find((item) => item.agentId === agent.id);
      map.set(agent.id, buildMcpView(agent, status, mcpEntries[agent.id]));
    }
    return map;
  }, [agents, agentStatuses, mcpEntries]);
  const items = useMemo(
    () => mapAgents(codexDisplayAgents(agents, currentTeam).items, connections, agentStatuses, mcpViews, devices),
    [agents, connections, currentTeam, agentStatuses, mcpViews, devices],
  );
  const deviceOptions = new Map(devices.map(device => [device.key, device.name]));
  for (const item of items) deviceOptions.set(item.deviceKey, item.device);
  const filtered = useMemo(() => items.filter(item => matches(item, filters)), [items, filters]);
  const mcpCheckIds = useMemo(() => mcpCheckableIds(items), [items]);
  const visibleAgentIds = useMemo(() => new Set(filtered.map((item) => item.id)), [filtered]);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const selectedMcp = selectedId ? mcpViews.get(selectedId) ?? null : null;
  const selectedAgent = agents.find((agent) => agent.id === selectedId);
  /** D06：工作台按 Agent 选中；侧栏只展示该 Agent 的真实 C01 连接，不靠同名猜会话。 */
  const selectedConnection = useMemo(
    () => connections?.find((connection) => connection.agentId === selectedId) ?? null,
    [connections, selectedId],
  );
  const distinct = (key: 'platform' | 'status'): string[] =>
    [...new Set(items.map((item) => (key === 'status' ? item.statusLabel : item[key])))].sort();

  const recover = async (item: WorkbenchItem): Promise<void> => {
    if (!item.recovery) return;
      setBusy(true);
    setActionError('');
    try {
      await client.post(`/api/agents/${encodeURIComponent(item.id)}/probe`, {});
      setReloadToken((value) => value + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '恢复操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  /** 单个/批量复查共用一个入口：请求未结束前拒绝第二次提交。 */
  const runMcpCheck = async (ids: string[]): Promise<void> => {
    if (!ids.length || mcpBusyRef.current) return;
    mcpBusyRef.current = true;
    setMcpChecking(new Set(ids));
    setMcpError('');
    setMcpNotice('');
    try {
      const result = await client.post<{
        items: Array<Partial<McpApiHealth> & { id: string; recovery?: McpApiRecovery | null }>;
      }>('/api/mcp/agents/check', { ids: ids.slice(0, 50) }, { retries: 0, timeoutMs: 60_000 });
      setMcpEntries((previous) => {
        const next = { ...previous };
        for (const item of result.items ?? []) {
          next[item.id] = mergeMcpHealth(previous[item.id], item.id, item);
        }
        return next;
      });
      setMcpNotice(
        result.items?.length
          ? `已复查 ${result.items.length} 个连接，状态以服务端返回为准。`
          : '没有可复查的连接。',
      );
      await loadMcp(true);
    } catch (cause) {
      setMcpError(cause instanceof Error ? cause.message : 'MCP 复查失败，请重试');
    } finally {
      mcpBusyRef.current = false;
      setMcpChecking(new Set());
    }
  };

  /** M03 的安全恢复只发请求；成功与否由服务端随后返回的证据决定。 */
  const runMcpRecover = async (view: McpAgentView): Promise<void> => {
    if (mcpBusyRef.current || !view.action || view.action.kind !== 'repair') return;
    mcpBusyRef.current = true;
    setMcpActionBusy(view.id);
    setMcpError('');
    setMcpNotice('');
    setMcpGuidance(null);
    try {
      const result = await client.post<
        Partial<McpApiHealth> & {
          id: string;
          repairNote?: string;
          recovery?: McpApiRecovery | null;
        }
      >(`/api/mcp/agents/${encodeURIComponent(view.id)}/recover`, {}, { retries: 0, timeoutMs: 60_000 });
      setMcpEntries((previous) => ({
        ...previous,
        [view.id]: mergeMcpHealth(previous[view.id], view.id, result),
      }));
      setMcpNotice(
        result.repairNote ??
          '已登记恢复，等待新的运行时证据；状态不会因为点击按钮直接改为正常。',
      );
      await loadMcp(true);
    } catch (cause) {
      setMcpError(cause instanceof Error ? cause.message : '安全恢复失败，请稍后重试');
    } finally {
      mcpBusyRef.current = false;
      setMcpActionBusy(null);
    }
  };

  const handleMcpAction = (view: McpAgentView): void => {
    if (!view.action) return;
    setMcpNotice('');
    if (view.action.kind === 'repair') {
      void runMcpRecover(view);
      return;
    }
    setMcpGuidance({ agentId: view.id, ...mcpGuidanceFor(view) });
  };

  const selectedHealthMatrix = useMemo(() => {
    if (!selectedId) return null;
    const live = agentStatuses.find(s => s.agentId === selectedId)?.healthMatrix;
    const updated = healthOverrides[selectedId];
    return updated && (!live || updated.updatedAt > live.updatedAt) ? updated : live ?? null;
  }, [agentStatuses, healthOverrides, selectedId]);

  const recheckHealth = async (agentId: string, dim?: AgentHealthDimensionData): Promise<void> => {
    setHealthBusy(true);
    setActionError('');
    try {
      const updated = await client.post<AgentHealthMatrixData>(
        `/api/agents/${encodeURIComponent(agentId)}/health-check`,
        dim ? { fix: dim.key } : {},
        { headers: agentTeamHeaders(selectedAgent?.teamId), retries: 0, timeoutMs: 55_000 },
      );
      setHealthOverrides((prev) => ({ ...prev, [agentId]: updated }));
      setReloadToken((value) => value + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '6 维体检失败，请重试');
    } finally {
      setHealthBusy(false);
    }
  };

  const retry = (): void => setReloadToken((value) => value + 1);
  // 连接服务的网络或服务端故障只影响明细。登录、团队选择和权限错误沿用页面门禁。
  const connectionUnavailable = connectionError?.retryable ? connectionError : null;
  const error = primaryError ?? (!connectionUnavailable ? connectionError : null);
  const teamRequired = error && classifyWorkflowAccess(error) === 'team';
  const errorTestId = error?.status === 401 ? 'd03-401' : error?.status === 429 ? 'd03-429' : 'd03-error';

  return (
    <div className="d03-workbench" data-view="agents" data-testid="d03-workbench">
      <header className="d03-head">
        <div>
          <h1 tabIndex={-1} ref={headingRef}>智能体工作台</h1>
          <p className="muted">管理可执行任务的智能体，以及它们的会话和共享记忆。</p>
        </div>
        <div className="d03-head-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            data-testid="open-connect-prompt-btn"
            onClick={() => setConnectPromptOpen(true)}
          >
            提示词一键连接
          </button>
          <a className="wb-btn wb-btn-sm" href="#/agents?add=1">
            + 添加智能体
          </a>
          <a className="wb-btn wb-btn-sm" href="#/workbench">
            打开统一执行工作台 →
          </a>
        </div>
      </header>
      {!loading && !error && connectionUnavailable && (
        <section className="d03-state is-error" aria-label="连接明细" aria-busy={connectionsLoading}>
          <p role="alert">连接明细暂不可用：{connectionUnavailable.message}</p>
          <button ref={connectionRetryRef} type="button" aria-disabled={connectionsLoading}
            onClick={() => { if (!connectionsLoading) setConnectionAttempt((value) => value + 1); }}>
            {connectionsLoading ? '正在重试…' : '重试连接明细'}
          </button>
        </section>
      )}
      {items.length > 0 && !error && !loading && <div className="d03-filters" role="group" aria-label="连接筛选">
        <label>
          <span>搜索</span>
          <input
            type="search"
            data-testid="d03-search"
            placeholder="按名称、平台、设备或模型搜索"
            value={filters.search}
            onChange={(event) => updateFilters({ search: event.target.value })}
          />
        </label>
        <label>
          <span>平台</span>
          <select
            data-testid="d03-platform"
            value={filters.platform}
            onChange={(event) => updateFilters({ platform: event.target.value })}
          >
            <option value="">全部平台</option>
            {distinct('platform').map((value) => (
              <option key={value} value={value}>{value}</option>
            ))}
          </select>
        </label>
        <label>
          <span>设备</span>
          <select
            data-testid="d03-device"
            value={filters.device}
            onChange={(event) => updateFilters({ device: event.target.value })}
          >
            <option value="">全部设备</option>
            {Array.from(deviceOptions, ([value, name]) => (
              <option key={value} value={value}>{name}</option>
            ))}
          </select>
        </label>
        <label>
          <span>状态</span>
          <select
            data-testid="d03-status"
            value={filters.status}
            onChange={(event) => updateFilters({ status: event.target.value })}
          >
            <option value="">全部状态</option>
            {distinct('status').map((value) => (
              <option key={value} value={value}>{value}</option>
            ))}
          </select>
        </label>
        <label>
          <span>MCP</span>
          <select
            data-testid="d03-mcp"
            value={filters.mcp}
            onChange={(event) => updateFilters({ mcp: event.target.value })}
          >
            <option value="">全部 MCP 状态</option>
            <option value="attention">需处理</option>
            <option value="ready">正常</option>
            <option value="unknown">尚未验证</option>
          </select>
        </label>
        <button
          type="button"
          data-testid="d03-mcp-check-all"
          aria-busy={mcpChecking.size > 0}
          disabled={mcpChecking.size > 0 || mcpActionBusy !== null || mcpCheckIds.length === 0}
          title="复查全部可见连接；执行中不会重复提交"
          onClick={() => void runMcpCheck(mcpCheckIds)}
        >
          {mcpChecking.size > 0 ? '正在复查 MCP…' : '批量复查 MCP'}
        </button>
        <button type="button" data-testid="d03-clear-filters" onClick={clearFilters}>清除筛选</button>
      </div>}

      {teamRequired && <TeamAccessPrompt access="team" feature="智能体" teams={teams}
        {...(onCreateTeam ? { onCreateTeam } : {})} />}
      {error && !teamRequired && (
        <section className="d03-state is-error" data-testid={errorTestId} role="alert">
          <strong>{error.status === 401 ? '登录状态已失效（401）' : error.status === 429 ? '请求过于频繁（429）' : '加载失败'}</strong>
          <p>{error.message}</p>
          <div className="d03-state-actions">
            <button type="button" data-testid="d03-retry" onClick={retry}>重新加载</button>
            {error.status === 401 && <a href="#/login">重新登录</a>}
          </div>
        </section>
      )}

      {!error && loading && (
        <section className="d03-state" data-testid="d03-loading" role="status">
          正在读取智能体…
        </section>
      )}

      {!error && !loading && items.length > 0 && filtered.length === 0 && (
        <section className="d03-state is-empty" data-testid="d03-filter-empty">
          <strong>没有符合筛选条件的连接</strong>
          <p>当前共 {items.length} 条记录，可清除筛选后查看全部。</p>
          <button type="button" data-testid="d03-clear-filters-empty" onClick={clearFilters}>清除筛选</button>
        </section>
      )}

      {!error && mcpError && (
        <section className="d03-state is-error" role="alert" data-testid="d03-mcp-error">
          <p>MCP 状态暂不可用：{mcpError}</p>
          <button type="button" onClick={() => void loadMcp()} disabled={mcpChecking.size > 0}>
            重试读取 MCP 状态
          </button>
        </section>
      )}

      {/* D02 约定：智能体页即使没有记录也要渲染列表壳（含空态与深链宿主）。 */}
      {!error && !loading && (
        <div className={`d06-rail-layout${sessionRailOpen ? ' has-rail' : ''}`}>
        <div className={`d03-layout${selected ? ' has-detail' : ''}`}>
          <div className="d03-list">
            <AgentList
              onDevices={setDevices}
              visibleIds={visibleAgentIds}
              mcpHealth={mcpViews}
              mcpChecking={[...mcpChecking]}
              onRegistryChanged={() => {
                void load(true);
                void loadMcp(true);
                setConnectionAttempt((value) => value + 1);
              }}
              onOpenConnection={(agent) => {
                triggerRef.current = document.activeElement as HTMLElement;
                setSelectedId(agent.id);
              }}
              onCreateTeam={onCreateTeam}
            />
          </div>

          {selected && (
            <aside className="d03-detail" ref={detailRef} tabIndex={-1} data-testid="d03-detail" aria-label="连接详情"
              onKeyDown={event => { if (event.key === 'Escape' && !sessionRailOpen) closeDetail(); }}>
              <div className="d03-detail-head">
                <div>
                  <h2>{selected.name}</h2>
                  <p className="muted">{selected.platform} · {selected.device}</p>
                </div>
                <button type="button" className="health-recheck-btn" data-testid="d03-detail-close" onClick={closeDetail}>关闭详情</button>
              </div>
              {selectedHealthMatrix && (
                <AgentHealthMatrix
                  variant="full"
                  matrix={selectedHealthMatrix}
                  busy={healthBusy}
                  onRecheck={() => void recheckHealth(selected.id)}
                  onFix={(dim) => void recheckHealth(selected.id, dim)}
                />
              )}
              {selectedMcp && (
                <McpConnectionDetail
                  agent={selectedMcp}
                  checking={mcpChecking.has(selected.id)}
                  actionBusy={mcpActionBusy === selected.id}
                  notice={
                    mcpActionBusy === selected.id
                      ? ''
                      : mcpNotice || (mcpError ? `MCP 状态读取失败：${mcpError}` : '')
                  }
                  guidance={mcpGuidance?.agentId === selected.id ? mcpGuidance : null}
                  onCheck={(id) => void runMcpCheck([id])}
                  onAction={handleMcpAction}
                  onDismissGuidance={() => setMcpGuidance(null)}
                />
              )}
              {healthOverrides[selected.id]?.repairNote && <p className="agent-repair-note" role="status">
                {healthOverrides[selected.id]?.repairNote}
              </p>}
              <details className="d03-more-facts">
                <summary>平台与授权信息</summary>
                <dl className="d03-facts" data-testid="d03-facts">
                  {selected.facts.map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              {selected.recovery && !selectedHealthMatrix && (
                <div className="d03-recovery">
                  <button
                    type="button"
                    data-testid="d03-recover"
                    disabled={busy}
                    onClick={() => void recover(selected)}
                  >
                    {selected.recovery.label}
                  </button>
                </div>
              )}
              {actionError && <p className="d03-action-error" role="alert">{actionError}</p>}
              {/* TAN-11073 (D06)：进入会话详情与运行侧栏；只针对当前选中 Agent 的真实连接。 */}
              <div className="d06-detail-actions">
                <button
                  ref={railTriggerRef}
                  type="button"
                  data-testid="d06-open-session"
                  aria-expanded={sessionRailOpen}
                  aria-controls="d06-session-rail"
                  disabled={!selectedConnection}
                  title={selectedConnection ? undefined : connections === null ? '会话绑定状态未知' : '该 Agent 尚无会话绑定'}
                  onClick={() => setSessionRailOpen(true)}
                >
                  会话与运行
                </button>
              </div>
              {selectedAgent && connections !== null && <ConnectionWizard
                defaultKind="agents"
                triggerLabel="绑定现有会话"
                existingAgent={selectedAgent}
                onSaved={() => setConnectionAttempt((value) => value + 1)}
              />}
            </aside>
          )}
        </div>
        {sessionRailOpen && selectedConnection && (
          <div id="d06-session-rail" className="d06-rail-host">
            <RunSessionSidebar
              client={client}
              connectionId={selectedConnection.id}
              onClose={() => {
                setSessionRailOpen(false);
                requestAnimationFrame(() => railTriggerRef.current?.focus());
              }}
            />
          </div>
        )}
        </div>
      )}

      <ConnectPromptModal
        open={connectPromptOpen}
        onClose={() => setConnectPromptOpen(false)}
        existingAgents={items.map((item) => ({
          name: item.name,
          platform: item.platform,
          status: item.status,
        }))}
      />
    </div>
  );
}
