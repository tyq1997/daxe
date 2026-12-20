/** 智能体管理页纯逻辑（TAN-9849 / TAN-11024）：状态映射、运行统计、表单校验、排序。 */
import {
  AGENT_PLATFORMS,
  findAgentPlatform,
  isOpenClawServerName,
  normalizeOpenClawPlatformId,
  resolvePlatformId,
  type AgentPlatformId,
} from '@daex/core/agent-platforms';
import { buildAgyStreamArgs, parseAgyArgs, type AgyEffort, type AgyMode } from '@daex/core/antigravity-cli';
import type { AgentHealth, AgentRecord } from './types.ts';

/** 新建时每个产品提供一个入口，编辑旧实例时保留其已存的平台标识。 */
export function agentPlatformOptions(savedId?: AgentPlatformId | '' | null) {
  return AGENT_PLATFORMS.filter(({ id }) => id === savedId || (normalizeOpenClawPlatformId(id) ?? id) === id);
}

/** 统一的平台品牌名称：列表、添加表单与健康面板共用，避免只有自定义名称时看不出平台。 */
export function agentPlatformLabel(
  agent: Pick<AgentRecord, 'platformId' | 'adapterType'>,
): string | null {
  const id = resolvePlatformId(agent.platformId ?? null, agent.adapterType);
  return (id ? findAgentPlatform(id)?.label : undefined) ??
    (findAgentPlatform(agent.adapterType)?.label ?? null);
}

// These two default display names can address the same account-local Codex history.
// Customized agents retain their own entries and IDs.
export function usesDefaultCodexHistory(agent: AgentRecord): boolean {
  return agent.adapterType === 'codex' && agent.scope === 'local' && !agent.deviceId && !agent.cwd
    && !Object.keys(agent.env ?? {}).some(key => key.toUpperCase() === 'CODEX_HOME')
    && /^codex(?: cli)?$/i.test(agent.name.trim())
    && /(?:^|[/\\])codex(?:\.(?:cmd|exe|bat))?$/i.test(agent.command?.trim() ?? 'codex');
}

export function agentBelongsToTeam(agent: Pick<AgentRecord, 'teamId' | 'teamIds'>, teamId: string): boolean {
  return agent.teamId === teamId || (agent.teamIds?.includes(teamId) ?? false);
}

export function codexDisplayAgents(agents: AgentRecord[], teamId?: string) {
  const defaults = agents.filter(usesDefaultCodexHistory);
  const priority = (agent: AgentRecord) => Number(Boolean(teamId && agentBelongsToTeam(agent, teamId))) * 8 + Number(agent.enabled) * 4 + Number(agent.health === 'connected') * 2
    + Number(agent.name === 'Codex');
  const primary = defaults.sort((a, b) => priority(b) - priority(a))[0];
  const items = primary ? agents.filter(agent => !usesDefaultCodexHistory(agent) || agent.id === primary.id)
    .map(agent => agent.id === primary.id ? { ...agent, name: 'Codex' } : agent) : agents;
  return { items, primary, aliases: new Set(defaults.map(({ id }) => id)) };
}

/** TAN-11067：与 @daex/core 的 AGENT_ACCESS_MODES / MCP_CHANNELS 对齐（表单层类型）。 */
export type AgentAccessMode = 'installed-cli' | 'acp' | 'authorized-worker';
export type AgentMcpChannel = 'none' | 'bridge' | 'native';

export type LiveStatus = 'offline' | 'idle' | 'working' | 'error' | 'paused';

export const STATUS_LABEL: Record<LiveStatus, string> = {
  offline: '离线',
  idle: '空闲',
  working: '工作中',
  error: '错误',
  paused: '已暂停',
};

export const STATUS_COLOR: Record<LiveStatus, string> = {
  offline: '#8b8b93',
  idle: '#3fb950',
  working: '#2f81f7',
  error: '#f85149',
  paused: '#d29922',
};

