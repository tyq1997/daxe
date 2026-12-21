import { useEffect, useRef, useState, type FormEvent } from 'react';
import { findAgentPlatform, normalizeOpenClawPlatformId } from '@daex/core/agent-platforms';
import {
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_MODES,
  CODEX_UNSUPPORTED,
  buildCodexExecArgs,
  parseCodexExecArgs,
  type CodexApproval,
  type CodexSandbox,
} from '@daex/core/codex-cli';
import {
  SUPERAGENT_UNSUPPORTED,
  buildSuperAgentArgs,
  parseSuperAgentArgs,
} from '@daex/core/superagent';
import { DOUBAO_ACCESS_MODE_LABEL, DOUBAO_DOC_MODEL_IDS } from '@daex/core/doubao';
import { CodexMemoryTrust } from './CodexMemoryTrust.tsx';
import { createApiClient } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { WorkBuddyCliLogin } from './WorkBuddyCliLogin.tsx';
import { GrokLoginGuide } from './GrokLoginGuide.tsx';
import { ChatAgentIcon } from '../chat/ChatAgentIcon.tsx';
import { AgentMemoryImportFields, useAgentMemoryImport, type AgentMemoryImport } from './AgentMemoryImport.tsx';
import {
  remoteAntigravityCommand,
  remoteAntigravityPrompt,
  remoteCodexCommand,
  remoteCodexLoginCommand,
  remoteCodexPrompt,
  remotePrompt,
  remoteTraeCommand,
  remoteTraeLoginCommand,
  remoteTraePrompt,
  remoteWorkBuddyCommand,
  remoteWorkBuddyLoginCommand,
  remoteWorkBuddyPrompt,
  type DshRelay,
  type RemoteWorkBuddyCommands,
} from './remote-bootstrap.ts';
import { useRemoteLogin } from './remote-login.ts';
import { RemoteLoginPanel } from './RemoteLoginPanel.tsx';
import {
  clearPendingRemoteSetup,
  savePendingRemoteSetup,
  type PendingRemoteSetup,
} from './pending-setup.ts';
import {
  REMOTE_PLATFORM_OPTIONS,
  isRemoteLoginPlatform,
  remoteLoginPlatformLabel,
  remotePlatformOption,
  type RemoteBridgePlatform,
} from './remote-platforms.ts';
import { agentTeamHeaders } from './team-auth.ts';
import {
  AGY_MODE_LABEL,
  EMPTY_FORM,
  agentPlatformOptions,
  argOptionValue,
  buildAgyArgsFromForm,
  envValue,
  toAgentPayload,
  validateAgentForm,
  withArgOption,
  withEnvValue,
  type AgentFormValues,
  type AgentMcpChannel,
} from './logic.ts';
import type { LabelRecord } from '../labels/types.ts';
import type { TeamOption } from '../teams/team-context.ts';
import type {
  AgentCapabilitiesResponse,
  InstalledAgent,
  AgentMemoryConnection,
  AgentPresetView,
  CodexProfileResponse,
  SuperAgentProfileResponse,
  DoubaoProfileResponse,
  DshProfileResponse,
  OpenClawProfileResponse,
  OpenClawVerifyResponse,
} from './types.ts';

const CUSTOM_PLATFORMS = [
  { id: 'custom', label: '自定义命令' },
  { id: 'acp', label: '自定义 ACP' },
  { id: 'external', label: '其他客户端（MCP）' },
] as const;

const DOUBAO_STATUS_LABEL: Record<string, string> = {
  verified: '已验证',
  configured: '已配置（未实测）',
  blocked: '受阻',
  unsupported: '暂不支持',
};

/** TAN-11033：GET /api/agents/:id/coze-profile 的展示子集（真实状态由服务端计算）。 */
interface CozeProfileView {
  supported: boolean;
  configIssues: Array<{ field: string; message: string }>;
  capabilities: Array<{ key: string; label: string; state: string; detail: string; next: string | null }>;
  blocked: string[];
  mcp: { options: Array<{ mode: string; label: string; endpoint: string; available: boolean; reason: string | null }> };
  team: { schedule: { frequencySeconds: number; paused: boolean } | null };
  unsupported: string[];
}

/**
 * 新建 / 编辑 / 克隆表单。
 *
 * 字段与 `POST/PATCH /api/agents` 对齐：adapterType、命令、参数、env、cwd、默认模型。
 * 添加时由所选平台提供默认命令、参数和连接配置。
 */
export type { AgentMemoryImport } from './AgentMemoryImport.tsx';