/** 注册表健康度 → 卡片上的小标签（与实时状态分开：健康度表示 CLI/凭据是否可用）。 */
export const HEALTH_LABEL: Record<AgentHealth, string> = {
  connected: '已连接',
  unauthenticated: '未登录',
  missing: '未安装',
  error: '异常',
  unknown: '未探测',
};

export function statusLabel(status: LiveStatus | undefined): string {
  return status ? STATUS_LABEL[status] : STATUS_LABEL.offline;
}

/** 毫秒 → `1h 02m` / `3m 12s` / `8s`；非法/负数返回 `—`。 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** 心跳：多久之前（`12s 前` / `3m 前` / `2h 前`）；缺省 `—`。 */
export function formatHeartbeat(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '—';
  const delta = Math.max(0, now - at);
  if (delta < 60_000) return `${Math.round(delta / 1000)}s 前`;
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)}m 前`;
  return `${Math.round(delta / 3_600_000)}h 前`;
}

export interface RunLike {
  id: string;
  status: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** 最近运行统计：成功率（成功/已结束）、平均耗时（已结束 run）。 */
export function computeRunStats(runs: RunLike[]): {
  total: number;
  succeeded: number;
  successRate: number;
  avgDurationMs: number | null;
} {
  const finished = runs.filter((run) => run.finishedAt);
  const succeeded = finished.filter((run) => run.status === 'succeeded').length;
  const durations = finished
    .map((run) => {
      if (!run.finishedAt || !run.startedAt) return null;
      const started = Date.parse(run.startedAt);
      const ended = Date.parse(run.finishedAt);
      return Number.isNaN(started) || Number.isNaN(ended) ? null : Math.max(0, ended - started);
    })
    .filter((value): value is number => value !== null);
  return {
    total: runs.length,
    succeeded,
    successRate: finished.length === 0 ? 0 : Math.round((succeeded / finished.length) * 100),
    avgDurationMs:
      durations.length === 0
        ? null
        : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length),
  };
}

/** 排序：工作中 > 空闲 > 错误 > 暂停 > 离线；同状态按名称。 */
const STATUS_ORDER: Record<LiveStatus, number> = {
  working: 0,
  idle: 1,
  error: 2,
  paused: 3,
  offline: 4,
};

export function sortAgents<T extends { name: string }>(
  agents: T[],
  statusOf: (agent: T) => LiveStatus,
): T[] {
  return [...agents].sort((a, b) => {
    const diff = STATUS_ORDER[statusOf(a)] - STATUS_ORDER[statusOf(b)];
    return diff !== 0 ? diff : a.name.localeCompare(b.name, 'zh-CN');
  });
}

export interface AgentFormValues {
  name: string;
  description: string;
  /** TAN-11024：平台选择器的值；'' 表示编辑中的旧类型（保留原 adapterType）。 */
  platformId: AgentPlatformId | '';
  adapterType: string;
  /** TAN-11067：运行 Agent 的接入模式（与 MCP 工具通道分开）。 */
  accessMode: AgentAccessMode;
  mcpChannel: AgentMcpChannel;
  /** 仅限定的绝对路径生效，逗号分隔；空表示不额外限定。 */
  allowedDirs: string;
  teamId?: string;
  workBuddyScope?: 'local' | 'remote';
  remoteWorker?: boolean;
  command: string;
  args: string;
  env: string;
  cwd: string;
  models: string;
  modelRef: string;
  /** 自动处理模式（四态，与 dispatcher 同源）。 */
  autoProcessMode: 'off' | 'assigned' | 'labeled' | 'all';
  autoProcessLabels: string;
  /** TAN-11033：扣子可选配置（platformId=coze 时才提交）。 */
  cozeBotId: string;
  cozeApiBase: string;
  cozeMode: 'stream' | 'async';
  cozePollIntervalMs: string;
  cozeEnableMcp: boolean;
  cozeEnableHoncho: boolean;
  cozeEnableScheduler: boolean;
  /** TAN-11035：反重力（agy）可选配置；其它平台忽略这些字段。 */
  agyMode: AgyMode;
  agySandbox: boolean;
  agySkipPermissions: boolean;
  agyTimeoutSeconds: string;
  agyAddDirs: string;
  /** TAN-11037：OpenClaud 可选配置，只有该平台会写入 payload。 */
  openclawMcpServerName: string;
  openclawMcpMode: 'bridge' | 'native';
}

export const EMPTY_FORM: AgentFormValues = {
  name: '',
  description: '',
  platformId: 'codex',
  adapterType: 'codex',
  accessMode: 'installed-cli',
  mcpChannel: 'none',
  allowedDirs: '',
  command: '',
  args: '',
  env: '',
  cwd: '',
  models: '',
  modelRef: '',
  autoProcessMode: 'off',
  autoProcessLabels: '',
  cozeBotId: '',
  cozeApiBase: '',
  cozeMode: 'async',
  cozePollIntervalMs: '1000',
  cozeEnableMcp: true,
  cozeEnableHoncho: true,
  cozeEnableScheduler: false,
  agyMode: 'accept-edits',
  agySandbox: true,
  agySkipPermissions: false,
  agyTimeoutSeconds: '',
  agyAddDirs: '',
  openclawMcpServerName: 'daxe',
  openclawMcpMode: 'bridge',
};

/** 反重力：表单值 → 真实 argv（与适配器同一份构造器，避免两套参数漂移）。 */
export function buildAgyArgsFromForm(values: AgentFormValues): string[] {
  const timeout = Number.parseInt(values.agyTimeoutSeconds.trim(), 10);
  return buildAgyStreamArgs({
    mode: values.agyMode,
    ...(values.agySandbox ? { sandbox: true } : {}),
    ...(values.agySkipPermissions ? { skipPermissions: true } : {}),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutSeconds: timeout } : {}),
    ...(values.agyAddDirs.trim()
      ? { addDirs: values.agyAddDirs.split(',').map((item) => item.trim()).filter(Boolean) }
      : {}),
  });
}

/** 反重力执行模式的中文说明（含 headless 下的权限限制）。 */
export const AGY_MODE_LABEL: Record<AgyMode, string> = {
  default: 'default（默认：需人工批准，headless 下工具会被软拒绝）',
  'accept-edits': 'accept-edits（自动接受工作区编辑，命令仍需批准）',
  plan: 'plan（先给计划，不改文件）',
  auto: 'auto（沙箱内自动批准安全操作；企业账号不可用）',
};

export const AGY_EFFORT_VALUES: readonly AgyEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 表单校验：返回字段 → 可读错误；空对象表示通过。 */
export function validateAgentForm(values: AgentFormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!values.name.trim()) errors['name'] = '名称必填';
  else if (values.name.trim().length > 80) errors['name'] = '名称最多 80 字符';
  const platform = values.platformId ? findAgentPlatform(values.platformId) : undefined;
  const bridge =
    platform?.connection === 'bridge' ||
    (!platform && values.adapterType === 'external') ||
    values.accessMode === 'authorized-worker';
  const commandRequired = platform
    ? platform.localCli
    : !['external', 'coze'].includes(values.adapterType);
  if (commandRequired && !values.command.trim())
    errors['command'] = '命令必填（例如 codex 或绝对路径）';
  if (bridge && !values.teamId) errors['teamId'] = '该平台需要通过团队 MCP / HTTP 桥接，请选择团队';
  if (values.accessMode === 'acp' && values.adapterType !== 'acp')
    errors['accessMode'] = 'ACP 接入需要 ACP 适配器（选择接入方式即会自动切换）';
  if (values.accessMode === 'authorized-worker' && values.adapterType !== 'external')
    errors['accessMode'] = '授权 Worker 需要 external 适配器（选择接入方式即会自动切换）';
  if (values.accessMode === 'authorized-worker' && values.mcpChannel === 'none')
    errors['mcpChannel'] = '授权 Worker 必须选择 bridge 或 native 工具通道';
  if (values.allowedDirs && /[\r\n]/.test(values.allowedDirs))
    errors['allowedDirs'] = '授权目录请用英文逗号分隔，不能换行';
  if (normalizeOpenClawPlatformId(values.platformId)) {
    const name = values.openclawMcpServerName.trim();
    if (!isOpenClawServerName(name)) {
      errors['openclawMcpServerName'] = 'MCP 服务器名需为 1–64 位字母数字._-，且不能是 __proto__';
    }
  }
  if (
    values.autoProcessMode === 'labeled' &&
    !values.autoProcessLabels.split(',').some((item) => item.trim())
  ) {
    errors['autoProcessLabels'] = '请至少选择一个标签';
  }
  if (values.command.includes('\n') || values.command.includes('\0'))
    errors['command'] = '命令不能包含换行/NUL';
  if (platform?.id === 'coze') {
    // 与服务端 parseCozeAdapterConfig 同一套规则：botId 必填、地址 http(s)、间隔 500–5000。
    if (!values.cozeBotId.trim()) errors['cozeBotId'] = '扣子 Bot ID 必填';
    else if (values.cozeBotId.trim().length > 128) errors['cozeBotId'] = 'Bot ID 最多 128 字符';
    if (values.cozeApiBase.trim() && !/^https?:\/\/[^\s]+$/i.test(values.cozeApiBase.trim())) {
      errors['cozeApiBase'] = 'API 地址需以 http:// 或 https:// 开头';
    }
    const interval = Number(values.cozePollIntervalMs);
    if (!Number.isInteger(interval) || interval < 500 || interval > 5_000) {
      errors['cozePollIntervalMs'] = '轮询间隔需为 500–5000 的整数毫秒';
    }
  }
  if (values.adapterType === 'antigravity' || values.platformId === 'anti-gravity') {
    const timeout = values.agyTimeoutSeconds.trim();
    if (timeout && (!/^\d+$/.test(timeout) || Number(timeout) <= 0)) {
      errors['agyTimeoutSeconds'] = '超时需为正整数秒（留空=不限）';
    }
    if (/[\r\n]/.test(values.agyAddDirs)) {
      errors['agyAddDirs'] = '额外目录不能包含换行';
    }
  }
  if (values.env.trim()) {
    for (const line of values.env.split('\n')) {
      if (!line.trim()) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line.trim())) {
        errors['env'] = `env 行格式应为 KEY=VALUE：${line.trim().slice(0, 40)}`;
        break;
      }
    }
  }
  return errors;
}

/** 表单值 → 创建/更新 payload（args 按空白/换行拆分，env 按行解析）。 */
export function toAgentPayload(values: AgentFormValues): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const line of values.env.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  const args = values.args
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const models = values.models
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const platform = values.platformId ? findAgentPlatform(values.platformId) : undefined;
  const bridge =
    platform?.connection === 'bridge' ||
    (!platform && values.adapterType === 'external') ||
    values.accessMode === 'authorized-worker';
  const adapterType =
    values.accessMode === 'acp'
      ? 'acp'
      : values.accessMode === 'authorized-worker'
        ? 'external'
        : platform
          ? (platform.adapterType ?? 'external')
          : values.adapterType;
  const antigravity = adapterType === 'antigravity';
  // 反重力的 args 由同一份构造器生成；本机 CLI 也可绑定团队（调度/团队记忆按团队授权）。
  const effectiveArgs = antigravity ? buildAgyArgsFromForm(values) : args;
  const shimCommand = values.command.trim();
  const allowedDirs = (values.allowedDirs ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  // external 平台（桥接）默认就是授权 Worker；ACP 强制 acp，避免与 adapterType 冲突。
  const accessMode =
    adapterType === 'acp'
      ? 'acp'
      : adapterType === 'external'
        ? 'authorized-worker'
        : (values.accessMode ?? 'installed-cli');
  const mcpChannel =
    accessMode === 'authorized-worker' && values.mcpChannel === 'none'
      ? 'bridge'
      : (values.mcpChannel ?? 'none');
  const runtime = {
    accessMode,
    mcpChannel,
    ...(allowedDirs.length ? { allowedDirs } : {}),
  };
  const needsRuntime = mcpChannel !== 'none' || !platform ||
    ['custom', 'acp', 'external'].includes(adapterType) || allowedDirs.length > 0;
  const adapterConfig =
    platform?.id === 'coze'
      ? {
          botId: values.cozeBotId.trim(),
          ...(values.cozeApiBase.trim() ? { apiBase: values.cozeApiBase.trim() } : {}),
          mode: values.cozeMode,
          pollIntervalMs: Number(values.cozePollIntervalMs),
          enable: {
            mcp: values.cozeEnableMcp,
            honcho: values.cozeEnableHoncho,
            scheduler: values.cozeEnableScheduler,
          },
          ...(needsRuntime ? { runtime } : {}),
        }
      : needsRuntime
        ? { runtime }
        : undefined;
  return {
    name: values.name.trim(),
    ...(values.description.trim() ? { description: values.description.trim() } : {}),
    ...(values.platformId ? { platformId: values.platformId } : {}),
    ...(adapterConfig ? { adapterConfig } : {}),
    adapterType,
    ...(adapterType === 'workbuddy' ? { scope: values.workBuddyScope ?? 'local' } : {}),
    // TAN-11031/11032/11036：本机 CLI（Codex/DSH）与桥接平台都可以绑定团队——调度与团队记忆都按团队授权。
    ...(values.teamId ? { teamId: values.teamId } : {}),
    // 桥接平台（如 WorkBuddy）默认没有本机命令；填了 shim 才下发，不带空 command。
    // TAN-11038：SuperAgent 是桥接平台但没有 command，args 承载管理 API 配置，必须提交。
    ...(!bridge
      ? { command: values.command.trim(), args: effectiveArgs }
      : shimCommand
        ? { command: shimCommand, ...(args.length ? { args } : {}) }
        : values.platformId === 'deepseek-superagent'
          ? { args }
          : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(values.cwd.trim() ? { cwd: values.cwd.trim() } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(values.modelRef.trim() ? { modelRef: values.modelRef.trim() } : {}),
    autoProcessMode: values.autoProcessMode,
    autoProcessLabels: values.autoProcessLabels
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    ...(normalizeOpenClawPlatformId(values.platformId)
      ? {
          platformConfig: {
            mcpServerName: values.openclawMcpServerName.trim(),
            mcpMode: values.openclawMcpMode,
          },
        }
      : {}),
  };
}

/** TAN-11036：在 args 文本中设置/移除一个二元参数，保留其它参数。 */
export function withArgOption(args: string, flag: string, value: string): string {
  const tokens = args.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === flag) {
      if (i + 1 < tokens.length && !tokens[i + 1]?.startsWith('-')) i += 1;
      continue;
    }
    kept.push(tokens[i] ?? '');
  }
  if (value.trim()) kept.push(flag, value.trim());
  return kept.join(' ');
}

/** 从 args 文本中读取一个二元参数的值（不存在返回空串）。 */
export function argOptionValue(args: string, flag: string): string {
  const tokens = args.split(/\s+/).filter(Boolean);
  const index = tokens.indexOf(flag);
  return index >= 0 ? tokens[index + 1] ?? '' : '';
}

/** 在 env 文本中设置/移除一个变量；不改动其它行。 */
export function withEnvValue(env: string, key: string, value: string): string {
  const lines = env.split('\n').filter((line) => line.trim() && !new RegExp(`^${key}\\s*=`).test(line.trim()));
  if (value.trim()) lines.push(`${key}=${value.trim()}`);
  return lines.join('\n');
}

/** 从 env 文本中读取一个变量的值。 */
export function envValue(env: string, key: string): string {
  for (const line of env.split('\n')) {
    const match = line.trim().match(new RegExp(`^${key}\\s*=(.*)$`));
    if (match) return match[1]?.trim() ?? '';
  }
  return '';
}

/** agent → 表单回填（编辑/克隆）。 */
export function fromAgent(agent: AgentRecord): AgentFormValues {
  const agy = agent.adapterType === 'antigravity' ? parseAgyArgs(agent.args).options : {};
  const config = agent.adapterConfig ?? {};
  const runtime = (config['runtime'] ?? {}) as {
    accessMode?: unknown;
    mcpChannel?: unknown;
    allowedDirs?: unknown;
  };
  const coze = config as {
    botId?: unknown;
    apiBase?: unknown;
    mode?: unknown;
    pollIntervalMs?: unknown;
    enable?: { mcp?: unknown; honcho?: unknown; scheduler?: unknown };
  };
  return {
    name: agent.name,
    description: agent.description ?? '',
    platformId: resolvePlatformId(agent.platformId ?? null, agent.adapterType) ?? '',
    adapterType: agent.adapterType,
    ...(agent.adapterType === 'workbuddy' ? { workBuddyScope: agent.scope === 'remote' ? 'remote' : 'local' } : {}),
    ...(agent.adapterType === 'external' && agent.scope === 'remote' ? { remoteWorker: true } : {}),
    accessMode:
      runtime.accessMode === 'acp' ||
      runtime.accessMode === 'authorized-worker' ||
      runtime.accessMode === 'installed-cli'
        ? runtime.accessMode
        : agent.adapterType === 'acp'
          ? 'acp'
          : agent.adapterType === 'external'
            ? 'authorized-worker'
            : 'installed-cli',
    mcpChannel:
      runtime.mcpChannel === 'none' ||
      runtime.mcpChannel === 'bridge' ||
      runtime.mcpChannel === 'native'
        ? runtime.mcpChannel
        : agent.adapterType === 'external'
          ? 'bridge'
          : ['grok', 'trae'].includes(resolvePlatformId(agent.platformId ?? null, agent.adapterType) ?? '')
            ? 'native'
            : 'none',
    allowedDirs: Array.isArray(runtime.allowedDirs)
      ? runtime.allowedDirs.filter((item): item is string => typeof item === 'string').join(', ')
      : '',
    ...(agent.teamId ? { teamId: agent.teamId } : {}),
    command: agent.command ?? '',
    args: agent.args.join(' '),
    env: Object.entries(agent.env)
      .filter(([, value]) => value !== '***')
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    cwd: agent.cwd ?? '',
    models: agent.models.join(', '),
    modelRef: agent.modelRef ?? '',
    autoProcessMode: agent.autoProcessMode,
    autoProcessLabels: agent.autoProcessLabels.join(', '),
    cozeBotId: typeof coze.botId === 'string' ? coze.botId : '',
    cozeApiBase: typeof coze.apiBase === 'string' ? coze.apiBase : '',
    cozeMode: coze.mode === 'stream' ? 'stream' : 'async',
    cozePollIntervalMs:
      typeof coze.pollIntervalMs === 'number' ? String(coze.pollIntervalMs) : '1000',
    cozeEnableMcp: coze.enable?.mcp !== false,
    cozeEnableHoncho: coze.enable?.honcho !== false,
    cozeEnableScheduler: coze.enable?.scheduler === true,
    agyMode: agy.mode ?? 'accept-edits',
    agySandbox: agy.sandbox ?? true,
    agySkipPermissions: agy.skipPermissions ?? false,
    agyTimeoutSeconds: agy.timeoutSeconds ? String(agy.timeoutSeconds) : '',
    agyAddDirs: (agy.addDirs ?? []).join(', '),
    openclawMcpServerName: agent.platformConfig?.mcpServerName ?? 'daxe',
    openclawMcpMode: agent.platformConfig?.mcpMode ?? 'bridge',
  };
}

/** 自动处理模式 → 中文标签（与 dispatcher 四态一致）。 */
export const AUTO_PROCESS_MODE_LABEL: Record<'off' | 'assigned' | 'labeled' | 'all', string> = {
  off: '关闭',
  assigned: '仅指派任务',
  labeled: '按标签领取',
  all: '全部可处理任务',
};