export function AgentForm({
  initial,
  presets,
  mode,
  teams = [],
  defaultTeamId,
  addToTeam,
  labels = [],
  agentId,
  resumeRemote,
  onCreateTeam,
  onCancel,
  onSubmit,
  onBatchCreated,
}: {
  initial?: AgentFormValues;
  presets: AgentPresetView[];
  mode: 'create' | 'edit' | 'clone';
  teams?: TeamOption[];
  defaultTeamId?: string;
  addToTeam?: string;
  labels?: LabelRecord[];
  /** TAN-11024：编辑态用于读取真实能力状态与测试/重连/断开。 */
  agentId?: string;
  /** 恢复上次中断的远程智能体接入/登录流程。 */
  resumeRemote?: PendingRemoteSetup | null;
  onCreateTeam?: () => void;
  onCancel(): void;
  onSubmit(payload: Record<string, unknown>, imported?: AgentMemoryImport): Promise<void> | void;
  onBatchCreated?: () => Promise<void> | void;
}): JSX.Element {
  const [values, setValues] = useState<AgentFormValues>(initial ?? EMPTY_FORM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState('');
  const [busy, setBusy] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [recommendedName, setRecommendedName] = useState('');
  const memoryImport = useAgentMemoryImport();
  const [checkingInstalled, setCheckingInstalled] = useState(false);
  const [installedAgents, setInstalledAgents] = useState<InstalledAgent[] | null>(null);
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [localWizardQueue, setLocalWizardQueue] = useState<Array<{
    agent: InstalledAgent;
    values: AgentFormValues;
  }>>([]);
  const [localWizardIndex, setLocalWizardIndex] = useState(0);
  const [localWizardError, setLocalWizardError] = useState('');
  const [batchMessage, setBatchMessage] = useState('');
  const [grokChecking, setGrokChecking] = useState(false);
  const [grokDetected, setGrokDetected] = useState<string>('unknown');
  const [grokDetail, setGrokDetail] = useState<string | null>(null);
  const [addMode, setAddMode] = useState<'local' | 'remote' | 'other'>(
    resumeRemote ? 'remote' : initial?.platformId ? 'other' : 'local',
  );
  const [remotePlatform, setRemotePlatform] = useState<RemoteBridgePlatform>(resumeRemote?.platform ?? 'dsh');
  const [remoteName, setRemoteName] = useState(resumeRemote?.name ?? '远程 DSH');
  const [remoteNameEdited, setRemoteNameEdited] = useState(Boolean(resumeRemote));
  const [remoteTeamId, setRemoteTeamId] = useState(resumeRemote?.teamId || defaultTeamId || addToTeam || teams[0]?.id || '');
  const [remoteTarget, setRemoteTarget] = useState<{
    id: string;
    name: string;
    teamId: string;
    platform: RemoteBridgePlatform;
  } | null>(
    resumeRemote
      ? { id: resumeRemote.agentId, name: resumeRemote.name, teamId: resumeRemote.teamId, platform: resumeRemote.platform }
      : null,
  );
  const [remoteCodexHome, setRemoteCodexHome] = useState(resumeRemote?.codexHome ?? '');
  const [remoteEndpoints, setRemoteEndpoints] = useState<{
    publicOrigin: string | null;
    lanOrigins: string[];
    publicIpOrigin: string | null;
    loopbackOrigin: string;
    recommendedOrigin: string;
  } | null>(null);
  const [loadingRemoteEndpoints, setLoadingRemoteEndpoints] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [remoteCopied, setRemoteCopied] = useState('');
  const [remoteConnState, setRemoteConnState] = useState<'idle' | 'checking' | 'connected' | 'failed'>(
    resumeRemote?.connState ?? 'idle',
  );
  const [remoteConnAttempts, setRemoteConnAttempts] = useState(0);
  const [remoteConnDetail, setRemoteConnDetail] = useState('');
  const remoteBottomRef = useRef<HTMLDivElement | null>(null);
  const editorBodyRef = useRef<HTMLDivElement | null>(null);
  const [remoteResult, setRemoteResult] = useState<{
    agentId: string;
    name: string;
    cloud: string | null;
    platform: RemoteBridgePlatform;
    teamId: string;
    promptText: string;
    commands: RemoteWorkBuddyCommands | null;
    codexHome?: string;
  } | null>(
    resumeRemote
      ? {
          agentId: resumeRemote.agentId,
          name: resumeRemote.name,
          cloud: resumeRemote.cloud,
          platform: resumeRemote.platform,
          teamId: resumeRemote.teamId,
          promptText: resumeRemote.promptText,
          commands: resumeRemote.commands,
          ...(resumeRemote.codexHome ? { codexHome: resumeRemote.codexHome } : {}),
        }
      : null,
  );
  const remoteShell: 'powershell' | 'bash' = 'powershell';
  const remoteLoginActive = Boolean(remoteResult && isRemoteLoginPlatform(remoteResult.platform));
  const remoteLogin = useRemoteLogin({
    agentId: remoteLoginActive ? remoteResult!.agentId : null,
    teamId: remoteLoginActive ? (remoteResult!.teamId || null) : null,
    platform: remoteLoginActive && isRemoteLoginPlatform(remoteResult!.platform) ? remoteResult!.platform : 'workbuddy',
    enabled: remoteConnState === 'connected' && remoteLoginActive,
    onSignedIn: () => {
      if (remoteResult?.agentId) clearPendingRemoteSetup(remoteResult.agentId);
      void onBatchCreated?.();
    },
  });
  useEffect(() => {
    if (!remoteResult) return;
    if (!isRemoteLoginPlatform(remoteResult.platform) && remoteConnState === 'connected') {
      clearPendingRemoteSetup(remoteResult.agentId);
      return;
    }
    savePendingRemoteSetup({
      ...remoteResult,
      connState: remoteConnState,
      updatedAt: new Date().toISOString(),
    });
  }, [remoteResult, remoteConnState]);
  const [scanError, setScanError] = useState('');
  const [platformChoice, setPlatformChoice] = useState(() =>
    initial?.platformId || (initial?.command || initial?.adapterType === 'external' ? initial.adapterType : ''),
  );
  const [capabilities, setCapabilities] = useState<AgentCapabilitiesResponse | null>(null);
  const [actionResult, setActionResult] = useState('');
  const [cozeProfile, setCozeProfile] = useState<CozeProfileView | null>(null);
  const [cozeEvidence, setCozeEvidence] = useState<string[]>([]);
  const [memory, setMemory] = useState<AgentMemoryConnection | null>(null);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [doubao, setDoubao] = useState<DoubaoProfileResponse | null>(null);

  // TAN-11031：Codex 可选配置。args 是唯一落库字段，这里只管结构化编辑与实际参数预览。
  const initialParsed = parseCodexExecArgs((initial ?? EMPTY_FORM).args.split(/\s+/).filter(Boolean));
  const [codexOptions, setCodexOptions] = useState<{
    sandbox: CodexSandbox;
    approval: CodexApproval;
    outputSchema: string;
  }>({
    sandbox: initialParsed.options.sandbox ?? 'read-only',
    approval: initialParsed.options.approval ?? 'never',
    outputSchema: initialParsed.options.outputSchema ?? '',
  });
  const [codexProfile, setCodexProfile] = useState<CodexProfileResponse | null>(null);

  // TAN-11038：SuperAgent 可选配置（baseUrl / chatId / actorId / profile 存进 args）。
  const initialSuperAgent = parseSuperAgentArgs(
    (initial ?? EMPTY_FORM).args.split(/\s+/).filter(Boolean),
  ).options;
  const [superAgentOptions, setSuperAgentOptions] = useState(initialSuperAgent);
  const [superAgentProfile, setSuperAgentProfile] = useState<SuperAgentProfileResponse | null>(
    null,
  );

  const applySuperAgentOptions = (patch: Partial<typeof initialSuperAgent>): void => {
    const next = { ...superAgentOptions, ...patch };
    setSuperAgentOptions(next);
    setValues((previous) => ({ ...previous, args: buildSuperAgentArgs(next).join(' ') }));
  };

  const applyCodexOptions = (patch: Partial<{ sandbox: CodexSandbox; approval: CodexApproval; outputSchema: string }>): void => {
    const next = { ...codexOptions, ...patch };
    setCodexOptions(next);
    const args = buildCodexExecArgs({
      sandbox: next.sandbox,
      approval: next.approval,
      ...(next.outputSchema.trim() ? { outputSchema: next.outputSchema.trim() } : {}),
    });
    setValues((previous) => ({ ...previous, args: args.join(' ') }));
  };

  useEffect(() => {
    if (mode !== 'edit' || !agentId) return;
    if ((initial ?? EMPTY_FORM).platformId !== 'codex') return;
    void createApiClient()
      .get<CodexProfileResponse>(`/api/agents/${encodeURIComponent(agentId)}/codex-profile`)
      .then(setCodexProfile)
      .catch(() => setCodexProfile(null));
  }, [mode, agentId]);

  useEffect(() => {
    if (mode !== 'edit' || !agentId) return;
    if ((initial ?? EMPTY_FORM).platformId !== 'deepseek-superagent') return;
    void createApiClient()
      .get<SuperAgentProfileResponse>(
        `/api/agents/${encodeURIComponent(agentId)}/superagent-profile`,
      )
      .then(setSuperAgentProfile)
      .catch(() => setSuperAgentProfile(null));
  }, [mode, agentId]);

  /** TAN-11036：DSH 平台档案只读自服务端真实配置。 */
  const [dshProfile, setDshProfile] = useState<DshProfileResponse | null>(null);

  // TAN-11034：编辑态读取豆包真实档案（入口/凭据/阻塞都来自服务端，不在前端猜）。
  useEffect(() => {
    if (mode !== 'edit' || !agentId || values.platformId !== 'doubao') return;
    let cancelled = false;
    createApiClient()
      .get<DoubaoProfileResponse>(`/api/agents/${encodeURIComponent(agentId)}/doubao-profile`)
      .then((profile) => {
        if (!cancelled) setDoubao(profile);
      })
      .catch(() => {
        if (!cancelled) setDoubao(null);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, agentId, values.platformId]);

  const [openclawProfile, setOpenclawProfile] = useState<OpenClawProfileResponse | null>(null);
  const [openclawVerify, setOpenclawVerify] = useState<OpenClawVerifyResponse | null>(null);

  const loadOpenClawProfile = async (evidence?: {
    verifiedVersion?: string;
    mcpProbeVerified?: boolean;
  }): Promise<void> => {
    if (!agentId) return;
    try {
      const params = new URLSearchParams();
      if (evidence?.verifiedVersion) params.set('verifiedVersion', evidence.verifiedVersion);
      if (evidence?.mcpProbeVerified) params.set('mcpProbeVerified', '1');
      const suffix = params.size ? `?${params.toString()}` : '';
      setOpenclawProfile(await createApiClient().get<OpenClawProfileResponse>(
        `/api/agents/${encodeURIComponent(agentId)}/openclaw-profile${suffix}`,
      ));
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '读取 OpenClaw 档案失败');
    }
  };

  const verifyOpenClaw = async (): Promise<void> => {
    if (!agentId) return;
    try {
      const result = await createApiClient().post<OpenClawVerifyResponse>(
        `/api/agents/${encodeURIComponent(agentId)}/openclaw-profile/verify`,
        {},
      );
      setOpenclawVerify(result);
      await loadOpenClawProfile({
        verifiedVersion: result.version.ok ? result.version.output : undefined,
        mcpProbeVerified: result.probe.ok,
      });
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : 'OpenClaw CLI 验证失败');
    }
  };

  const loadCapabilities = async (): Promise<void> => {
    if (!agentId) return;
    try {
      setCapabilities(await createApiClient().get<AgentCapabilitiesResponse>(`/api/agents/${encodeURIComponent(agentId)}/capabilities`));
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '读取能力状态失败');
    }
  };

  const loadCozeProfile = async (): Promise<void> => {
    if (!agentId) return;
    try {
      setCozeProfile(
        await createApiClient().get<CozeProfileView>(
          `/api/agents/${encodeURIComponent(agentId)}/coze-profile`,
        ),
      );
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '读取扣子档案失败');
    }
  };

  const loadMemory = async (): Promise<void> => {
    if (!agentId) return;
    try {
      setMemory(
        await createApiClient().get<AgentMemoryConnection | null>(
          `/api/agents/${encodeURIComponent(agentId)}/memory`,
          { headers: agentTeamHeaders(values.teamId) },
        ),
      );
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '读取团队记忆连接失败');
    }
  };

  const loadDshProfile = async (): Promise<void> => {
    if (!agentId) return;
    try {
      setDshProfile(await createApiClient().get<DshProfileResponse>(`/api/agents/${encodeURIComponent(agentId)}/dsh-profile`));
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '读取 DSH 平台档案失败');
    }
  };

  useEffect(() => {
    if (mode === 'edit' && agentId) {
      void loadCapabilities();
      void loadMemory();
      if (values.adapterType === 'dsh' || values.platformId === 'deepseek-harness') void loadDshProfile();
      if (normalizeOpenClawPlatformId(initial?.platformId)) void loadOpenClawProfile();
    }
  }, [mode, agentId, values.adapterType, values.platformId, initial?.platformId]);

  useEffect(() => {
    if (mode === 'edit' && agentId && values.platformId === 'coze') void loadCozeProfile();
  }, [mode, agentId, values.platformId]);

  useEffect(() => {
    if (mode !== 'edit' || !agentId ||
        (values.platformId !== 'grok' && initial?.platformId !== 'grok')) return;
    let cancelled = false;
    createApiClient({ onError: () => {} })
      .get<{ health?: string; healthDetail?: string | null }>(`/api/agents/${encodeURIComponent(agentId)}`)
      .then((result) => {
        if (cancelled) return;
        setGrokDetected(result.health ?? 'unknown');
        setGrokDetail(result.healthDetail ?? null);
      })
      .catch(() => { if (!cancelled) setGrokDetected('unknown'); });
    return () => { cancelled = true; };
  }, [mode, agentId, values.platformId, initial?.platformId]);

  /** TAN-11026：绑定 / 检测 / 停用 / 重连团队记忆（主密钥不下发到前端）。 */
  const memoryAction = async (kind: 'bind' | 'check' | 'disconnect' | 'reconnect'): Promise<void> => {
    if (!agentId) return;
    setMemoryBusy(true);
    setActionResult('');
    try {
      const result = await createApiClient().post<AgentMemoryConnection>(
        `/api/agents/${encodeURIComponent(agentId)}/memory/${kind}`,
        {},
        { headers: agentTeamHeaders(values.teamId) },
      );
      setMemory(result);
      setActionResult({
        bind: '已绑定团队记忆',
        check: `检测通过 · 工作区 ${result.workspace}`,
        disconnect: '已停用团队记忆连接，该 Agent 无法再读写',
        reconnect: '已重连团队记忆',
      }[kind]);
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '操作失败');
      // 检测失败时后端也记录了结论，刷新以便区分超时与权限问题。
      await loadMemory();
    } finally {
      setMemoryBusy(false);
    }
  };

  const capabilityAction = async (action: 'test' | 'reconnect' | 'disconnect'): Promise<void> => {
    if (!agentId) return;
    const client = createApiClient();
    const base = `/api/agents/${encodeURIComponent(agentId)}`;
    try {
      if (action === 'test') {
        if (values.platformId === 'coze') {
          // TAN-11033：扣子走真实 OpenAPI 校验（不消耗对话额度），把证据原样显示。
          const result = await client.post<{ evidence: string[]; probe: { status: string } }>(
            `${base}/coze-verify`,
            { smoke: false },
          );
          setCozeEvidence(result.evidence ?? []);
          setActionResult(`扣子校验：${result.probe.status}`);
          await loadCozeProfile();
          return;
        }
        if (['bridge', 'worker'].includes(capabilities?.connection ?? '')) {
          await loadCapabilities();
          setActionResult('已刷新：仅 15 分钟内的 Worker 实连心跳会显示「已验证」；请用连接配置入口做工具发现');
        } else {
          const result = await client.post<{ health: string; healthDetail: string | null }>(`${base}/probe`, {});
          setActionResult(`连接测试：${result.health}${result.healthDetail ? ` · ${result.healthDetail}` : ''}`);
        }
      } else if (action === 'reconnect') {
        if (['bridge', 'worker'].includes(capabilities?.connection ?? '')) {
          const result = await client.post<{ mcpPath: string }>(`${base}/worker-key`, {});
          setActionResult(`已重新生成连接密钥：${result.mcpPath}`);
        } else {
          await client.post(`${base}/enabled`, { enabled: true });
          setActionResult('已重新启用本机执行');
        }
      } else {
        if (['bridge', 'worker'].includes(capabilities?.connection ?? '')) {
          await client.delete(`${base}/worker-key`);
          setActionResult('已断开并撤销连接密钥');
        } else {
          await client.post(`${base}/enabled`, { enabled: false });
          setActionResult('已停用本机执行');
        }
      }
      await loadCapabilities();
    } catch (error) {
      setActionResult(error instanceof Error ? error.message : '操作失败');
    }
  };

  const set = (key: keyof AgentFormValues, value: string): void => {
    setValues((previous) => ({ ...previous, [key]: value }));
  };

  const buildFormValuesForChoice = (choice: string, detectedCommand?: string | null): { nextValues: AgentFormValues; recommended: string } => {
    const platform = findAgentPlatform(choice);
    const preset = presets.find((item) => item.key === choice);
    const custom = CUSTOM_PLATFORMS.find((item) => item.id === choice);
    const name = platform?.id === 'deepseek-harness' ? 'DSH' : platform?.label ?? custom?.label ?? preset?.name ?? '';
    const adapterType = platform ? platform.adapterType ?? 'external' : custom?.id ?? preset?.key ?? 'custom';
    const worker = adapterType === 'external';
    const needsTeam = Boolean(platform?.requiresTeam || worker || addToTeam);
    let args = platform?.id === 'codex'
      ? buildCodexExecArgs({ sandbox: 'read-only', approval: 'never' })
      : platform?.args ?? preset?.args ?? [];
    if (platform?.id === 'deepseek-superagent') {
      args = buildSuperAgentArgs(parseSuperAgentArgs([]).options);
    }
    return {
      recommended: name,
      nextValues: {
        ...EMPTY_FORM,
        name,
        platformId: platform?.id ?? '',
        adapterType,
        accessMode: worker ? 'authorized-worker' : adapterType === 'acp' ? 'acp' : 'installed-cli',
        mcpChannel: (['codex', 'dsh', 'antigravity'].includes(adapterType) ||
          platform?.id === 'grok' || platform?.id === 'trae') ? 'native'
          : platform?.connection === 'bridge' || worker ? 'bridge' : 'none',
        command: detectedCommand ?? platform?.command ?? preset?.command ?? '',
        args: args.join(' '),
        models: (platform?.models ?? preset?.models ?? []).join(', '),
        teamId: values.teamId || defaultTeamId || (needsTeam || teams.length === 1 ? teams[0]?.id : undefined),
        autoProcessMode: worker ? 'assigned' : EMPTY_FORM.autoProcessMode,
      },
    };
  };

  const selectPlatform = (choice: string, detectedCommand?: string | null): void => {
    const { nextValues, recommended } = buildFormValuesForChoice(choice, detectedCommand);
    setCodexOptions({ sandbox: 'read-only', approval: 'never', outputSchema: '' });
    setSuperAgentOptions(parseSuperAgentArgs([]).options);
    setValues((previous) => ({
      ...nextValues,
      name: previous.name === recommendedName || !previous.name.trim() ? recommended : previous.name,
    }));
    setRecommendedName(recommended);
    setPlatformChoice(choice);
    setErrors({});
    setSubmitError('');
  };

  const detectInstalled = async (): Promise<void> => {
    if (checkingInstalled) return;
    setCheckingInstalled(true);
    setScanError('');
    setBatchMessage('');
    try {
      const result = await createApiClient({ onError: () => {} })
        .post<{ items: InstalledAgent[] }>('/api/agents/detect-installed', {});
      setInstalledAgents(result.items.filter(({ status }) => status !== 'missing'));
      setSelectedBatchIds([]);
    } catch (error) {
      setInstalledAgents(null);
      setScanError(error instanceof Error ? error.message : '检查失败，请重试');
    } finally {
      setCheckingInstalled(false);
    }
  };

  /** Grok 未登录时只重新跑服务端探测，不自动打开浏览器或伪造登录态。 */
  const redetectGrok = async (): Promise<void> => {
    if (grokChecking) return;
    setGrokChecking(true);
    setScanError('');
    setActionResult('');
    try {
      if (mode === 'edit' && agentId) {
        const result = await createApiClient({ onError: () => {} })
          .post<{ health: string; healthDetail?: string | null }>(
            `/api/agents/${encodeURIComponent(agentId)}/probe`, {},
          );
        setGrokDetected(result.health);
        setGrokDetail(result.healthDetail ?? null);
        setActionResult(result.health === 'connected'
          ? 'Grok 登录检测通过'
          : result.healthDetail || 'Grok 尚未登录，请完成 grok login 后重试');
        return;
      }
      const result = await createApiClient({ onError: () => {} })
        .post<{ items: InstalledAgent[] }>('/api/agents/detect-installed', { presetKey: 'grok' });
      const grok = result.items.find((item) => item.id === 'grok');
      if (!grok) {
        setLocalWizardError('未找到 Grok 检测结果，请确认已安装 grok CLI');
        return;
      }
      setGrokDetected(grok.status);
      setGrokDetail(grok.detail ?? null);
      setInstalledAgents((previous) => previous
        ? previous.map((item) => item.id === 'grok' ? grok : item)
        : previous);
      setLocalWizardQueue((previous) => previous.map((item, index) =>
        index === localWizardIndex && item.agent.id === 'grok'
          ? { ...item, agent: { ...item.agent, ...grok } }
          : item));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Grok 重新检测失败';
      if (mode === 'edit') setActionResult(message);
      else setLocalWizardError(message);
    } finally {
      setGrokChecking(false);
    }
  };

  const startLocalWizard = (): void => {
    if (!installedAgents) return;
    const targets = installedAgents.filter((agent) =>
      selectedBatchIds.includes(agent.id)
      && agent.status !== 'error'
      && (findAgentPlatform(agent.id) || presets.some(({ key }) => key === agent.id)),
    );
    if (!targets.length) {
      setLocalWizardError('请先勾选至少一个本机智能体');
      return;
    }
    const queue = targets.map((agent) => ({
      agent,
      values: buildFormValuesForChoice(agent.id, agent.command).nextValues,
    }));
    setLocalWizardError('');
    setLocalWizardQueue(queue);
    setLocalWizardIndex(0);
  };

  const updateCurrentWizardValues = (patch: Partial<AgentFormValues>): void => {
    setLocalWizardQueue((prev) => prev.map((item, idx) => (
      idx === localWizardIndex ? { ...item, values: { ...item.values, ...patch } } : item
    )));
  };

  const confirmCurrentWizardAgent = async (): Promise<void> => {
    const current = localWizardQueue[localWizardIndex];
    if (!current || busy) return;
    if (!current.values.name.trim()) {
      setLocalWizardError('请填写智能体名称');
      return;
    }
    setBusy(true);
    setLocalWizardError('');
    try {
      const client = createApiClient();
      const payload = toAgentPayload(current.values);
      await client.post('/api/agents', payload, { headers: agentTeamHeaders(current.values.teamId) });
      await onBatchCreated?.();
      if (localWizardIndex + 1 < localWizardQueue.length) {
        setLocalWizardIndex((i) => i + 1);
      } else {
        setLocalWizardQueue([]);
        setSelectedBatchIds([]);
        onCancel();
      }
    } catch (error) {
      setLocalWizardError(error instanceof Error ? error.message : '添加失败，请检查配置后重试');
    } finally {
      setBusy(false);
    }
  };

  const skipCurrentWizardAgent = (): void => {
    setLocalWizardError('');
    if (localWizardIndex + 1 < localWizardQueue.length) {
      setLocalWizardIndex((i) => i + 1);
    } else {
      setLocalWizardQueue([]);
      setSelectedBatchIds([]);
      onCancel();
    }
  };

  const downloadTextFile = (filename: string, content: string): void => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const copyText = async (text: string, label: string): Promise<void> => {
    const copied = await copyToClipboard(text);
    setRemoteCopied(copied ? `已复制${label}` : '剪贴板不可用，请手动全选复制或下载文件');
  };

  const loadRemoteEndpoints = async (): Promise<void> => {
    if (loadingRemoteEndpoints) return;
    setLoadingRemoteEndpoints(true);
    try {
      const data = await createApiClient({ onError: () => {} }).get<{
        publicOrigin: string | null;
        lanOrigins: string[];
        publicIpOrigin: string | null;
        loopbackOrigin: string;
        recommendedOrigin: string;
      }>('/api/agents/remote-endpoints');
      setRemoteEndpoints(data);

    } catch {
      // 可单独使用云端中继
    } finally {
      setLoadingRemoteEndpoints(false);
    }
  };

  useEffect(() => {
    if (mode === 'create' && addMode === 'remote' && !remoteEndpoints && !loadingRemoteEndpoints) {
      void loadRemoteEndpoints();
    }
  }, [mode, addMode]);

  useEffect(() => {
    if (remoteConnState !== 'checking' || !remoteResult?.agentId) return;
    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 12;

    const checkOnce = async (): Promise<boolean> => {
      attempts += 1;
      if (!cancelled) setRemoteConnAttempts(attempts);
      try {
        const res = await createApiClient({ onError: () => {} }).get<{
          items: Array<{
            agentId: string;
            status: string;
            lastHeartbeatAt: string | null;
            chatBridgeReady?: boolean;
            lastError: string | null;
          }>;
        }>('/api/agents/status');
        const found = res.items.find((item) => item.agentId === remoteResult.agentId);
        if (found?.chatBridgeReady && (found.status === 'idle' || found.status === 'working')) {
          if (!cancelled) {
            setRemoteConnState('connected');
            setRemoteConnDetail(found.lastHeartbeatAt ? `最近心跳：${new Date(found.lastHeartbeatAt).toLocaleTimeString()}` : '已在线');
            void onBatchCreated?.();
          }
          return true;
        }
        if (found?.status === 'error' && found.lastError) {
          if (!cancelled) {
            setRemoteConnState('failed');
            setRemoteConnDetail(`连接异常：${found.lastError}`);
          }
          return true;
        }
      } catch {
        // 单次轮询失败忽略，继续重试
      }
      if (attempts >= maxAttempts && !cancelled) {
        setRemoteConnState('failed');
        setRemoteConnDetail('未收到持续轮询。请确认桌面已登录、云端中继已部署、远端已加载新版桥接，并检查两端系统时间。');
        return true;
      }
      return false;
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      const done = await checkOnce();
      if (!done && !cancelled) {
        timer = setTimeout(() => { void loop(); }, 2500);
      }
    };
    void loop();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [remoteConnState, remoteResult?.agentId]);

  const confirmRemotePromptSent = (): void => {
    if (!remoteResult) return;
    setRemoteConnAttempts(0);
    setRemoteConnDetail('');
    setRemoteConnState('checking');
    void onBatchCreated?.();
  };

  const switchRemotePlatform = (next: RemoteBridgePlatform): void => {
    if (next === remotePlatform) return;
    const previousOption = remotePlatformOption(remotePlatform);
    const nextOption = remotePlatformOption(next);
    setRemotePlatform(next);
    setRemoteResult(null);
    setRemoteError('');
    setRemoteCopied('');
    setRemoteConnState('idle');
    setRemoteConnAttempts(0);
    setRemoteConnDetail('');
    if (!remoteNameEdited &&
        (remoteName === '' || remoteName === previousOption?.defaultName || remoteName === nextOption?.defaultName)) {
      if (nextOption?.defaultName) setRemoteName(nextOption.defaultName);
    }
  };

  const scrollEditorToBottom = (): void => {
    requestAnimationFrame(() => {
      const el = editorBodyRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      remoteBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
    setTimeout(() => {
      const el = editorBodyRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }, 120);
  };

  useEffect(() => {
    if (!remoteResult) return;
    scrollEditorToBottom();
  }, [remoteResult, remoteConnState]);

  const generateRemoteBootstrap = async (): Promise<void> => {
    if (remoteBusy) return;
    const editing = mode === 'edit' && agentId && initial?.adapterType === 'external';
    const teamId = editing ? initial.teamId ?? '' : remoteTeamId;
    const cleanName = (editing ? initial.name : remoteName).trim();
    const platform = remotePlatform;
    const platformLabel = remotePlatformOption(platform)?.label ?? '远程 DSH';
    const codexHome = platform === 'codex' ? remoteCodexHome.trim() : '';
    const existing = editing ? { id: agentId!, name: cleanName } :
      remoteTarget?.name === cleanName && remoteTarget.teamId === teamId &&
      remoteTarget.platform === platform ? remoteTarget : null;
    if (existing && !window.confirm('重新生成将立即撤销此智能体旧密钥，需在远端更新配置。继续吗？')) return;
    if (!cleanName) {
      setRemoteError('请填写远程智能体名称');
      return;
    }
    if (teams.length > 0 && !teamId) {
      setRemoteError('请先选择所属团队');
      return;
    }
    setRemoteBusy(true);
    setRemoteError('');
    setRemoteCopied('');
    setRemoteConnState('idle');
    setRemoteConnAttempts(0);
    setRemoteConnDetail('');
    try {
      const client = createApiClient();
      const headers = agentTeamHeaders(teamId || undefined);
      let endpoints = remoteEndpoints;
      if (!endpoints) {
        try {
          endpoints = await createApiClient({ onError: () => {} }).get<{
            publicOrigin: string | null;
            lanOrigins: string[];
            publicIpOrigin: string | null;
            loopbackOrigin: string;
            recommendedOrigin: string;
          }>('/api/agents/remote-endpoints');
          setRemoteEndpoints(endpoints);
        } catch {
          // 探测失败时回退到当前地址
        }
      }
      const created = existing ?? await client.post<{ id: string; name: string }>(
        '/api/agents', {
          name: cleanName,
          description: `${platformLabel} 智能体（局域网直连与云端中继）`,
          adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned', enabled: true,
          ...(teamId ? { teamId } : {}),
        }, { headers },
      );
      setRemoteTarget({ ...created, teamId, platform });
      setRemoteResult(null);
      const issued = await client.post<{ relay: DshRelay; bridgeSha256: string }>(
        `/api/agents/${encodeURIComponent(created.id)}/worker-key`, { relay: true, platform }, { headers },
      );
      if (!issued.relay) throw Error('请更新 Daxe 桌面端以使用云端中继');
      const origins = [...new Set([...(issued.relay.lan ?? []), ...(endpoints?.lanOrigins ?? [])])];
      let promptText: string;
      let commands: RemoteWorkBuddyCommands | null = null;
      if (platform === 'workbuddy') {
        promptText = remoteWorkBuddyPrompt(created, issued.relay, origins, issued.bridgeSha256);
        commands = remoteWorkBuddyCommand(created, issued.relay, origins, issued.bridgeSha256);
      } else if (platform === 'codex') {
        promptText = remoteCodexPrompt(created, issued.relay, origins, issued.bridgeSha256, codexHome || undefined);
        commands = remoteCodexCommand(created, issued.relay, origins, issued.bridgeSha256, codexHome || undefined);
      } else if (platform === 'antigravity') {
        promptText = remoteAntigravityPrompt(created, issued.relay, origins, issued.bridgeSha256);
        commands = remoteAntigravityCommand(created, issued.relay, origins, issued.bridgeSha256);
      } else if (platform === 'trae') {
        promptText = remoteTraePrompt(created, issued.relay, origins, issued.bridgeSha256);
        commands = remoteTraeCommand(created, issued.relay, origins, issued.bridgeSha256);
      } else {
        promptText = remotePrompt(created, issued.relay, origins, issued.bridgeSha256);
      }
      setRemoteResult({
        agentId: created.id, name: cleanName, cloud: issued.relay.cloud,
        platform, teamId, promptText, commands, ...(codexHome ? { codexHome } : {}),
      });
      await onBatchCreated?.();
    } catch (error) {
      setRemoteError(error instanceof Error ? error.message : '生成远程接入配置失败');
    } finally {
      setRemoteBusy(false);
    }
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const nextErrors = mode === 'clone'
      ? (values.name.trim() && values.name.trim().length <= 80 ? {} : { name: '请输入 1–80 字符的名称' })
      : validateAgentForm(values);
    if (mode === 'create' && !platformChoice) {
      setErrors({ platform: '请选择平台' });
      return;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      if (Object.keys(nextErrors).some((key) => !['name', 'teamId', 'cozeBotId', ...(manualCommand ? ['command'] : [])].includes(key))) {
        setAdvancedOpen(true);
      }
      return;
    }
    const imported = mode === 'create' ? memoryImport.validate() : undefined;
    if (imported === false) return;
    setBusy(true);
    setSubmitError('');
    try {
      await onSubmit(mode === 'clone' ? { name: values.name.trim() } : toAgentPayload(values), imported);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const field = (
    label: string,
    key: Exclude<
      keyof AgentFormValues,
      | 'autoProcessMode'
      | 'cozeEnableMcp' | 'cozeEnableMemory' | 'cozeEnableScheduler'
      | 'agySandbox' | 'agySkipPermissions'
    >,

    extra: { placeholder?: string; type?: string; hint?: string } = {},
  ) => (
    <label className="agent-field">
      <span>{label}</span>
      <input
        aria-label={label}
        type={extra.type ?? 'text'}
        value={typeof values[key] === 'boolean' ? '' : (values[key] ?? '')}
        placeholder={extra.placeholder}
        onChange={(event) => set(key, event.target.value)}
      />
      {mode === 'edit' && extra.hint && <small className="muted">{extra.hint}</small>}
      {errors[key] && (
        <small className="field-error" role="alert" data-error-for={key}>
          {errors[key]}
        </small>
      )}
    </label>
  );

  const selectedPlatform = values.platformId ? findAgentPlatform(values.platformId) : undefined;
  const isOpenClaw = Boolean(normalizeOpenClawPlatformId(values.platformId));
  const isDsh = values.adapterType === 'dsh' || values.platformId === 'deepseek-harness';
  const isAntigravity = values.adapterType === 'antigravity' || values.platformId === 'anti-gravity';
  const bridgePlatform = selectedPlatform?.connection === 'bridge' || (!selectedPlatform && values.adapterType === 'external');
  // 留空时本机会话使用 Daxe 管理的官方 CLI。
  const workbuddy = selectedPlatform?.id === 'workbuddy';
  const shellAgent = !bridgePlatform
    ? (selectedPlatform ? selectedPlatform.localCli || !selectedPlatform.command : !['external', 'coze'].includes(values.adapterType))
    : workbuddy;
  const eligibleLabels = labels.filter((label) => !label.teamId || !values.teamId || label.teamId === values.teamId);
  const selectedLabels = values.autoProcessLabels.split(',').filter(Boolean);
  const creating = mode === 'create';
  const platformBrandId = creating ? platformChoice : (values.platformId || values.adapterType);
  const platformBrandName = findAgentPlatform(platformBrandId)?.label ??
    presets.find(({ key }) => key === platformBrandId)?.name ?? platformBrandId;
  const localDetection = typeof window !== 'undefined' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const needsTeam = bridgePlatform || Boolean(selectedPlatform?.requiresTeam || addToTeam);
  const manualCommand = creating && (platformChoice === 'custom' || platformChoice === 'acp');
  const accessLabel = values.accessMode === 'authorized-worker' ? '授权 Worker'
    : values.accessMode === 'acp' ? '标准 ACP'
    : bridgePlatform && !values.command
      ? workbuddy ? 'WorkBuddy 客户端连接' : '平台服务'
      : '已安装 CLI';
  const teamField = (optional: boolean) => (
    <label className="agent-field">
      <span>所属团队{optional ? '（可选）' : ''}</span>
      <select aria-label="所属团队" value={values.teamId ?? ''} onChange={(event) => set('teamId', event.target.value)}>
        <option value="">{optional ? '个人使用' : '选择团队'}</option>
        {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
      </select>
      {errors['teamId'] && <small className="field-error" role="alert">{errors['teamId']}</small>}
    </label>
  );
  const remoteShellLabel = remoteShell === 'powershell' ? 'PowerShell' : 'Bash';
  const remoteConnectionStatus = remoteResult && remoteConnState !== 'idle' && (
    <div
      role="status"
      data-testid="remote-conn-status"
      style={{
        marginTop: '10px',
        padding: '10px 12px',
        borderRadius: '8px',
        border: remoteConnState === 'connected'
          ? '1px solid #16a34a'
          : remoteConnState === 'failed'
            ? '1px solid #d97706'
            : '1px solid var(--border-subtle, #e5e7eb)',
        background: remoteConnState === 'connected'
          ? 'rgba(22, 163, 74, 0.08)'
          : remoteConnState === 'failed'
            ? 'rgba(217, 119, 6, 0.08)'
            : 'rgba(15, 23, 42, 0.03)',
        fontSize: '13px',
        lineHeight: 1.5,
      }}
    >
      {remoteConnState === 'checking' && (
        <span>
          已添加「{remoteResult.name}」到智能体列表，正在等待
          {remoteResult.platform === 'workbuddy' ? '远程 WorkBuddy 桥接插件' : '远程桥接插件'}
          连续轮询…（第 {remoteConnAttempts}/12 次检测）
        </span>
      )}
      {remoteConnState === 'connected' && isRemoteLoginPlatform(remoteResult.platform) && (
        <span style={{ color: '#15803d', fontWeight: 600 }}>
          已连接！远程 {remoteLoginPlatformLabel(remoteResult.platform)}「{remoteResult.name}」已上线
          {remoteConnDetail ? `（${remoteConnDetail}）` : ''}
          ，无需重新配置桥接。
        </span>
      )}
      {remoteConnState === 'connected' && remoteResult.platform === 'dsh' && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ color: '#15803d', fontWeight: 600 }}>
            已连接！远程智能体「{remoteResult.name}」已成功接入 Daxe{remoteConnDetail ? `（${remoteConnDetail}）` : ''}
          </span>
          <button type="button" className="lw-primary" onClick={onCancel}>
            完成
          </button>
        </div>
      )}
      {remoteConnState === 'failed' && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ color: '#b45309' }}>
            暂未连接成功：{remoteConnDetail || '未检测到远程智能体心跳'}（已保留在智能体列表中，可稍后重测）
          </span>
          <button type="button" className="lw-secondary" onClick={onCancel}>
            先关闭
          </button>
        </div>
      )}
    </div>
  );
  let remoteLoginFallback: JSX.Element | undefined;
  if (remoteResult?.platform === 'workbuddy') {
    remoteLoginFallback = (
      <details className="agent-remote-wb-fallback" data-testid="remote-wb-login-fallback">
        <summary>远端终端兜底命令（--login）</summary>
        <p className="muted" style={{ margin: '6px 0' }}>
          若扫码按钮无响应，请在远端主机终端执行（需要已安装 Node.js &gt;= 22）：
        </p>
        <pre className="agent-remote-wb-command" data-testid="remote-wb-login-fallback-bash">
          {remoteWorkBuddyLoginCommand('bash')}
        </pre>
        <pre className="agent-remote-wb-command" data-testid="remote-wb-login-fallback-powershell">
          {remoteWorkBuddyLoginCommand('powershell')}
        </pre>
        <button
          type="button"
          className="lw-secondary"
          onClick={() => void copyText(remoteWorkBuddyLoginCommand(remoteShell), '远端终端兜底命令')}
        >
          复制兜底命令（{remoteShellLabel}）
        </button>
      </details>
    );
  } else if (remoteResult?.platform === 'codex') {
    remoteLoginFallback = (
      <details className="agent-remote-wb-fallback" data-testid="remote-codex-login-fallback">
        <summary>远端 API Key / --login 兜底说明</summary>
        <p className="muted" style={{ margin: '6px 0' }}>
          如果远端 Codex 已经登录（CODEX_HOME 下的 auth.json）或已在远端环境变量配置 OPENAI_API_KEY，
          桥接会直接复用，无需再次登录；请勿把 API Key 发到对话、日志或命令行参数里。
        </p>
        <p className="muted" style={{ margin: '6px 0' }}>
          兜底：在远端主机终端执行以下命令（需要已安装 Node.js &gt;= 22），桥接会以交互方式运行
          codex login --device-auth 并显示验证地址与设备码。当前 CODEX_HOME：
          {remoteResult.codexHome || '沿用远端 CODEX_HOME 或 ~/.codex'}。
        </p>
        <pre className="agent-remote-wb-command" data-testid="remote-codex-login-fallback-bash">
          {remoteCodexLoginCommand('bash')}
        </pre>
        <pre className="agent-remote-wb-command" data-testid="remote-codex-login-fallback-powershell">
          {remoteCodexLoginCommand('powershell')}
        </pre>
        <button
          type="button"
          className="lw-secondary"
          onClick={() => void copyText(remoteCodexLoginCommand(remoteShell), '远端 Codex 兜底命令')}
        >
          复制兜底命令（{remoteShellLabel}）
        </button>
      </details>
    );
  } else if (remoteResult?.platform === 'trae') {
    remoteLoginFallback = (
      <details className="agent-remote-wb-fallback" data-testid="remote-trae-login-fallback">
        <summary>远端终端登录命令（traecli login / --login 兜底）</summary>
        <p className="muted" style={{ margin: '6px 0' }}>
          Trae 登录必须在远端主机终端完成（TRAE IDE 的登录与 traecli 不共享）。
          执行以下命令完成授权后，回到本页点击「重新检测远端 Trae 登录状态」。
        </p>
        <pre className="agent-remote-wb-command" data-testid="remote-trae-login-command">
          traecli login
        </pre>
        <p className="muted" style={{ margin: '6px 0' }}>
          或使用桥接自带兜底命令（需要已安装 Node.js &gt;= 22），以交互方式运行 traecli login 并轮询登录结果：
        </p>
        <pre className="agent-remote-wb-command" data-testid="remote-trae-login-fallback-bash">
          {remoteTraeLoginCommand('bash')}
        </pre>
        <pre className="agent-remote-wb-command" data-testid="remote-trae-login-fallback-powershell">
          {remoteTraeLoginCommand('powershell')}
        </pre>
        <button
          type="button"
          className="lw-secondary"
          onClick={() => void copyText(remoteTraeLoginCommand(remoteShell), '远端 Trae 兜底命令')}
        >
          复制兜底命令（{remoteShellLabel}）
        </button>
      </details>
    );
  }
  const remoteLoginPanel = remoteResult && isRemoteLoginPlatform(remoteResult.platform) &&
    remoteConnState === 'connected' && (
    <RemoteLoginPanel
      platform={remoteResult.platform}
      controller={remoteLogin}
      fallback={remoteLoginFallback}
      chatHref={`#/chat?agent=${encodeURIComponent(remoteResult.agentId)}`}
      onEnterChat={onCancel}
      onBackToList={onCancel}
    />
  );
  const remotePanel = remoteResult && (
    isRemoteLoginPlatform(remoteResult.platform) ? (
      <div className="agent-remote-result" data-testid="remote-bootstrap-result">
        {remoteResult.promptText ? (
          <>
            <p role="status">
              「{remoteResult.name}」的远程 {remoteLoginPlatformLabel(remoteResult.platform)} 接入引导已生成。请仅私下发送给目标主机的 AI，
              勿公开提示词、命令或配置文件（含专属密钥）。
            </p>
            <small className="muted">{remoteResult.cloud
              ? '局域网优先 · 云端备用 ' + remoteResult.cloud + ' · 需保持桌面端登录并在线'
              : '仅局域网可用。请检查桌面端云服务配置。'}</small>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginTop: '8px' }}>
              <button
                type="button"
                className="lw-primary"
                data-testid="remote-copy-prompt"
                onClick={() => void copyText(remoteResult.promptText, 'AI 配置提示词')}
              >
                复制 AI 配置提示词
              </button>
              {remoteCopied && <span className="muted" role="status">{remoteCopied}</span>}
            </div>
            <details>
              <summary>查看 AI 配置提示词（含密钥）</summary>
              <textarea
                readOnly
                rows={10}
                translate="no"
                className="agent-remote-prompt"
                data-testid={`remote-${remoteResult.platform}-prompt`}
                value={remoteResult.promptText}
              />
            </details>
          </>
        ) : (
          <p role="status">
            已恢复「{remoteResult.name}」的远程 {remoteLoginPlatformLabel(remoteResult.platform)} 接入流程，可直接完成下方登录或重新检测连接。
          </p>
        )}
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="lw-primary"
            data-testid="remote-confirm-sent-btn"
            disabled={remoteConnState === 'checking'}
            onClick={confirmRemotePromptSent}
          >
            {remoteConnState === 'checking'
              ? '正在检测连接…'
              : remoteConnState === 'failed'
                ? '重新检测连接'
                : '我已发送提示词'}
          </button>
        </div>
        {remoteConnectionStatus}
        {remoteLoginPanel}
        <div ref={remoteBottomRef} />
      </div>
    ) : (
      <div className="agent-remote-result" data-testid="remote-bootstrap-result">
        <p role="status">「{remoteResult.name}」接入配置已生成。请仅私下发送给目标 DSH，勿公开提示词或文件。</p>
        <small className="muted">{remoteResult.cloud
          ? '局域网优先 · 云端备用 ' + remoteResult.cloud + ' · 需保持桌面端登录并在线'
          : '仅局域网可用。请检查桌面端云服务配置。'}</small>
        <details>
          <summary>查看接入提示词（含密钥）</summary>
          <textarea readOnly rows={10} translate="no" className="agent-remote-prompt" value={remoteResult.promptText} />
        </details>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="lw-secondary"
            onClick={() => void copyText(remoteResult.promptText, '接入提示词')}
          >
            复制提示词
          </button>
          <button
            type="button"
            className="lw-secondary"
            onClick={() => downloadTextFile(`daxe-remote-dsh-${remoteResult.name}.md`, remoteResult.promptText)}
          >
            下载提示词文件 (.md)
          </button>
          <button
            type="button"
            className="lw-primary"
            data-testid="remote-confirm-sent-btn"
            disabled={remoteConnState === 'checking'}
            onClick={confirmRemotePromptSent}
          >
            {remoteConnState === 'checking'
              ? '正在检测连接…'
              : remoteConnState === 'failed'
                ? '重新检测连接'
                : '我已发送提示词'}
          </button>
          {remoteCopied && <span className="muted" role="status">{remoteCopied}</span>}
        </div>
        {remoteConnectionStatus}
        <div ref={remoteBottomRef} />
      </div>
    )
  );
  return (
    <form className="agent-form agent-editor" data-testid="agent-form" aria-labelledby="agent-form-title" onSubmit={(event) => void submit(event)}>
      <header className="agent-editor__header">
        <h2 id="agent-form-title">{mode === 'edit' ? '编辑智能体' : mode === 'clone' ? '克隆智能体' : '添加智能体'}</h2>
        <button type="button" onClick={onCancel} aria-label="关闭表单">
          ×
        </button>
      </header>

      <div className="agent-editor__body" ref={editorBodyRef}>
      {creating && (
        <div className="agent-editor__platform">
          <div className="agent-add-modes" role="tablist" aria-label="添加智能体方式">
            <button
              type="button"
              role="tab"
              aria-selected={addMode === 'local'}
              className={`agent-add-mode-btn${addMode === 'local' ? ' is-active' : ''}`}
              data-testid="agent-mode-local"
              onClick={() => {
                setAddMode('local');
                if (localDetection && !installedAgents && !checkingInstalled) {
                  void detectInstalled();
                }
              }}
            >
              添加本机智能体
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={addMode === 'remote'}
              className={`agent-add-mode-btn${addMode === 'remote' ? ' is-active' : ''}`}
              data-testid="agent-mode-remote"
              onClick={() => setAddMode('remote')}
            >
              添加远程智能体
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={addMode === 'other'}
              className={`agent-add-mode-btn${addMode === 'other' ? ' is-active' : ''}`}
              data-testid="agent-mode-other"
              onClick={() => setAddMode('other')}
            >
              其他添加方式
            </button>
          </div>

          {addMode === 'local' && (
            <div className="agent-local-scan" aria-busy={checkingInstalled}>
              {localWizardQueue.length > 0 ? (() => {
                const current = localWizardQueue[localWizardIndex]!;
                const isWb = current.values.platformId === 'workbuddy' || current.values.adapterType === 'workbuddy';
                return (
                  <div className="agent-local-wizard" data-testid="agent-local-wizard">
                    <p style={{ margin: '0 0 10px', fontWeight: 600 }}>
                      第 {localWizardIndex + 1} / {localWizardQueue.length} 步：配置「{current.agent.name}」
                    </p>
                    <p className="muted" style={{ margin: '0 0 12px' }}>
                      已为你填好默认配置，核对必要项后点击确认即可添加。
                    </p>
                    {isWb && <WorkBuddyCliLogin />}
                    <label className="agent-field">
                      <span>名称</span>
                      <input
                        type="text"
                        value={current.values.name}
                        onChange={(event) => updateCurrentWizardValues({ name: event.target.value })}
                        placeholder="智能体名称"
                      />
                    </label>
                    {teams.length > 0 && (
                      <label className="agent-field">
                        <span>所属团队</span>
                        <select
                          value={current.values.teamId}
                          onChange={(event) => updateCurrentWizardValues({ teamId: event.target.value })}
                        >
                          <option value="">不绑定团队（仅个人）</option>
                          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                        </select>
                      </label>
                    )}
                    {current.agent.id === 'grok' && current.agent.status === 'unauthenticated' ? (
                      <GrokLoginGuide busy={grokChecking} detail={current.agent.detail} onRedetect={redetectGrok} />
                    ) : current.agent.id === 'grok' && current.agent.status === 'connected' ? (
                      <p className="muted" role="status" data-testid="grok-detect-result">
                        {current.agent.detail || 'Grok Build 已授权，可以添加'}
                      </p>
                    ) : current.agent.status === 'unauthenticated' && !isWb && (
                      <p className="muted" style={{ marginTop: '6px' }}>
                        提示：{current.agent.detail || '该智能体尚未完成登录授权，添加后可在智能体列表随时完成登录。'}
                      </p>
                    )}
                    {localWizardError && <p className="field-error" role="alert">{localWizardError}</p>}
                  </div>
                );
              })() : localDetection ? (
                <>
                  <button type="button" className="agent-local-scan__check" onClick={() => void detectInstalled()} disabled={checkingInstalled}>
                    {checkingInstalled ? '正在检查本机…' : '检查本机拥有的智能体'}
                  </button>
                  {scanError && <p className="field-error" role="alert">{scanError}</p>}
                  {localWizardError && <p className="field-error" role="alert">{localWizardError}</p>}
                  {installedAgents && (installedAgents.length ? (
                    <ul aria-label="本机检测结果">
                      {installedAgents.map((agent) => {
                        const selectable = agent.status !== 'error' && Boolean(findAgentPlatform(agent.id) || presets.some(({ key }) => key === agent.id));
                        const checked = selectedBatchIds.includes(agent.id);
                        return (
                          <li
                            key={agent.id}
                            style={{ cursor: selectable ? 'pointer' : 'default' }}
                            onClick={() => {
                              if (!selectable || busy) return;
                              setLocalWizardError('');
                              setSelectedBatchIds((prev) =>
                                checked ? prev.filter((id) => id !== agent.id) : [...new Set([...prev, agent.id])],
                              );
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              {selectable && (
                                <input
                                  type="checkbox"
                                  className="agent-batch-checkbox"
                                  aria-label={`选择 ${agent.name}`}
                                  checked={checked}
                                  disabled={busy}
                                  onClick={(event) => event.stopPropagation()}
                                  onChange={(event) => {
                                    const nextChecked = event.target.checked;
                                    setLocalWizardError('');
                                    setSelectedBatchIds((prev) =>
                                      nextChecked ? [...new Set([...prev, agent.id])] : prev.filter((id) => id !== agent.id),
                                    );
                                  }}
                                />
                              )}
                              <div>
                                <strong>{agent.name}</strong>
                                <small>{agent.detail ?? agent.version ?? (agent.status === 'unauthenticated' ? '已安装，待登录'
                                  : agent.status === 'error' ? '找到程序，版本读取失败' : '已检测到')}</small>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : <p role="status">未检测到支持的本机智能体。</p>)}
                  {batchMessage && <p role="status">{batchMessage}</p>}
                </>
              ) : (
                <p className="muted">当前为远程浏览器访问，本机自动扫描仅在桌面端 / 本机可用，请切换「添加远程智能体」或「其他添加方式」。</p>
              )}
            </div>
          )}

          {addMode === 'remote' && (
            <div className="agent-remote-panel" data-testid="agent-remote-panel">
              <p className="muted" style={{ margin: '0 0 10px' }}>
                {remotePlatform === 'dsh'
                  ? '生成包含 MCP 配置与专属密钥的接入提示词（或配置文件），发送给远程智能体后即可主动连回 Daxe 并测试连通性。'
                  : remotePlatform === 'workbuddy'
                    ? '生成远程 WorkBuddy 接入引导：一键复制 AI 提示词或终端命令，远端上线后可直接在本机浏览器扫码完成远端 CLI 登录。'
                    : remotePlatform === 'codex'
                      ? '生成远程 Codex 接入引导：一键复制 AI 提示词或终端命令，远端上线后可在本机浏览器输入设备码完成远端 Codex 登录（无需远程桌面）。'
                      : remotePlatform === 'antigravity'
                        ? '生成远程 Antigravity 接入引导：一键复制 AI 提示词或终端命令，远端上线后自动复用 Antigravity 登录态并同步模型；未登录时按 agy login 引导完成授权。'
                        : '生成远程 Trae 接入引导：一键复制 AI 提示词或终端命令，远端上线后同步 TRAE CLI 登录态与模型；未登录时按 traecli login 引导完成授权并重新检测。'}
              </p>
              <div className="agent-field" style={{ gap: '6px' }}>
                <span>远程智能体平台</span>
                <div
                  className="agent-remote-platforms"
                  role="radiogroup"
                  aria-label="远程智能体平台"
                  data-testid="remote-platform-select"
                >
                  {REMOTE_PLATFORM_OPTIONS.map((option) => (
                    <div
                      key={option.id}
                      className={`agent-remote-platform-card${remotePlatform === option.id ? ' is-active' : ''}`}
                      onClick={() => switchRemotePlatform(option.id)}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={remotePlatform === option.id}
                        className="agent-remote-platform-card__button"
                        data-testid={`remote-platform-${option.id}`}
                      >
                        <ChatAgentIcon
                          agent={{
                            platformId: option.icon === 'dsh' ? 'deepseek-harness' : option.icon,
                            adapterType: option.icon === 'dsh' ? 'dsh' : 'external',
                          }}
                          size={20}
                        />
                        <strong>{option.label}</strong>
                      </button>
                      <small className="agent-remote-platform-card__tagline">{option.tagline}</small>
                    </div>
                  ))}
                </div>
                <small className="muted">
                  {remotePlatformOption(remotePlatform)?.description ?? ''}
                </small>
              </div>
              <label className="agent-field">
                <span>远程智能体名称</span>
                <input
                  type="text"
                  aria-label="远程智能体名称"
                  value={remoteName}
                  onChange={(event) => {
                    setRemoteName(event.target.value);
                    setRemoteNameEdited(true);
                    setRemoteResult(null);
                  }}
                  placeholder={`例如：${remotePlatformOption(remotePlatform)?.label ?? '远程 DSH'} · 实验室主机`}
                />
              </label>
              {remotePlatform === 'codex' && (
                <label className="agent-field">
                  <span>远端 CODEX_HOME（可选）</span>
                  <input
                    type="text"
                    aria-label="远端 CODEX_HOME（可选）"
                    value={remoteCodexHome}
                    placeholder="留空沿用远端默认 ~/.codex"
                    onChange={(event) => {
                      setRemoteCodexHome(event.target.value);
                      setRemoteResult(null);
                    }}
                  />
                  <small className="muted">
                    指定远端 Codex 的 CODEX_HOME 目录，桥接会复用该目录已有的登录（auth.json）与配置。
                  </small>
                </label>
              )}
              {teams.length > 0 && (
                <label className="agent-field">
                  <span>所属团队</span>
                  <select value={remoteTeamId} onChange={(event) => { setRemoteTeamId(event.target.value); setRemoteResult(null); }}>
                    <option value="">选择团队</option>
                    {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                  </select>
                </label>
              )}
              <div className="agent-field" style={{ gap: '4px' }}>
                <small className="muted">
                  {loadingRemoteEndpoints
                    ? '正在检测局域网地址…'
                    : '优先局域网直连，失败后自动切换到 HTTPS 云端中继。请保持 Daxe 桌面端登录并在线，无需开放公网端口。'}
                </small>
                {remoteEndpoints && (
                  <small className="muted">
                    {remoteEndpoints.lanOrigins.length ? '局域网：' + remoteEndpoints.lanOrigins.join(' · ') : '未发现局域网地址，将使用云端中继'}
                  </small>
                )}
              </div>
              {remoteError && <p className="field-error" role="alert">{remoteError}</p>}
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
                <button
                  type="button"
                  className="lw-primary"
                  data-testid="remote-generate-btn"
                  disabled={remoteBusy}
                  onClick={() => void generateRemoteBootstrap()}
                >
                  {remoteBusy
                    ? '正在生成…'
                    : remotePlatform === 'dsh'
                      ? (remoteResult ? '重新生成接入提示词' : '创建并生成接入提示词')
                      : `${remoteResult ? '重新生成' : '创建并生成'} ${(remotePlatformOption(remotePlatform)?.label ?? '远程').replace(/^远程\s*/, '')} 接入引导`}
                </button>
              </div>
              {remotePanel}
            </div>
          )}

          <div className="agent-other-mode" hidden={addMode !== 'other'}>
            <label className="agent-field">
              <span>其他添加方式（手动选择平台）</span>
              <select
                aria-label="平台"
                data-testid="agent-platform-select"
                value={platformChoice}
                onChange={(event) => {
                  selectPlatform(event.target.value);
                  setAddMode('other');
                }}
              >
                <option value="" disabled>选择平台</option>
                {agentPlatformOptions().map(({ id, label }) => (
                  <option key={id} value={id}>
                    {id === 'deepseek-harness' ? 'DeepSeek Harness（DSH）' : label}
                  </option>
                ))}
                {presets.filter(({ key }) => key === 'claude' || key === 'gemini').map(({ key, name }) => (
                  <option key={key} value={key}>{name}</option>
                ))}
                <optgroup label="其他接入">
                  {CUSTOM_PLATFORMS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </optgroup>
              </select>
              {errors['platform'] && <small className="field-error" role="alert">{errors['platform']}</small>}
            </label>
            {platformChoice && (
              <p className="agent-platform-brand" data-testid="agent-platform-brand">
                <ChatAgentIcon
                  agent={{ name: platformBrandName, platformId: platformChoice, adapterType: values.adapterType }}
                  size={16}
                />
                <span>{platformBrandName}</span>
              </p>
            )}
          </div>
        </div>
      )}

      {creating && workbuddy && values.workBuddyScope !== 'remote' && <WorkBuddyCliLogin />}
      {(!creating || platformChoice) && field('名称', 'name', { placeholder: '例如：Codex · 主力' })}
      {creating && platformChoice && needsTeam && (teams.length > 0 ? teamField(false) : (
        <div className="agent-editor__requirement">
          <p>这个平台需要先绑定团队。</p>
          {onCreateTeam && <button type="button" onClick={onCreateTeam}>新建团队</button>}
          {errors['teamId'] && <small className="field-error" role="alert">{errors['teamId']}</small>}
        </div>
      ))}
      {creating && selectedPlatform?.id === 'coze' && field('扣子 Bot ID', 'cozeBotId', {
        placeholder: '智能体开发页 URL 里 bot 后面的数字',
      })}
      {creating && platformChoice && !needsTeam && teams.length > 0 && teamField(true)}
      {creating && platformChoice && <small className="muted">
        接入后自动绑定 Daxe Memory 并允许写入，可在智能体设置中停用。
        {(isDsh || isAntigravity || ['codex', 'claude', 'gemini'].includes(values.adapterType) ||
          (workbuddy && values.workBuddyScope !== 'remote')) && <>
          {' '}Daxe 运行时，本机客户端自动读取匹配的项目记忆。会话存入个人记忆，项目摘要归入「我的项目记录」。
          {isDsh && '已打开的 DSH 首次配置后需重启一次。'}
          {values.adapterType === 'codex' && '首次添加后，在此核对并信任本机 Codex 记忆钩子即可。'}
          {isAntigravity && '接入后自动配置本机 Antigravity 记忆钩子，已打开的客户端新建会话即可生效。'}
          {['claude', 'gemini'].includes(values.adapterType) && '已打开的客户端请重新开启会话，按客户端提示确认钩子。'}
        </>}
        {values.platformId === 'grok' && ' Grok 在首次调用工具时读取项目记忆，纯对话仅回写。'}
      </small>}
      {creating && platformChoice && <AgentMemoryImportFields editor={memoryImport} teams={teams} disabled={busy} />}
      {manualCommand && field('命令', 'command', { placeholder: '可执行程序的名称或完整路径' })}

      {mode === 'clone' ? <p className="muted">复制执行配置。复制后可在编辑中启用派单。</p> : (!creating || platformChoice) && (
      <details className="agent-editor__advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
        <summary>高级设置</summary>
        <div className="agent-editor__advanced-fields">
      <div className="agent-editor__runtime" data-testid="runtime-access-entry">
        <label className="agent-field">
          <span>接入模式</span>
          <input aria-label="接入模式" value={accessLabel} readOnly />
        </label>
        {!isOpenClaw && <label className="agent-field">
          <span>MCP 工具通道</span>
          <select
            aria-label="MCP 工具通道"
            value={values.mcpChannel ?? 'none'}
            disabled={mode !== 'create'}
            onChange={(event) => set('mcpChannel', event.target.value as AgentMcpChannel)}
          >
            <option value="none">不使用（none）</option>
            <option value="bridge">Worker 桥（bridge）</option>
            <option value="native">原生 MCP（native）</option>
          </select>
          {mode === 'edit' && <small className="muted">只决定 Agent 调用 Daxe 工具时用哪条凭据通道，不决定运行接入方式。</small>}
          {errors['mcpChannel'] && <small role="alert">{errors['mcpChannel']}</small>}
        </label>}
        <label className="agent-field">
          <span>授权目录（可选，逗号分隔绝对路径）</span>
          <input
            aria-label="授权目录"
            value={values.allowedDirs ?? ''}
            disabled={mode !== 'create'}
            onChange={(event) => set('allowedDirs', event.target.value)}
            placeholder="C:/work/agent-a, C:/work/shared"
          />
          {mode === 'edit' && <small className="muted">留空不额外限定；填写后仅允许这些目录及其子目录作为运行 cwd。</small>}
          {errors['allowedDirs'] && <small role="alert">{errors['allowedDirs']}</small>}
        </label>
        {errors['accessMode'] && <small role="alert">{errors['accessMode']}</small>}
      </div>

      {!creating && <label className="agent-field">
        <span>平台</span>
        <select
          aria-label="平台"
          data-testid="agent-platform-select"
          value={values.platformId}
          disabled
        >
          {values.platformId === '' && <option value="">旧类型（{values.adapterType}）</option>}
          {agentPlatformOptions(mode === 'edit' ? initial?.platformId : undefined).map((platform) => (
            <option key={platform.id} value={platform.id}>{platform.label}</option>
          ))}
        </select>
      </label>}
      {!creating && (
        <span className="agent-platform-brand" data-testid="agent-platform-brand">
          <ChatAgentIcon
            agent={{ name: platformBrandName, platformId: platformBrandId, adapterType: values.adapterType }}
            size={16}
          />
          <span>{platformBrandName}</span>
        </span>
      )}

      {selectedPlatform?.reason && (
        <p className="muted" data-testid="agent-platform-restriction">{selectedPlatform.reason}</p>
      )}
      {!creating && (bridgePlatform || isDsh || isAntigravity) && (
        <label className="agent-field">
          <span>所属团队{isDsh ? '（可选）' : ''}</span>
          <select aria-label={values.platformId === 'deepseek-superagent' ? 'SuperAgent 所属团队' : '所属团队'} value={values.teamId ?? ''} disabled>
            <option value="">选择团队</option>
            {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </select>
          {errors['teamId'] && <small role="alert">{errors['teamId']}</small>}
          {mode === 'edit' && <small className="muted">{isDsh
            ? '调度与同一团队 共享记忆按团队授权；绑定团队后才可配置为调度 Agent。'
            : isAntigravity
              ? '反重力本机执行也按团队授权：绑定团队后可用 Worker MCP、同团队 共享记忆与调度派单；能力状态以服务端实测为准。'
              : '保存到团队后可用 Worker MCP / HTTP 桥接；能力状态以服务端实测为准。'}</small>}
          {mode === 'edit' && !isDsh && <small className="muted">保存时自动绑定该团队的统一 共享记忆；主密钥由 Daxe 服务端持有，不下发到平台。</small>}
        </label>
      )}
      {values.platformId === 'doubao' && (
        <fieldset className="agent-field" data-testid="doubao-config">
          <legend>豆包可选配置</legend>
          <p className="muted">
            豆包分消费端与可编程端：消费端只有桌面「自定义连接器」（仅本机生效），可编程端走火山方舟 Ark（要求公网 HTTPS）。
            豆包没有本机 CLI，Daxe 不代跑，也不会主动唤醒它。
          </p>
          {field('方舟模型 ID', 'modelRef', {
            placeholder: DOUBAO_DOC_MODEL_IDS[0],
            hint: `仅可编程端使用；文档示例：${DOUBAO_DOC_MODEL_IDS.join('、')}`,
          })}
          {mode === 'edit' ? (
            doubao ? (
              <>
                <p className="muted">
                  接入方式（推荐 {doubao.access.recommended ? DOUBAO_ACCESS_MODE_LABEL[doubao.access.recommended] : '待定'}）：
                </p>
                <ul>
                  {doubao.access.options.map((option) => (
                    <li key={option.id} data-testid={`doubao-option-${option.id}`} data-state={option.available ? 'available' : 'blocked'}>
                      {option.label} · {option.available ? '可配置（未实测）' : '不可用'}
                      {option.reason ? ` · ${option.reason}` : ''}
                    </li>
                  ))}
                </ul>
                {doubao.access.options
                  .filter((option) => option.connector)
                  .map((option) => (
                    <div key={`${option.id}-fields`} className="muted">
                      <p>连接器逐字段填法（{option.connector!.localOnly ? '仅本机' : '本机'}）：</p>
                      <ul>
                        {option.connector!.fields.map((item) => (
                          <li key={item.label}>{item.label}：{item.value}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                {doubao.access.options
                  .filter((option) => option.arkAgentBody || option.arkResponsesRequest)
                  .map((option) => (
                    <details key={`${option.id}-body`}>
                      <summary>{option.label} · 请求体</summary>
                      <pre>{JSON.stringify(option.arkAgentBody ?? option.arkResponsesRequest, null, 2)}</pre>
                    </details>
                  ))}
                <p className="muted">能力状态：</p>
                <ul>
                  {doubao.capabilities.map((item) => (
                    <li key={item.key} data-testid={`doubao-capability-${item.key}`} data-state={item.status}>
                      {item.label} · {DOUBAO_STATUS_LABEL[item.status] ?? item.status} · {item.detail}
                    </li>
                  ))}
                </ul>
                <p className="muted">阻塞项：</p>
                <ul>
                  {doubao.evidence.blockers.map((item) => (
                    <li key={item} data-testid="doubao-blocker">{item}</li>
                  ))}
                </ul>
                <p className="muted">暂不支持：{doubao.unsupported.join('；')}</p>
                <p className="muted">调度：{doubao.team.dispatcherReason}。{doubao.scheduling.detail}</p>
              </>
            ) : (
              <p className="muted">正在读取豆包接入档案…</p>
            )
          ) : (
            <p className="muted">保存后可读取真实入口、凭据与阻塞项；当前不会声称已连接。</p>
          )}
        </fieldset>
      )}

      {selectedPlatform?.id === 'coze' && (
        <fieldset className="agent-field" data-testid="coze-config">
          <legend>扣子可选配置</legend>
          {!creating && field('扣子 Bot ID', 'cozeBotId', {
            placeholder: '智能体开发页 URL 里 bot 后面的数字',
          })}
          {field('API 地址', 'cozeApiBase', {
            placeholder: 'https://api.coze.cn（留空用默认）',
          })}
          <label className="agent-field">
            <span>执行方式</span>
            <select
              aria-label="扣子执行方式"
              value={values.cozeMode}
              onChange={(event) => set('cozeMode', event.target.value as AgentFormValues['cozeMode'])}
            >
              <option value="async">非流式 + 轮询（长任务更稳）</option>
              <option value="stream">流式 SSE（边生成边看）</option>
            </select>
          </label>
          {field('轮询间隔（毫秒）', 'cozePollIntervalMs', {
            type: 'number',
            hint: '500–5000，官方建议 ≥1000',
          })}
          <span>可选能力（需要团队；实际状态以服务端档案为准）</span>
          <label>
            <input
              type="checkbox"
              checked={values.cozeEnableMcp}
              onChange={(event) => setValues((previous) => ({ ...previous, cozeEnableMcp: event.target.checked }))}
            />
            Daxe MCP 工具调用（Worker 密钥 + 扣子控制台导入 MCP 插件）
          </label>
          <label>
            <input
              type="checkbox"
              checked={values.cozeEnableMemory}
              onChange={(event) => setValues((previous) => ({ ...previous, cozeEnableMemory: event.target.checked }))}
            />
            通过 MCP 读写团队共享记忆
          </label>
          <label>
            <input
              type="checkbox"
              checked={values.cozeEnableScheduler}
              onChange={(event) => setValues((previous) => ({ ...previous, cozeEnableScheduler: event.target.checked }))}
            />
            作为调度 Agent（周期同步 / 派单 / 结果回写）
          </label>
          {mode === 'edit' && <small className="muted">
            访问令牌请存到「密钥」里的 provider=coze（label 建议 default 或 agent:&lt;id&gt;）；保存后可在编辑页「测试连接」读取真实 Bot 配置。
          </small>}
        </fieldset>
      )}

      {workbuddy && (
        <label className="agent-field" data-testid="workbuddy-config">
          <span>会话和轮巡连接</span>
          <select value={values.workBuddyScope ?? 'local'} onChange={event => set('workBuddyScope', event.target.value === 'remote' ? 'remote' : 'local')}>
            <option value="local">本机 CLI（推荐）</option>
            <option value="remote">远程网关</option>
          </select>
          {values.workBuddyScope === 'remote' && <small className="muted">请在运行 Daxe 的服务端配置 WorkBuddy 网关地址和授权凭据。</small>}
        </label>
      )}

      {isOpenClaw && (
        <fieldset className="agent-field" data-testid="openclaw-config">
          <legend>OpenClaw 可选配置</legend>
          <label className="agent-field">
            <span>OpenClaw MCP 服务器名</span>
            <input
              aria-label="OpenClaw MCP 服务器名"
              value={values.openclawMcpServerName}
              onChange={(event) => set('openclawMcpServerName', event.target.value)}
            />
            {errors['openclawMcpServerName'] && (
              <small role="alert" data-error-for="openclawMcpServerName">{errors['openclawMcpServerName']}</small>
            )}
          </label>
          <label className="agent-field">
            <span>Daxe MCP 通道</span>
            <select
              aria-label="Daxe MCP 通道"
              value={values.openclawMcpMode}
              onChange={(event) => {
                const channel = event.target.value as AgentFormValues['openclawMcpMode'];
                setValues((previous) => ({ ...previous, openclawMcpMode: channel, mcpChannel: channel }));
              }}
            >
              <option value="bridge">Worker 桥（推荐，按团队隔离）</option>
              <option value="native">原生用户作用域（团队隔离较弱）</option>
            </select>
          </label>
          {mode === 'edit' && <small className="muted">
            Bearer 环境变量展开与真实模型轮次未验证，
            不写入明文密钥。此处只生成命令与配置，不自动改动 OpenClaw 网关。
          </small>}
        </fieldset>
      )}

      {values.platformId === 'deepseek-superagent' && (
        <fieldset className="agent-field" data-testid="superagent-config">
          <legend>DeepSeek SuperAgent 可选配置</legend>
          <label className="agent-field">
            <span>管理 API 地址</span>
            <input
              aria-label="SuperAgent 管理 API 地址"
              value={superAgentOptions.baseUrl}
              placeholder="http://127.0.0.1:3082"
              onChange={(event) => applySuperAgentOptions({ baseUrl: event.target.value })}
            />
            {mode === 'edit' && <small className="muted">
              仅支持本机回环地址；管理 API 强制同源头校验，不提供远端 HTTPS。
            </small>}
          </label>
          <label className="agent-field">
            <span>任务 chatId</span>
            <input
              aria-label="SuperAgent chatId"
              value={superAgentOptions.chatId}
              onChange={(event) => applySuperAgentOptions({ chatId: event.target.value })}
            />
          </label>
          <label className="agent-field">
            <span>请求 actorId</span>
            <input
              aria-label="SuperAgent actorId"
              value={superAgentOptions.actorId}
              onChange={(event) => applySuperAgentOptions({ actorId: event.target.value })}
            />
          </label>
          <label className="agent-field">
            <span>DSH profile 名</span>
            <input
              aria-label="SuperAgent profile"
              value={superAgentOptions.profile}
              onChange={(event) => applySuperAgentOptions({ profile: event.target.value })}
            />
            {mode === 'edit' && <small className="muted">用于生成 MCP patch 路径；执行仍走管理 API。</small>}
          </label>
          {superAgentProfile && (
            <div data-testid="superagent-profile">
              <p className="muted">
                管理 API：{superAgentProfile.setup.status} · {superAgentProfile.setup.detail}
              </p>
              <p className="muted">调度前置条件：{superAgentProfile.team.dispatcherReason}</p>
              {superAgentProfile.mcp.options.map((option) => (
                <details key={option.mode}>
                  <summary>
                    {option.label}
                    {option.available ? '（可用）' : `（不可用：${option.reason ?? '未说明'}）`}
                  </summary>
                  <p className="muted">
                    写入 {option.client.configPath}；凭据读 {option.credentialEnv}
                  </p>
                  {option.client.content && <pre>{option.client.content}</pre>}
                </details>
              ))}
            </div>
          )}

          <details>
            <summary>暂不支持 / 未验证（不做假实现）</summary>
            <ul>
              {SUPERAGENT_UNSUPPORTED.map((item) => (
                <li key={item} className="muted">
                  {item}
                </li>
              ))}
            </ul>
          </details>
        </fieldset>
      )}

      {shellAgent && <>
      {!manualCommand && field('命令', 'command', {
        placeholder: isAntigravity ? 'agy 或 agy.exe 绝对路径' : workbuddy ? '留空使用官方 CLI，有自备命令时填路径' : 'codex 或可执行文件路径',
        ...(isDsh ? { hint: 'DSH 0.2.2-rc.5 在 Windows 上是 dsh.cmd（npm 全局安装不提供 dsh.exe）。' } : {}),
        ...(workbuddy ? { hint: '可填写自备命令。会话和轮巡使用上方所选的 WorkBuddy 连接。' } : {}),
        ...(isAntigravity ? { hint: '实测版本 1.5.23；未登录时 headless 会因 Google OAuth 失败。' } : {}),
      })}
      {!isAntigravity && field('参数', 'args', { placeholder: '空格分隔，任务正文通过标准输入传给自定义 CLI' })}

      {isAntigravity && (
        <fieldset className="agent-field" data-testid="antigravity-options">
          <legend>反重力可选配置（真实 agy 参数）</legend>
          <label className="agent-field">
            <span>执行模式（--mode）</span>
            <select aria-label="agy 执行模式" value={values.agyMode} onChange={(event) => set('agyMode', event.target.value)}>
              {Object.entries(AGY_MODE_LABEL).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          <label>
            <input type="checkbox" aria-label="启用终端沙箱" checked={values.agySandbox}
              onChange={(event) => setValues((previous) => ({ ...previous, agySandbox: event.target.checked }))} />
            终端沙箱（--sandbox）
          </label>
          <label>
            <input type="checkbox" aria-label="跳过权限确认" checked={values.agySkipPermissions}
              onChange={(event) => setValues((previous) => ({ ...previous, agySkipPermissions: event.target.checked }))} />
            跳过权限确认（--dangerously-skip-permissions）
          </label>
          {values.agySkipPermissions && values.agyMode !== 'accept-edits' && values.agyMode !== 'auto' && (
            <small className="field-error" role="alert">当前模式的工具调用会被软拒绝；请选择 accept-edits / auto，或确认机器已隔离。</small>
          )}
          {field('单次超时（秒）', 'agyTimeoutSeconds', { type: 'number', placeholder: '留空=不限（--print-timeout）' })}
          {field('附加目录', 'agyAddDirs', { placeholder: '逗号分隔（--add-dir）' })}
          <small className="muted" data-testid="antigravity-args-preview">实际参数：{buildAgyArgsFromForm(values).join(' ')}</small>
          {mode === 'edit' && <small className="muted">任务正文只经 stdin 的 stream-json 消息下发，不会进入命令行。</small>}
        </fieldset>
      )}
      </>}

      <label className="agent-field">
        <span>非敏感环境变量（每行 KEY=VALUE）</span>
        <textarea aria-label="环境变量" rows={3} value={values.env} onChange={(event) => set('env', event.target.value)} />
        {errors['env'] && <small className="field-error">{errors['env']}</small>}
      </label>

      {field('工作目录', 'cwd', { placeholder: 'C:\\work\\repo（可留空）' })}
      {field('默认模型', 'modelRef', { placeholder: '模型 ID，可留空' })}

      {values.platformId === 'codex' && (
        <fieldset className="agent-field" data-testid="codex-config">
          <legend>Codex 可选配置</legend>

          <label className="agent-field">
            <span>沙箱模式</span>
            <select
              aria-label="沙箱模式"
              value={codexOptions.sandbox}
              onChange={(event) => applyCodexOptions({ sandbox: event.target.value as CodexSandbox })}
            >
              {CODEX_SANDBOX_MODES.map((mode) => (
                <option key={mode} value={mode}>{mode}</option>
              ))}
            </select>
          </label>

          <label className="agent-field">
            <span>审批策略</span>
            <select
              aria-label="审批策略"
              value={codexOptions.approval}
              onChange={(event) => applyCodexOptions({ approval: event.target.value as CodexApproval })}
            >
              {CODEX_APPROVAL_POLICIES.map((policy) => (
                <option key={policy} value={policy}>{policy}</option>
              ))}
            </select>
            {mode === 'edit' && <small className="muted">
              codex exec 没有 --ask-for-approval（0.173.0 实测报 unexpected argument），这里写成
              {' '}-c approval_policy=&lt;值&gt;。
            </small>}
          </label>

          <label className="agent-field">
            <span>结构化输出（JSON Schema 文件）</span>
            <input
              aria-label="结构化输出 Schema 文件"
              value={codexOptions.outputSchema}
              placeholder="C:\\work\\schema.json（可留空）"
              onChange={(event) => applyCodexOptions({ outputSchema: event.target.value })}
            />
            {mode === 'edit' && <small className="muted">填写后下发 --output-schema；事件流仍走 --json（JSONL）。</small>}
          </label>

          {!creating && <label className="agent-field">
            <span>所属团队（可选）</span>
            <select
              aria-label="Codex 所属团队"
              value={values.teamId ?? ''}
              onChange={(event) => set('teamId', event.target.value)}
            >
              <option value="">不绑定（仅本机执行）</option>
              {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
            {mode === 'edit' && <small className="muted">
              绑定团队后可用于团队记忆（Daxe Memory）与「切换为调度 Agent」的周期同步；调度要求 Agent 属于该团队。
            </small>}
          </label>}

          <p className="muted" data-testid="codex-args-preview">
            实际启动参数：<code>{values.args}</code>
          </p>

          <details>
            <summary>暂不支持（不做假实现）</summary>
            <ul>
              {CODEX_UNSUPPORTED.map((item) => <li key={item} className="muted">{item}</li>)}
            </ul>
          </details>
        </fieldset>
      )}

      {isDsh && (
        <fieldset className="agent-field" data-testid="agent-dsh-config">
          <legend>DSH 可选配置</legend>
          <label className="agent-field">
            <span>权限模式</span>
            <select
              aria-label="DSH 权限模式"
              value={argOptionValue(values.args, '--permission-mode')}
              onChange={(event) => setValues((previous) => ({ ...previous, args: withArgOption(previous.args, '--permission-mode', event.target.value) }))}
            >
              <option value="">默认（workspace-write）</option>
              <option value="read-only">read-only</option>
              <option value="workspace-write">workspace-write</option>
              <option value="danger-full-access">danger-full-access</option>
            </select>
            {mode === 'edit' && <small className="muted">来自 dsh 权限预设；danger-full-access 会跳过沙箱与审批。</small>}
          </label>
          <label className="agent-field">
            <span>审批策略</span>
            <select
              aria-label="DSH 审批策略"
              value={argOptionValue(values.args, '--approval-policy')}
              onChange={(event) => setValues((previous) => ({ ...previous, args: withArgOption(previous.args, '--approval-policy', event.target.value) }))}
            >
              <option value="">默认（ask）</option>
              <option value="ask">ask</option>
              <option value="never">never</option>
            </select>
          </label>
          <label className="agent-field">
            <span>原生 MCP patch 文件</span>
            <input
              aria-label="DSH MCP patch 文件"
              placeholder="C:\\Users\\me\\.dsh\\profiles\\headless\\cordis.patch.yml"
              value={argOptionValue(values.args, '--patch')}
              onChange={(event) => setValues((previous) => ({ ...previous, args: withArgOption(previous.args, '--patch', event.target.value) }))}
            />
            {mode === 'edit' && <small className="muted">由连接配置生成 dsh-mcp-client patch；文件不存在时 MCP 工具不可用。</small>}
          </label>
          <label className="agent-field">
            <span>额外可写目录（workspace-write）</span>
            <input
              aria-label="DSH 额外可写目录"
              value={argOptionValue(values.args, '--add-dir')}
              onChange={(event) => setValues((previous) => ({ ...previous, args: withArgOption(previous.args, '--add-dir', event.target.value) }))}
            />
          </label>
          <label className="agent-field">
            <span>单轮超时（毫秒，可留空）</span>
            <input
              aria-label="DSH 单轮超时"
              type="number"
              min={1000}
              value={envValue(values.env, 'DAEX_DSH_TIMEOUT_MS')}
              onChange={(event) => setValues((previous) => ({ ...previous, env: withEnvValue(previous.env, 'DAEX_DSH_TIMEOUT_MS', event.target.value) }))}
            />
            {mode === 'edit' && <small className="muted">缺省 10 分钟；MCP 单次工具调用超时在 patch 的 toolCallTimeoutMs 中设置。</small>}
          </label>

          {mode === 'edit' && agentId && (
            <div className="agent-dsh-profile" data-testid="agent-dsh-profile">
              <button type="button" onClick={() => void loadDshProfile()}>刷新 DSH 档案</button>
              {dshProfile ? (
                <>
                  <p className="muted">
                    {dshProfile.installedVersion ? `已探测版本 ${dshProfile.installedVersion}` : '未探测到版本'}
                    {' · '}{dshProfile.supported ? '本机可执行' : `不可执行：${dshProfile.reason ?? '缺少配置'}`}
                  </p>
                  <p className="muted" data-testid="dsh-dispatch-precondition">{dshProfile.team.dispatcherReason}</p>
                  <p className="muted">实际启动参数：{dshProfile.launch.args.join(' ')}（工作目录：{dshProfile.workdir.value ?? '运行时指定'}）</p>
                  {dshProfile.mcp.options.map((option) => (
                    <details key={option.mode}>
                      <summary>{option.label}{option.available ? '' : ` · ${option.reason ?? '不可用'}`}</summary>
                      <pre>{option.patch}</pre>
                    </details>
                  ))}
                  <p className="muted">{dshProfile.mcp.note}</p>
                  <ul data-testid="dsh-unsupported">
                    {dshProfile.unsupported.map((item) => <li key={item}>暂不支持：{item}</li>)}
                  </ul>
                </>
              ) : <p className="muted">尚未读取 DSH 平台档案。</p>}
            </div>
          )}
        </fieldset>
      )}

      <label className="agent-field">
        <span>自动处理模式</span>
        <select
          aria-label="自动处理模式"
          value={values.autoProcessMode}
          onChange={(event) => setValues((previous) => ({ ...previous, autoProcessMode: event.target.value as AgentFormValues['autoProcessMode'] }))}
        >
          <option value="off">关闭（不自动领取）</option>
          <option value="assigned">仅指派给该智能体的任务</option>
          <option value="labeled">按标签领取</option>
          <option value="all">全部可处理任务</option>
        </select>
      </label>
      {values.autoProcessMode === 'labeled' && (
        <fieldset className="agent-field">
          <legend>自动领取标签</legend>
          {eligibleLabels.length === 0 && <small>先在标签设置中创建标签。</small>}
          {eligibleLabels.map((label) => (
            <label key={label.id}>
              <input type="checkbox" checked={selectedLabels.includes(label.id) || selectedLabels.includes(label.name)}
                onChange={(event) => set('autoProcessLabels', (event.target.checked
                  ? [...selectedLabels, label.id]
                  : selectedLabels.filter((value) => value !== label.id && value !== label.name)).join(','))} />
              {label.name}
            </label>
          ))}
          {errors['autoProcessLabels'] && <small role="alert">{errors['autoProcessLabels']}</small>}
        </fieldset>
      )}
      {field('可选模型（逗号分隔）', 'models', { placeholder: 'gpt-5-codex, claude-sonnet-4' })}
        </div>
      </details>
      )}

      {mode === 'edit' && agentId && values.platformId === 'coze' && (
        <fieldset className="agent-field" data-testid="coze-profile">
          <legend>扣子平台档案</legend>
          {cozeProfile ? (
            <>
              <ul>
                {cozeProfile.capabilities.map((item) => (
                  <li key={item.key} data-testid={`coze-capability-${item.key}`} data-state={item.state}>
                    <strong>{item.label}</strong>
                    {' · '}
                    {({ ready: '已验证', configured: '已配置（未验证）', blocked: '被阻塞', unsupported: '未开启/不支持' } as Record<string, string>)[item.state] ?? item.state}
                    {' · '}{item.detail}
                    {item.next ? <small className="muted">（下一步：{item.next}）</small> : null}
                  </li>
                ))}
              </ul>
              {cozeProfile.blocked.length > 0 && (
                <div role="status">
                  <strong>阻塞项</strong>
                  <ul>{cozeProfile.blocked.map((item) => <li key={item}>{item}</li>)}</ul>
                </div>
              )}
              <small className="muted">
                MCP 通道：{cozeProfile.mcp.options.map((option) => `${option.label}${option.available ? '' : '（不可用）'}`).join('；')}
              </small>
              <small className="muted">暂不支持：{cozeProfile.unsupported.join('；')}</small>
            </>
          ) : <p className="muted">正在读取扣子档案…</p>}
          {cozeEvidence.length > 0 && (
            <ul data-testid="coze-evidence">{cozeEvidence.map((line) => <li key={line}>{line}</li>)}</ul>
          )}
        </fieldset>
      )}

      {mode === 'edit' && agentId && (
        <fieldset className="agent-field" data-testid="agent-capabilities">
          <legend>连接与能力状态</legend>
          {initial?.remoteWorker && <>
            <button type="button" className="lw-secondary" disabled={remoteBusy}
              onClick={() => void generateRemoteBootstrap()}>更新远程 DSH 接入配置</button>
            {remoteError && <p className="field-error" role="alert">{remoteError}</p>}
            {remotePanel}
          </>}
          {capabilities ? (
            <>
              <p className="muted">
                {capabilities.legacy ? '旧实例（按 adapterType 兼容）' : capabilities.connection}
                {capabilities.restriction ? ` · ${capabilities.restriction}` : ''}
              </p>
              <ul>
                {capabilities.items.map((item) => (
                  <li key={item.key} data-testid={`capability-${item.key}`} data-state={item.state}>
                    <strong>{({ mcp: 'MCP', memory: 'Daxe Memory', dispatcher: '调度者', executor: '执行者' })[item.key]}</strong>
                    {' · '}{({ ready: '已验证', configured: '已配置（未验证）', partial: '部分可用', unavailable: '不可用', unknown: '未知' })[item.state] ?? item.state}
                    {' · '}{item.detail}
                  </li>
                ))}
              </ul>
            </>
          ) : <p className="muted">正在读取能力状态…</p>}
          <div className="agent-capability-actions">
            <button type="button" onClick={() => void capabilityAction('test')}>测试连接</button>
            <button type="button" onClick={() => void capabilityAction('reconnect')}>重连</button>
            <button type="button" onClick={() => void capabilityAction('disconnect')}>断开</button>
          </div>
          {(values.platformId === 'grok' || initial?.platformId === 'grok') && (
            grokDetected === 'unauthenticated' ? (
              <GrokLoginGuide busy={grokChecking} detail={grokDetail} onRedetect={redetectGrok} />
            ) : grokDetected === 'connected' ? (
              <p className="muted" role="status" data-testid="grok-detect-result">
                {grokDetail || 'Grok Build 已授权'}
              </p>
            ) : null
          )}
          {actionResult && <p className="muted" role="status">{actionResult}</p>}
        </fieldset>
      )}

      {mode === 'edit' && agentId && codexProfile && (
        <fieldset className="agent-field" data-testid="codex-mcp-config">
          <legend>Codex MCP 与调度前置条件</legend>
          <p className="muted">
            版本：{codexProfile.installedVersion ?? '未探测'} · 沙箱 {codexProfile.launch.sandbox} ·
            审批 {codexProfile.launch.approval} · 结构化输出
            {codexProfile.structuredOutput.jsonl ? ' JSONL' : ''}
            {codexProfile.structuredOutput.outputSchema ? ' + JSON Schema' : ''}
          </p>
          {codexProfile.launch.rejected.length > 0 && (
            <p className="muted" role="status">
              已忽略历史参数：{codexProfile.launch.rejected.join('、')}（当前 CLI 不接受）
            </p>
          )}
          <p className="muted" data-testid="codex-dispatcher-state">
            调度 Agent：{codexProfile.team.canBeDispatcher ? '前置条件满足' : '暂不可用'} · {codexProfile.team.dispatcherReason}
          </p>
          <p className="muted">{codexProfile.mcp.note}</p>
          {codexProfile.mcp.options.map((option) => (
            <div key={option.mode} data-testid={`codex-mcp-${option.mode}`}>
              <p>
                <strong>{option.label}</strong> · {option.available ? '可用' : '不可用'}
                {option.reason ? ` · ${option.reason}` : ''}
              </p>
              <p className="muted">写入 {option.configPath}，凭据读 {option.credentialEnv}</p>
              <pre>{option.toml}</pre>
              <p className="muted">或执行：<code>{option.command}</code></p>
            </div>
          ))}
        </fieldset>
      )}

      {mode === 'edit' && agentId && (
        <fieldset className="agent-field" data-testid="agent-memory-connection">
          <legend>{values.teamId ? '团队记忆' : '个人记忆'} · Daxe Memory</legend>
          {memory ? (
            <>
              <p className="muted">
                {memory.state !== 'connected' ? '已停用（停止读写）' : memory.consent === 'withdrawn' ? '已撤回授权'
                  : memory.writePolicy === 'read_only' ? '已绑定 · 只读' : '已绑定 · 已允许写入'}
                {' · 工作区 '}
                <code>{memory.workspace}</code>
                {memory.configured ? '' : ' · 共享记忆暂不可用'}
              </p>
              <p className="muted">
                独立来源身份 <code>{memory.sourceIdentity}</code>
              </p>
              {memory.configured && memory.state === 'connected' && memory.consent === 'granted' &&
                memory.writePolicy === 'read_write' && (
                  values.adapterType === 'codex' ? <CodexMemoryTrust key={agentId} agentId={agentId} />
                  : values.platformId === 'grok' ? <p className="muted">Grok 在首次调用工具时读取记忆，纯对话仅回写。</p>
                  : null
                )}
              {memory.lastCheck && (
                <p className="muted" data-testid="agent-memory-last-check">
                  最近检测：
                  {
                    { ok: '通过', timeout: '超时', permission: '权限不足', error: '连接失败' }[
                      memory.lastCheck.status
                    ]
                  }
                  {' · '}
                  {memory.lastCheck.at}
                  {memory.lastCheck.detail ? ` · ${memory.lastCheck.detail}` : ''}
                </p>
              )}
            </>
          ) : (
            <p className="muted">尚未绑定 共享记忆。</p>
          )}
          <div className="agent-capability-actions">
            {!memory && (
              <button type="button" disabled={memoryBusy} onClick={() => void memoryAction('bind')}>
                绑定
              </button>
            )}
            <button type="button" disabled={memoryBusy || !memory} onClick={() => void memoryAction('check')}>
              检测
            </button>
            <button
              type="button"
              disabled={memoryBusy || !memory || memory.state === 'disconnected'}
              onClick={() => void memoryAction('disconnect')}
            >
              停用
            </button>
            <button
              type="button"
              disabled={memoryBusy || !memory || memory.state === 'connected'}
              onClick={() => void memoryAction('reconnect')}
            >
              重连
            </button>
          </div>
        </fieldset>
      )}

      {mode === 'edit' && agentId && isOpenClaw && (
        <fieldset className="agent-field" data-testid="openclaw-profile">
          <legend>OpenClaw 平台档案</legend>
          {openclawProfile ? (
            <>
              <p className="muted">
                官方发行版 {openclawProfile.product.officialName} · npm 版本 {openclawProfile.product.registryVersion}
                {' · '}本机实测 {openclawProfile.verifiedVersion ?? '未运行 CLI 验证'}
              </p>
              <p className="muted">MCP 入口：{openclawProfile.mcp.endpoint}（{openclawProfile.mcp.mode}）</p>
              {openclawProfile.mcp.client && (
                <pre data-testid="openclaw-mcp-command">{openclawProfile.mcp.client.command}</pre>
              )}
              <ul>
                {openclawProfile.capabilities.map((item) => (
                  <li key={item.key} data-testid={`openclaw-capability-${item.key}`} data-state={item.state}>
                    <strong>{item.key}</strong> · {item.state} · {item.detail}
                  </li>
                ))}
              </ul>
              <details>
                <summary>暂不支持 / 未验证</summary>
                <ul>{openclawProfile.unsupported.map((item) => <li key={item}>{item}</li>)}</ul>
              </details>
            </>
          ) : <p className="muted">正在读取平台档案…</p>}
          <button type="button" onClick={() => void verifyOpenClaw()}>验证 OpenClaw CLI</button>
          {openclawVerify && (
            <div role="status">
              <p>版本：{openclawVerify.version.ok ? openclawVerify.version.output : `失败：${openclawVerify.version.output}`}</p>
              <p>工具发现：{openclawVerify.probe.ok ? openclawVerify.probe.output : `失败：${openclawVerify.probe.output}`}</p>
            </div>
          )}
        </fieldset>
      )}

      </div>

      <footer className="agent-form-actions">
        {submitError && <p className="agent-form-error" role="alert">{submitError}</p>}
        {creating && addMode === 'local' ? (
          localWizardQueue.length > 0 ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setLocalWizardError('');
                  if (localWizardIndex > 0) setLocalWizardIndex((i) => i - 1);
                  else setLocalWizardQueue([]);
                }}
              >
                上一步
              </button>
              {localWizardQueue.length > 1 && (
                <button type="button" disabled={busy} onClick={skipCurrentWizardAgent}>
                  跳过此项
                </button>
              )}
              <button
                type="button"
                className="lw-primary"
                disabled={busy}
                onClick={() => void confirmCurrentWizardAgent()}
              >
                {busy
                  ? '添加中…'
                  : localWizardIndex + 1 < localWizardQueue.length
                    ? '确认添加并继续'
                    : '完成添加'}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onCancel}>
                取消
              </button>
              <button
                type="button"
                className="lw-primary"
                disabled={busy || selectedBatchIds.length === 0}
                onClick={startLocalWizard}
              >
                {selectedBatchIds.length > 0 ? `下一步：配置所选（${selectedBatchIds.length}）` : '添加智能体'}
              </button>
            </>
          )
        ) : (
          <>
            <button type="button" onClick={onCancel}>
              {creating && addMode === 'remote' ? '关闭' : '取消'}
            </button>
            {!(creating && addMode === 'remote') && (
              <button type="submit" disabled={busy} data-testid="agent-form-submit">
                {busy ? '保存中…' : creating ? '添加智能体' : '保存'}
              </button>
            )}
          </>
        )}
      </footer>
    </form>
  );
}
