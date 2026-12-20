import { bindRegisteredAgent } from '../agent-memory/connections.ts';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  AcpAdapter,
  SuperAgentAdapter,
  detectClaudeCli,
  detectCli,
  hasDshCliIdentity,
  isTraeLoggedOutText,
  parseTraeVersion,
  resolveGrokExecutable,
  resolveTraeExecutable,
  type DetectResult,
} from '@daex/adapters';
import {
  cozeNeedsTeam,
  extractRuntimeAccess,
  findAgentPlatform,
  parseCozeAdapterConfig,
  resolveAgentAccess,
  resolvePlatformId,
  withRuntimeAccess,
  RuntimeAccessError,
  type RuntimeAccess,
} from '@daex/core';
import type { MemoryBackend } from '../agent-memory/backend.ts';
import { HonchoMemory } from '../agent-memory/honcho.ts';
import type { AgentCapabilityChecks } from './capability-checks.ts';
import type { WorkBuddyLogin } from '../chat/workbuddy-cli-login.ts';
import {
  buildCozeProfile,
  type CozeAgentProfile,
  type CozeScheduleSnapshot,
} from './coze-profile.ts';
import { runCozeVerify, type CozeVerifyView } from './coze-verify.ts';
import type { SecretVault } from '../secrets/vault.ts';
import { buildDshProfile, type DshAgentProfile } from './dsh-profile.ts';
import { dshLauncherCandidates, dshProbeEnv, resolveLocalDsh } from './dsh-runtime.ts';
import type { DbHandle } from '../../db/client.ts';
import { parseJson, toAgentView, type AgentRow } from './view.ts';
import { buildCodexProfile, type CodexAgentProfile } from './codex-profile.ts';
import { buildAntigravityProfile, type AntigravityAgentProfile } from './antigravity-profile.ts';
import { buildSuperAgentProfile, type SuperAgentAgentProfile } from './superagent-profile.ts';
import { detectWorkBuddyDesktop, findInstalledCodeBuddy } from './workbuddy-detection.ts';
import { agents, runs } from '../../db/schema.ts';
import {
  AGENT_PRESETS,
  AgentRegistryError,
  findPreset,
  type AgentCapabilitiesView,
  type AgentCapabilityItem,
  type AgentView,
  type CreateAgentInput,
  type ListAgentsQuery,
  type PlatformConfig,
  type UpdateAgentInput,
} from './schemas.ts';
import { notifyAgentChanged } from './change-events.ts';
import { AgentStatusService, type AgentHealthMatrix, type HealthDimensionKey } from './status.ts';
import type { RemoteBridgePlatform } from '../chat/remote-bridges.ts';

/** run 处于这些状态时不允许删除其 agent（先取消或迁移）。 */
export const ACTIVE_RUN_STATUSES = ['queued', 'running', 'awaiting_approval'] as const;

export interface AgentServiceDeps {
  capabilities?: AgentCapabilityChecks;
  /** TAN-11226：记忆后端状态（default builtin SQLite / 可选 Honcho）。 */
  memory?: () => MemoryBackend;
  workBuddyLogin?: Pick<WorkBuddyLogin, 'status'>;
  /** 测试注入；默认用 @daex/adapters 的 detectCli（异步、5s 超时）。 */
  detect?: (command: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<DetectResult>;
  /** TAN-11033：扣子令牌只能从密钥保险库取；懒初始化，不访问 /api/keys 时不建库。 */
  vault?: () => SecretVault;
  /** TAN-11033：coze-verify 的 fetch 注入（测试用），缺省 globalThis.fetch。 */
  cozeFetch?: typeof fetch;
}

/**
 * TAN-11232：在外部远端智能体配置中标记桥接平台。
 * 只写非敏感 adapterConfig，不改变 adapterType（保持 external 以兼容现有派单/轮巡）。
 */
export function markAgentRemotePlatform(
  db: DbHandle,
  id: string,
  platform: RemoteBridgePlatform,
): void {
  const row = db.sqlite.prepare(
    `SELECT adapter_type AS adapterType, adapter_config AS adapterConfig,
            platform_config AS platformConfig FROM agents WHERE id = ?`,
  ).get(id) as {
    adapterType: string;
    adapterConfig: string | null;
    platformConfig: string | null;
  } | undefined;
  if (!row) throw new AgentRegistryError('NOT_FOUND', `Agent 不存在：${id}`);
  if (row.adapterType !== 'external') {
    throw new AgentRegistryError('VALIDATION_ERROR', '仅外部远端智能体支持 remotePlatform 标记');
  }
  const current = parseJson<Record<string, unknown>>(row.adapterConfig ?? '{}', {});
  const platformConfig = parseJson<Record<string, unknown>>(row.platformConfig ?? '{}', {});
  if (current['remotePlatform'] === platform && platformConfig['remotePlatform'] === platform) return;
  db.sqlite.prepare(
    'UPDATE agents SET adapter_config = ?, platform_config = ?, updated_at = ? WHERE id = ?',
  ).run(
    JSON.stringify({ ...current, remotePlatform: platform }),
    JSON.stringify({ ...platformConfig, remotePlatform: platform }),
    new Date().toISOString(),
    id,
  );
  notifyAgentChanged(id);
}

/** 智能体注册表：CRUD、克隆、启停、探测与删除保护。 */
export class AgentService {
  private readonly handle: DbHandle;
  private readonly detect: NonNullable<AgentServiceDeps['detect']>;
  private readonly deps: AgentServiceDeps;

  constructor(handle: DbHandle, deps: AgentServiceDeps = {}) {
    this.handle = handle;
    this.deps = deps;
    this.detect =
      deps.detect ?? ((command, args, env) => detectCli({ command, args, env, timeoutMs: 5_000 }));
  }

  private memoryConfigured(teamId: string): boolean {
    const memory = this.deps.memory?.();
    if (memory) return memory.status(teamId).configured;
    return new HonchoMemory(process.env).status(teamId).configured;
  }

  /**
   * TAN-11033：密钥保险库中 provider=coze 的令牌（只读 label，不取明文）。
   * 表可能尚未创建（从未访问 /api/keys），此时按「未配置」处理。
   */
  private cozeKeyRows(): Array<{ id: string; label: string }> {
    try {
      return (
        this.handle.sqlite
          // 保险库表名是 keys（schema.ts 的 secretKeys 映射），不是 secret_keys。
          .prepare("SELECT id, label FROM keys WHERE provider = 'coze' ORDER BY created_at DESC")
          .all() as Array<{ id: string; label: string }>
      );
    } catch {
      return [];
    }
  }

  /** 取令牌：优先 `agent:<id>`，其次 `default`，再退第一条，避免多团队互相覆盖。 */
  private pickCozeKey(agentId: string): { id: string; label: string } | null {
    const rows = this.cozeKeyRows();
    if (rows.length === 0) return null;
    return (
      rows.find((row) => row.label === `agent:${agentId}`) ??
      rows.find((row) => row.label === 'default') ??
      rows[0] ??
      null
    );
  }

  /**
   * 扣子配置校验 + 团队前置；返回归一化后的 JSON（只有扣子平台会落非空配置）。
   *
   * `strict` 仅对**显式选择扣子平台**（platformId=coze）生效：
   * 老预设 presetKey=coze 的兼容路径不做强校验，避免改坏既有实例。
   */
  private cozeConfigPayload(
    adapterType: string,
    input: { adapterConfig?: Record<string, unknown> },
    teamId: string | null,
    strict = false,
  ): string | null {
    if (adapterType !== 'coze')
      return input.adapterConfig ? JSON.stringify(input.adapterConfig) : null;
    const { config, issues } = parseCozeAdapterConfig(input.adapterConfig);
    if (!strict) {
      // 兼容路径：配置能解析就落库（供档案展示），不因缺 botId 阻断老流程。
      return issues.length && !input.adapterConfig ? null : JSON.stringify(config);
    }
    if (issues.length > 0) {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        `扣子配置不完整：${issues.map((issue) => issue.message).join('；')}`,
        { issues },
      );
    }
    if (!teamId) {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        '扣子 Agent 必须绑定团队：MCP 工具、Honcho 记忆与调度派单都按团队隔离',
      );
    }
    if (cozeNeedsTeam(config.enable) && !teamId) {
      throw new AgentRegistryError('VALIDATION_ERROR', '已开启需要团队的能力，请选择团队');
    }
    return JSON.stringify(config);
  }

  private findRow(id: string): AgentRow | undefined {
    return this.handle.db.select().from(agents).where(eq(agents.id, id)).get() as
      AgentRow | undefined;
  }

  private requireRow(id: string): AgentRow {
    const row = this.findRow(id);
    if (!row) throw new AgentRegistryError('NOT_FOUND', `agent 不存在：${id}`);
    return row;
  }

  /** TAN-11067：runtime 段非法或与 adapterType 冲突时不落库。 */
  private validateRuntimeAccess(adapterType: string, adapterConfig: unknown): RuntimeAccess | undefined {
    try {
      const access = resolveAgentAccess(adapterType, adapterConfig);
      const runtime = extractRuntimeAccess(adapterConfig);
      if (!runtime) return undefined;
      return {
        accessMode: access.accessMode,
        mcpChannel: access.mcpChannel,
        ...(access.allowedDirs ? { allowedDirs: access.allowedDirs } : {}),
        ...(access.protocolVersion ? { protocolVersion: access.protocolVersion } : {}),
      };
    } catch (error) {
      if (error instanceof RuntimeAccessError) {
        throw new AgentRegistryError('VALIDATION_ERROR', error.message);
      }
      throw error;
    }
  }

  /** TAN-11037：只接受 OpenClaud/OpenClaw 的平台专属配置，其它平台不落库。 */
  private encodePlatformConfig(
    platformId: string | null,
    config: PlatformConfig | undefined,
  ): string {
    if (config === undefined) return '{}';
    // TAN-11065：openclaud 为历史标识，继续接受；新写入规范为 openclaw。
    const remoteMarkerOnly = Object.keys(config).length > 0 &&
      Object.keys(config).every((key) => key === 'remotePlatform');
    if (platformId !== 'openclaw' && platformId !== 'openclaud' && !remoteMarkerOnly) {
      throw new AgentRegistryError('VALIDATION_ERROR', '平台专属配置仅 OpenClaw/OpenClaud 支持');
    }
    return JSON.stringify(config);
  }

  list(query: ListAgentsQuery = {}, ownerId?: string): AgentView[] {
    // TAN-10996：系统种子实例已从活跃注册表移除；只保留用户添加/授权连接的 Agent。
    const filters = [or(isNull(agents.seedSource), ne(agents.seedSource, 'seed'))!];
    if (ownerId !== undefined) filters.push(eq(agents.ownerUserId, ownerId));
    if (query.health) filters.push(eq(agents.health, query.health));
    if (query.scope) filters.push(eq(agents.scope, query.scope));
    if (query.adapterType) filters.push(eq(agents.adapterType, query.adapterType));
    if (query.enabled !== undefined) filters.push(eq(agents.enabled, query.enabled));
    // 兼容现有个人 Agent，同时查询主团队及其他成员关系。
    if (query.teamId !== undefined) {
      filters.push(or(eq(agents.teamId, query.teamId), isNull(agents.teamId), sql`EXISTS (
        SELECT 1 FROM agent_team_memberships atm WHERE atm.agent_id = ${agents.id} AND atm.team_id = ${query.teamId}
      )`)!);
    }
    const rows = this.handle.db
      .select()
      .from(agents)
      .where(filters.length ? and(...filters) : undefined)
      .all() as AgentRow[];
    const membership = new Map<string, string[]>();
    for (const item of this.handle.sqlite.prepare('SELECT agent_id AS id, team_id AS teamId FROM agent_team_memberships ORDER BY team_id').all() as Array<{ id: string; teamId: string }>) {
      const current = membership.get(item.id) ?? [];
      current.push(item.teamId);
      membership.set(item.id, current);
    }
    return rows
      .filter(
        (row) =>
          !query.platformId ||
          resolvePlatformId(row.platformId, row.adapterType) === query.platformId,
      )
      .map((row) => this.teamView(row, membership.get(row.id) ?? []));
  }

  private teamView(row: AgentRow, additional: string[]): AgentView {
    return { ...toAgentView(row), teamIds: [...new Set(row.teamId ? [row.teamId, ...additional] : additional)] };
  }

  addTeam(id: string, teamId: string): AgentView {
    const apply = this.handle.sqlite.transaction(() => {
      const row = this.requireRow(id);
      if (!this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)) {
        throw new AgentRegistryError('VALIDATION_ERROR', '团队不存在');
      }
      if (!row.teamId) {
        this.setTeamSharing(id, teamId);
      } else if (row.teamId !== teamId) {
        this.handle.sqlite.prepare('INSERT OR IGNORE INTO agent_team_memberships (agent_id, team_id) VALUES (?, ?)').run(id, teamId);
      }
    });
    apply();
    notifyAgentChanged(id);
    return this.get(id);
  }

  removeAdditionalTeam(id: string, teamId: string): AgentView {
    const row = this.requireRow(id);
    if (row.teamId === teamId) throw new AgentRegistryError('CONFLICT', '请在智能体设置中管理主团队');
    this.handle.sqlite.prepare('DELETE FROM agent_team_memberships WHERE agent_id = ? AND team_id = ?').run(id, teamId);
    notifyAgentChanged(id);
    return this.get(id);
  }

  /** 共享到团队 / 收回个人（TAN-9891）。teamId=null → 个人。 */
  setTeamSharing(id: string, teamId: string | null): AgentView {
    const row = this.requireRow(id);
    if (row.adapterType === 'external' && row.teamId !== teamId) {
      throw new AgentRegistryError('VALIDATION_ERROR', '外部 Agent 绑定创建时选择的团队');
    }
    this.handle.sqlite.transaction(() => {
      this.handle.db
        .update(agents)
        .set({ teamId, updatedAt: new Date().toISOString() })
        .where(eq(agents.id, row.id))
        .run();
      if (!row.teamId || !teamId || row.teamId === teamId) bindRegisteredAgent(this.handle, id);
    })();
    notifyAgentChanged(id);
    return this.get(id);
  }

  get(id: string): AgentView {
    const row = this.requireRow(id);
    const teams = this.handle.sqlite.prepare('SELECT team_id AS teamId FROM agent_team_memberships WHERE agent_id = ? ORDER BY team_id')
      .all(id) as Array<{ teamId: string }>;
    return this.teamView(row, teams.map((team) => team.teamId));
  }

  /** TAN-11232：签发远端桥接凭据时标记 remotePlatform，返回最新视图。 */
  markRemotePlatform(id: string, platform: RemoteBridgePlatform): AgentView {
    markAgentRemotePlatform(this.handle, id, platform);
    return this.get(id);
  }

  presets(): typeof AGENT_PRESETS {
    return AGENT_PRESETS;
  }

  async detectInstalled(presetKey?: string) {
    const probes = AGENT_PRESETS.flatMap((preset) =>
      (!presetKey || preset.key === presetKey) && preset.localCli && preset.command ? [{
        id: resolvePlatformId(null, preset.key) ?? preset.key,
        name: preset.name,
        command: preset.command,
        args: preset.detectArgs ?? ['--version'],
      }] : [],
    );
    const grok = findAgentPlatform('grok');
    if ((!presetKey || presetKey === 'grok') && grok?.command) {
      probes.push({ id: 'grok', name: grok.label, command: grok.command, args: grok.detectArgs });
    }
    const trae = findAgentPlatform('trae');
    if ((!presetKey || presetKey === 'trae') && trae?.command) {
      probes.push({ id: 'trae', name: trae.label, command: trae.command, args: trae.detectArgs });
    }
    const checkWorkBuddy = !presetKey || presetKey === 'workbuddy';
    if (!probes.length && !checkWorkBuddy) throw new AgentRegistryError('VALIDATION_ERROR', '该平台不支持本机安装检测');
    return Promise.all([...probes.map(async (probe) => {
      const result = probe.id === 'deepseek-harness'
        ? await this.detectDsh({ command: probe.command, args: [], detectArgs: probe.args })
        : probe.id === 'trae'
          ? await this.detectTrae(probe.command, probe.args)
        : probe.id === 'grok' && !this.deps.detect
          ? await this.detectGrok(probe.command, probe.args)
          : probe.id === 'claude' && !this.deps.detect
          ? await detectClaudeCli({ command: probe.command })
          : await this.detect(probe.command, probe.args);
      return {
        id: probe.id,
        name: probe.name,
        status: result.status,
        version: result.version,
        command: result.path,
        ...(['claude', 'grok', 'trae'].includes(probe.id) ? { detail: result.detail } : {}),
      };
    }), ...(checkWorkBuddy ? [this.detectInstalledWorkBuddy()] : [])]);
  }

  private async detectInstalledWorkBuddy() {
    const [desktop, cliOnPath] = await Promise.all([
      detectWorkBuddyDesktop(),
      this.detect('codebuddy', ['--version']),
    ]);
    const localCommand = cliOnPath.status === 'missing' ? await findInstalledCodeBuddy() : null;
    const cli = localCommand ? await this.detect(localCommand, ['--version']) : cliOnPath;
    const cliLabel = cli.path && cli.status !== 'missing'
      ? `CodeBuddy CLI${cli.version ? ` ${cli.version}` : ''}` : '';
    return {
      id: 'workbuddy',
      name: 'WorkBuddy',
      status: desktop ? 'installed' as const : cli.status,
      version: desktop?.version ?? cli.version,
      command: null,
      detail: desktop || cliLabel
        ? [desktop && `桌面端${desktop.version ? ` ${desktop.version}` : '已安装'}`, cliLabel,
          '本机会话通过 WorkBuddy 官方 CLI 连接'].filter(Boolean).join(' · ')
        : undefined,
    };
  }

  create(input: CreateAgentInput, ownerId = 'local-user'): AgentView {
    const preset = input.presetKey ? findPreset(input.presetKey) : undefined;
    if (input.presetKey && !preset) {
      throw new AgentRegistryError('VALIDATION_ERROR', `未知预设：${input.presetKey}`);
    }
    if (input.presetKey && this.presetInUse(input.presetKey, ownerId)) {
      throw new AgentRegistryError(
        'CONFLICT',
        `预设 ${input.presetKey} 已注册，请用克隆或改 presetKey`,
      );
    }

    const platform = input.platformId ? findAgentPlatform(input.platformId) : undefined;
    if (input.platformId && !platform) {
      throw new AgentRegistryError('VALIDATION_ERROR', `未知平台：${input.platformId}`);
    }
    const adapterType = platform
      ? (platform.adapterType ?? 'external')
      : (input.adapterType ?? preset?.key ?? 'custom');
    const effectivePlatformId = platform?.id ?? resolvePlatformId(null, adapterType);
    const platformConfig = this.encodePlatformConfig(effectivePlatformId, input.platformConfig);
    const runtime = this.validateRuntimeAccess(adapterType, input.adapterConfig);
    if (preset && input.adapterType && preset.key !== input.adapterType) {
      throw new AgentRegistryError('VALIDATION_ERROR', '预设与适配器类型不一致');
    }
    // TAN-11038：只把 SuperAgent 按无 command 的桥接执行处理，避免改变其它既有平台的落库行为。
    const bridge = platform?.id === 'deepseek-superagent' || adapterType === 'external';
    const external = adapterType === 'external';
    // TAN-11032：桥接平台（WorkBuddy / Coze 等）本机没有可执行命令，
    // 走 Worker MCP 与团队记忆，必须绑定已存在的团队。
    const bridgePlatform = platform?.connection === 'bridge';
    if (input.autoProcessMode === 'labeled' && !input.autoProcessLabels?.length) {
      throw new AgentRegistryError('VALIDATION_ERROR', '请选择至少一个标签');
    }
    if (
      (external ||
        platform?.id === 'deepseek-superagent' ||
        (bridgePlatform && platform!.requiresTeam)) &&
      (!input.teamId ||
        !this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(input.teamId))
    ) {
      throw new AgentRegistryError('VALIDATION_ERROR', '请选择已存在的团队');
    }
    // 显式填写的可执行文件路径（含 dsh.exe 绝对路径）优先；平台默认命令只作兜底。
    const command = bridge
      ? null
      : input.command?.trim() || platform?.command || preset?.command || null;
    // 本机 CLI 型必须有命令；桥接平台与 Coze 不需要（命令仅作为可选 shim 入口）。
    if (!bridge && !bridgePlatform && adapterType !== 'coze' && !command) {
      throw new AgentRegistryError('VALIDATION_ERROR', '本地 CLI 型 agent 必须提供 command');
    }
    const strictCoze = platform?.id === 'coze';
    if (
      strictCoze &&
      (!input.teamId ||
        !this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(input.teamId))
    ) {
      throw new AgentRegistryError('VALIDATION_ERROR', '扣子 Agent 必须绑定已存在的团队');
    }
    // TAN-11033：扣子配置在入库前校验，非法值不落库（botId 必填、apiBase/mode/间隔范围）。
    const cozeConfig = this.cozeConfigPayload(adapterType, input, input.teamId ?? null, strictCoze);
    const baseConfig = cozeConfig ? parseJson<Record<string, unknown>>(cozeConfig, {}) : {};
    const adapterConfig = runtime ? withRuntimeAccess(baseConfig, runtime) : baseConfig;

    const id = input.id ?? `agent-${randomUUID()}`;
    if (this.findRow(id)) throw new AgentRegistryError('CONFLICT', `agent id 已存在：${id}`);

    this.handle.sqlite.transaction(() => {
      this.handle.db
        .insert(agents)
        .values({
          id,
          name: input.name,
          ownerUserId: ownerId,
          description: input.description ?? preset?.description ?? null,
          presetKey: input.presetKey ?? null,
          adapterType,
          platformId: effectivePlatformId,
          connectionState: platform?.connection === 'bridge' ? 'unverified' : 'unknown',
          platformConfig,
          command,
          args: JSON.stringify(input.args ?? platform?.args ?? preset?.args ?? []),
          detectArgs: JSON.stringify(
            input.detectArgs ??
              (platform?.detectArgs?.length ? platform.detectArgs : undefined) ??
              preset?.detectArgs ?? ['--version'],
          ),
          env: JSON.stringify(input.env ?? {}),
          cwd: input.cwd ?? null,
          deviceId: input.deviceId ?? null,
          teamId: input.teamId ?? null,
          scope: bridge || input.deviceId ? 'remote' : (input.scope ?? 'local'),
          enabled: input.enabled ?? true,
          availableModels: JSON.stringify(input.models ?? platform?.models ?? preset?.models ?? []),
          maxConcurrentRuns: input.maxConcurrentRuns ?? 1,
          unlimitedConcurrency: input.maxConcurrentRuns == null,
          modelRef: input.modelRef ?? null,
          autoProcessMode: input.autoProcessMode ?? 'assigned',
          autoProcessLabels: JSON.stringify(input.autoProcessLabels ?? []),
          adapterConfig: JSON.stringify(adapterConfig),
          health: 'unknown',
        })
        .run();
      bindRegisteredAgent(this.handle, id);
    })();
    notifyAgentChanged(id);
    return this.get(id);
  }

  private presetInUse(presetKey: string, ownerId: string): boolean {
    return Boolean(
      this.handle.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.presetKey, presetKey), eq(agents.ownerUserId, ownerId)))
        .get(),
    );
  }

  update(id: string, input: UpdateAgentInput): AgentView {
    const current = this.requireRow(id);
    if (current.seedSource === 'seed') {
      throw new AgentRegistryError('VALIDATION_ERROR', '系统预置实例已退役，不能修改');
    }
    if (current.version !== input.version) {
      throw new AgentRegistryError('CONFLICT', '版本冲突，请刷新后重试', {
        expectedVersion: current.version,
      });
    }

    const currentPlatform = resolvePlatformId(current.platformId, current.adapterType);
    const platform = input.platformId ? findAgentPlatform(input.platformId) : undefined;
    if (input.platformId && !platform) {
      throw new AgentRegistryError('VALIDATION_ERROR', `未知平台：${input.platformId}`);
    }
    const switching = Boolean(platform && platform.id !== currentPlatform);
    const effectiveAdapter = switching
      ? (platform!.adapterType ?? 'external')
      : current.adapterType;
    // TAN-11067：切换平台时清除旧 runtime，避免旧接入模式与新 adapterType 冲突。
    const currentConfig = parseJson<Record<string, unknown>>(current.adapterConfig ?? '{}', {});
    const runtime =
      input.adapterConfig !== undefined || !switching
        ? this.validateRuntimeAccess(
            effectiveAdapter,
            input.adapterConfig !== undefined ? input.adapterConfig : currentConfig,
          )
        : undefined;
    // TAN-11032：桥接平台允许没有本机命令（走 Worker MCP）。
    const bridgePlatform =
      (platform ?? (currentPlatform ? findAgentPlatform(currentPlatform) : undefined))
        ?.connection === 'bridge';
    const effectivePlatformId = platform?.id ?? currentPlatform;

    const effectivePlatform =
      platform ?? (currentPlatform ? findAgentPlatform(currentPlatform) : undefined);
    const bridgeEffective =
      effectivePlatform?.id === 'deepseek-superagent' || effectiveAdapter === 'external';
    if (
      input.command !== undefined &&
      !input.command?.trim() &&
      !bridgeEffective &&
      !bridgePlatform &&
      !['external', 'coze', 'superagent'].includes(effectiveAdapter)
    ) {
      throw new AgentRegistryError('VALIDATION_ERROR', '本地 CLI 型 agent 必须提供 command');
    }
    if (
      effectiveAdapter === 'external' &&
      (input.command || input.scope === 'local' || input.deviceId)
    ) {
      throw new AgentRegistryError('VALIDATION_ERROR', '外部 Agent 通过 MCP / HTTP 连接');
    }
    if (bridgeEffective && input.scope === 'local') {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        '桥接平台通过 MCP / HTTP 连接，不能设为 local',
      );
    }
    const labels = input.autoProcessLabels ?? parseJson<string[]>(current.autoProcessLabels, []);
    if ((input.autoProcessMode ?? current.autoProcessMode) === 'labeled' && !labels.length) {
      throw new AgentRegistryError('VALIDATION_ERROR', '请选择至少一个标签');
    }
    // TAN-11031/11032/11038：本机 CLI 与桥接平台都允许绑定团队，但团队必须真实存在，
    // 否则团队 MCP / Honcho / 调度都会指向空目标。
    if (
      input.teamId &&
      !this.handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(input.teamId)
    ) {
      throw new AgentRegistryError('VALIDATION_ERROR', '请选择已存在的团队');
    }

    const patch: Record<string, unknown> = {};
    if (input.platformConfig !== undefined || switching) {
      patch['platformConfig'] = this.encodePlatformConfig(effectivePlatformId, input.platformConfig);
    }
    if (switching) {
      // TAN-11024：切换平台时清理上一平台专属字段，避免残留 command/env/团队造成错连。
      const bridge = platform!.connection === 'bridge';
      const teamId = input.teamId !== undefined ? input.teamId : current.teamId;
      if (bridge && !teamId) {
        throw new AgentRegistryError(
          'VALIDATION_ERROR',
          '该平台需要通过团队 MCP / HTTP 桥接，请选择团队',
        );
      }
      patch['platformId'] = platform!.id;
      patch['adapterType'] = effectiveAdapter;
      patch['connectionState'] = bridge ? 'unverified' : 'unknown';
      patch['command'] = input.command?.trim() || platform!.command;
      patch['args'] = JSON.stringify(input.args ?? platform!.args);
      patch['detectArgs'] = JSON.stringify(
        platform!.detectArgs.length ? platform!.detectArgs : platform!.command ? ['--version'] : [],
      );
      patch['availableModels'] = JSON.stringify(platform!.models);
      patch['env'] = '{}';
      patch['cwd'] = null;
      patch['deviceId'] = null;
      patch['modelRef'] = null;
      patch['scope'] = bridge ? 'remote' : 'local';
      patch['teamId'] = teamId;
    } else if (platform && !currentPlatform) {
      // 旧实例第一次显式选择平台：只记平台，不覆盖用户已有配置。
      patch['platformId'] = platform.id;
      patch['connectionState'] =
        platform.connection === 'bridge' ? 'unverified' : (current.connectionState ?? 'unknown');
    }

    if (input.name !== undefined) patch['name'] = input.name;
    if (input.description !== undefined) patch['description'] = input.description;
    if (input.command !== undefined) patch['command'] = input.command;
    if (input.args !== undefined) patch['args'] = JSON.stringify(input.args);
    if (input.detectArgs !== undefined) patch['detectArgs'] = JSON.stringify(input.detectArgs);
    if (input.env !== undefined) patch['env'] = JSON.stringify(input.env);
    if (input.cwd !== undefined) patch['cwd'] = input.cwd;
    if (input.deviceId !== undefined) patch['deviceId'] = input.deviceId;
    if (input.scope !== undefined) patch['scope'] = input.scope;
    if (input.teamId !== undefined && !switching) patch['teamId'] = input.teamId;
    if (input.models !== undefined) patch['availableModels'] = JSON.stringify(input.models);
    if (input.enabled !== undefined) patch['enabled'] = input.enabled;
    if (input.maxConcurrentRuns !== undefined) {
      patch['unlimitedConcurrency'] = input.maxConcurrentRuns === null;
      if (input.maxConcurrentRuns !== null) patch['maxConcurrentRuns'] = input.maxConcurrentRuns;
    }
    if (input.modelRef !== undefined) patch['modelRef'] = input.modelRef;
    if (input.autoProcessMode !== undefined) patch['autoProcessMode'] = input.autoProcessMode;
    if (input.autoProcessLabels !== undefined)
      patch['autoProcessLabels'] = JSON.stringify(input.autoProcessLabels);

    // TAN-11033/11067：扣子配置与 runtime 段在同一 JSON 列中合并，避免互相覆盖。
    if (
      input.adapterConfig !== undefined ||
      (effectiveAdapter === 'coze' && (switching || input.teamId !== undefined)) ||
      (switching && currentConfig['runtime'] !== undefined)
    ) {
      const teamId = (patch['teamId'] as string | null | undefined) ?? current.teamId ?? null;
      const merged: Record<string, unknown> = {
        ...currentConfig,
        ...(input.adapterConfig ?? {}),
      };
      if (switching && !runtime) delete merged['runtime'];
      const payload = this.cozeConfigPayload(
        effectiveAdapter,
        { adapterConfig: merged },
        teamId,
        currentPlatform === 'coze' || platform?.id === 'coze',
      );
      let config = payload ? parseJson<Record<string, unknown>>(payload, {}) : merged;
      if (runtime) config = withRuntimeAccess(config, runtime);
      patch['adapterConfig'] = JSON.stringify(config);
      if (effectiveAdapter === 'coze' && !teamId) {
        throw new AgentRegistryError('VALIDATION_ERROR', '扣子 Agent 必须绑定团队');
      }
    }

    if (Object.keys(patch).length === 0) return toAgentView(current);
    this.handle.sqlite.transaction(() => {
      const result = this.handle.db
        .update(agents)
        .set({ ...patch, version: current.version + 1, updatedAt: new Date().toISOString() })
        .where(and(eq(agents.id, id), eq(agents.version, input.version)))
        .run();
      if (result.changes === 0) {
        throw new AgentRegistryError('CONFLICT', '版本冲突，请刷新后重试', {
          expectedVersion: current.version,
        });
      }
      if (input.teamId !== undefined && (!current.teamId || !input.teamId || current.teamId === input.teamId)) bindRegisteredAgent(this.handle, id);
    })();
    notifyAgentChanged(id);
    return this.get(id);
  }

  setEnabled(id: string, enabled: boolean): AgentView {
    const current = this.requireRow(id);
    if (current.seedSource === 'seed') {
      throw new AgentRegistryError('VALIDATION_ERROR', '系统预置实例已退役，不能重新启用');
    }
    this.handle.db
      .update(agents)
      .set({ enabled, version: current.version + 1, updatedAt: new Date().toISOString() })
      .where(eq(agents.id, id))
      .run();
    notifyAgentChanged(id);
    return this.get(id);
  }

  clone(id: string, name?: string, ownerId = 'local-user'): AgentView {
    const source = this.requireRow(id);
    if (source.seedSource === 'seed') {
      throw new AgentRegistryError('VALIDATION_ERROR', '系统预置实例已退役，不能克隆');
    }
    const clonedPlatform = resolvePlatformId(source.platformId, source.adapterType);
    return this.create({
      name: name ?? `${source.name} 副本`,
      ...(clonedPlatform ? { platformId: clonedPlatform as CreateAgentInput['platformId'] } : {}),
      adapterType: source.adapterType as CreateAgentInput['adapterType'],
      ...(source.command ? { command: source.command } : {}),
      args: parseJson<string[]>(source.args, []),
      detectArgs: parseJson<string[]>(source.detectArgs, ['--version']),
      env: parseJson<Record<string, string>>(source.env, {}),
      ...(source.cwd ? { cwd: source.cwd } : {}),
      ...(source.deviceId ? { deviceId: source.deviceId } : {}),
      scope: source.scope as CreateAgentInput['scope'],
      autoProcessMode: 'off',
      ...(source.adapterType === 'external' && source.teamId ? { teamId: source.teamId } : {}),
      models: parseJson<string[]>(source.availableModels, []),
      maxConcurrentRuns: source.unlimitedConcurrency ? null : source.maxConcurrentRuns,
      ...(source.modelRef ? { modelRef: source.modelRef } : {}),
      ...(source.description ? { description: source.description } : {}),
    }, ownerId);
  }

  /** 删除保护：有活跃 run 时 409；不删任何数据。 */
  remove(id: string): void {
    const row = this.requireRow(id);
    // TAN-10996：退役种子的运行历史必须保留；删除会 CASCADE 掉 runs。
    if (row.seedSource === 'seed') {
      throw new AgentRegistryError('CONFLICT', '系统预置实例已退役，历史记录不可删除');
    }
    const active = this.handle.db
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(and(eq(runs.agentId, id), inArray(runs.status, [...ACTIVE_RUN_STATUSES])))
      .all();
    if (active.length > 0) {
      throw new AgentRegistryError('CONFLICT', '该 agent 仍有活跃 run，请先取消或迁移', {
        activeRuns: active,
      });
    }
    this.handle.db.delete(agents).where(eq(agents.id, id)).run();
    notifyAgentChanged(id);
  }

  /**
   * TAN-11024：四项能力状态。每项都来自本地真实事实：
   * worker key 表、Honcho 配置、dispatcher 自动处理模式、适配器/探测健康度。
   */
  capabilities(id: string): AgentCapabilitiesView {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const platformId = view.platformId;
    const platform = platformId ? findAgentPlatform(platformId) : undefined;
    const bridge = platform?.connection === 'bridge' || row.adapterType === 'external';
    const items: AgentCapabilityItem[] = [];

    const hasWorkerKey = bridge
      ? Boolean(
          this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
        )
      : false;
    // 真实证据：Worker 通过 /api/agent-worker/* 领取/心跳/回报时会写入最近心跳。
    const heartbeat = row.lastHeartbeatAt ? Date.parse(row.lastHeartbeatAt) : Number.NaN;
    const workerVerified =
      hasWorkerKey && Number.isFinite(heartbeat) && Date.now() - heartbeat < 15 * 60_000;
    items.push(
      bridge
        ? hasWorkerKey
          ? workerVerified
            ? {
                key: 'mcp',
                state: 'ready',
                ready: true,
                detail: `Worker MCP 已实连验证 · 最近心跳 ${row.lastHeartbeatAt}`,
              }
            : {
                key: 'mcp',
                state: 'configured',
                ready: false,
                detail: 'Worker MCP 密钥已生成，但 15 分钟内无实连心跳；请用实际入口验证工具发现',
              }
          : { key: 'mcp', state: 'unavailable', ready: false, detail: '尚未生成 Worker MCP 密钥' }
        : {
            key: 'mcp',
            state: 'partial',
            ready: false,
            detail: '本机 CLI 通过本地执行，MCP 需外部客户端通道',
          },
    );

    const honchoConfigured = row.teamId
      ? this.memoryConfigured(row.teamId)
      : false;
    // Honcho 只有配置校验（API Key/Base URL），没有实连证据时不能声称就绪。
    items.push(
      !row.teamId
        ? {
            key: 'honcho',
            state: 'unavailable',
            ready: false,
            detail: '未绑定团队，团队记忆不可用',
          }
        : honchoConfigured
          ? {
              key: 'honcho',
              state: 'configured',
              ready: false,
              detail: 'Honcho 凭据与地址已配置，尚未通过团队记忆搜索验证连通',
            }
          : {
              key: 'honcho',
              state: 'unavailable',
              ready: false,
              detail: 'Honcho 未配置（DAEX_HONCHO_API_KEY / BASE_URL）',
            },
    );

    // 自动处理模式只是配置；调度循环开启且该 Agent 有成功运行记录才算已验证。
    const dispatchConfigured = row.autoProcessMode !== 'off';
    const dispatchLoopEnabled = process.env['DAEX_DISPATCH_LOOP'] === '1';
    const dispatchSucceeded = Boolean(
      this.handle.sqlite
        .prepare(
          "SELECT 1 FROM runs WHERE agent_id = ? AND status IN ('succeeded', 'done') LIMIT 1",
        )
        .get(id),
    );
    items.push(
      dispatchConfigured
        ? dispatchLoopEnabled && dispatchSucceeded
          ? {
              key: 'dispatcher',
              state: 'ready',
              ready: true,
              detail: `自动处理模式 ${row.autoProcessMode} · 调度循环开启且已有成功运行`,
            }
          : {
              key: 'dispatcher',
              state: 'configured',
              ready: false,
              detail: `自动处理模式 ${row.autoProcessMode} 已配置，但${dispatchLoopEnabled ? '尚无成功运行记录' : '调度循环未开启（DAEX_DISPATCH_LOOP）'}`,
            }
        : { key: 'dispatcher', state: 'unavailable', ready: false, detail: '自动处理模式已关闭' },
    );

    const adapterImplemented = platform
      ? platform.adapterImplemented
      : Boolean(findPreset(row.adapterType));
    const health = row.health ?? 'unknown';
    items.push(
      !adapterImplemented
        ? {
            key: 'executor',
            state: 'unavailable',
            ready: false,
            detail: platform?.reason ?? '未找到该平台的适配器实现',
          }
        : health === 'connected'
          ? { key: 'executor', state: 'ready', ready: true, detail: '本机命令探测通过' }
          : health === 'unknown'
            ? { key: 'executor', state: 'partial', ready: false, detail: '尚未探测本机命令' }
            : {
                key: 'executor',
                state: 'unavailable',
                ready: false,
                detail: row.healthDetail ?? `探测状态：${health}`,
              },
    );

    this.handle.db
      .update(agents)
      .set({ capabilitiesSnapshot: JSON.stringify(items) })
      .where(eq(agents.id, id))
      .run();

    return {
      agentId: id,
      platformId,
      legacy: platformId === null,
      // TAN-11067：运行接入模式与 MCP 工具通道分开呈现；ACP/Worker 不再被混成 bridge。
      connection: (() => {
        try {
          const access = resolveAgentAccess(row.adapterType, row.adapterConfig);
          if (access.accessMode === 'acp') return 'acp';
          if (access.accessMode === 'authorized-worker') return 'worker';
        } catch {
          // 历史脏配置不阻塞能力页：按既有平台展示，执行侧仍会拒绝非法配置。
        }
        return platform?.connection ?? 'legacy';
      })(),
      restriction: platform?.reason ?? null,
      items,
      observedAt: new Date().toISOString(),
    };
  }

  /** TAN-11194：获取单个智能体的 6 维分层健康矩阵。 */
  healthMatrix(id: string): AgentHealthMatrix {
    this.requireRow(id);
    return new AgentStatusService(this.handle, { checkLocalCli: true, capabilities: this.deps.capabilities }).healthMatrix(id);
  }

  /** TAN-11194：获取所有智能体的 6 维分层健康矩阵。 */
  healthMatrices(): AgentHealthMatrix[] {
    return new AgentStatusService(this.handle, { checkLocalCli: true, capabilities: this.deps.capabilities }).healthMatrices();
  }

  /**
   * TAN-11194：执行 6 维分层健康体检（不凭单一 CLI 登录标绿）。
   * 依次探测 CLI 安装/登录态，并复用 MCP/Honcho/会话连接证据返回最新 6 维矩阵。
   */
  async healthCheck(id: string, _options?: { fix?: HealthDimensionKey }): Promise<AgentHealthMatrix> {
    const row = this.requireRow(id);
    if (
      row.enabled && row.scope === 'local' && row.adapterType !== 'external' &&
      !row.deviceId &&
      (row.command?.trim() || row.adapterType === 'workbuddy' || row.adapterType === 'superagent')
    ) {
      await this.probe(id, true);
    }
    return this.healthMatrix(id);
  }

  /**
   * TAN-11031：Codex 平台档案。
   * 只汇总本机/本库的真实状态：注册表 args、安装版本、团队、Honcho 配置、Worker 密钥。
   */
  codexProfile(id: string, origin: string): CodexAgentProfile {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const honchoConfigured = view.teamId
      ? this.memoryConfigured(view.teamId)
      : false;
    const workerKeyPresent = Boolean(
      this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
    );
    return buildCodexProfile({ agent: view, origin, honchoConfigured, workerKeyPresent });
  }

  /**
   * TAN-11036：DSH 平台档案。只读真实配置，不写探测结果：
   * 启动参数来自 core 契约，MCP patch 由原生插件字段生成，团队/Honcho/调度来自本地事实。
   */
  dshProfile(id: string, origin: string): DshAgentProfile {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const honchoConfigured = view.teamId
      ? this.memoryConfigured(view.teamId)
      : false;
    const workerKeyPresent = Boolean(
      this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
    );
    return buildDshProfile({ agent: view, origin, honchoConfigured, workerKeyPresent });
  }

  /**
   * TAN-11035：反重力平台档案。
   * 汇总注册表 args、平台版本、MCP 配置文件、团队/Honcho/Worker 密钥等真实状态。
   */
  antigravityProfile(id: string, origin: string): AntigravityAgentProfile {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const honchoConfigured = view.teamId
      ? this.memoryConfigured(view.teamId)
      : false;
    const workerKeyPresent = Boolean(
      this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
    );
    return buildAntigravityProfile({ agent: view, origin, honchoConfigured, workerKeyPresent });
  }

  /**
   * TAN-11033：扣子平台档案。
   *
   * 只汇总本库真实状态：adapter_config、密钥保险库 label、Worker 密钥、Honcho 配置、
   * 团队调度配置。没有证据的能力一律 blocked/unsupported，由前端原样展示。
   */
  cozeProfile(id: string, origin: string): CozeAgentProfile {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const keyRows = this.cozeKeyRows();
    let schedule: CozeScheduleSnapshot | null = null;
    try {
      const found = this.handle.sqlite
        .prepare(
          `SELECT id, scope, ref_id AS refId, frequency_seconds AS frequencySeconds, paused,
                  next_run_at AS nextRunAt
             FROM schedule_configs WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(id) as
        | {
            id: string;
            scope: 'team' | 'project';
            refId: string;
            frequencySeconds: number;
            paused: number;
            nextRunAt: string | null;
          }
        | undefined;
      if (found) {
        schedule = {
          id: found.id,
          scope: found.scope,
          refId: found.refId,
          frequencySeconds: found.frequencySeconds,
          paused: Boolean(found.paused),
          nextRunAt: found.nextRunAt,
        };
      }
    } catch {
      // schedule_configs 尚未迁移时按「未配置调度」处理。
      schedule = null;
    }
    const honchoConfigured = view.teamId
      ? this.memoryConfigured(view.teamId)
      : false;
    const workerKeyPresent = Boolean(
      this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
    );
    return buildCozeProfile({
      agent: view,
      origin,
      cozeToken: { configured: keyRows.length > 0, labels: keyRows.map((item) => item.label) },
      honchoConfigured,
      workerKeyPresent,
      schedule,
    });
  }

  /**
   * TAN-11033：真实调用扣子 OpenAPI 验证连接与工具绑定。
   *
   * - 令牌只从密钥保险库解密，不落日志、不回显；
   * - `smoke=true` 才发起真实对话（计入扣子用量）；
   * - 结果写回 health/healthDetail/installedVersion/connectionState，作为后续判断依据。
   */
  async cozeVerify(
    id: string,
    options: { smoke?: boolean; prompt?: string; timeoutMs?: number } = {},
  ): Promise<CozeVerifyView> {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    if (view.adapterType !== 'coze') {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        '该 Agent 不是扣子平台实例，无法执行 coze-verify',
      );
    }
    const { config, issues } = parseCozeAdapterConfig(view.adapterConfig);
    if (issues.length > 0) {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        `扣子配置不完整：${issues.map((issue) => issue.message).join('；')}`,
        { issues },
      );
    }
    const key = this.pickCozeKey(id);
    let token: string | null = null;
    if (key && this.deps.vault) {
      try {
        token = this.deps.vault().resolve(key.id);
      } catch {
        token = null;
      }
    }
    const result = await runCozeVerify({
      agentId: id,
      platformId: view.platformId,
      config,
      token,
      cozeTokenLabels: this.cozeKeyRows().map((item) => item.label),
      ...(options.smoke ? { smoke: true } : {}),
      ...(options.prompt ? { prompt: options.prompt } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(this.deps.cozeFetch ? { fetchImpl: this.deps.cozeFetch } : {}),
    });

    const health =
      result.probe.status === 'ok'
        ? 'connected'
        : result.probe.status === 'unauthenticated'
          ? 'unauthenticated'
          : result.probe.status === 'unreachable'
            ? 'error'
            : 'error';
    this.handle.db
      .update(agents)
      .set({
        health,
        healthDetail: result.evidence[0] ?? result.probe.detail,
        installedVersion: result.probe.bot?.version ?? row.installedVersion,
        connectionState: result.probe.status === 'ok' ? 'connected' : 'unverified',
        lastHeartbeatAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(agents.id, id))
      .run();

    return result;
  }

  /**
   * TAN-11038：SuperAgent 平台档案。state 由管理 API 实时探测，能力前置条件来自本库真实状态。
   */
  async superagentProfile(id: string, origin: string): Promise<SuperAgentAgentProfile> {
    const row = this.requireRow(id);
    const view = toAgentView(row);
    const honchoConfigured = view.teamId
      ? this.memoryConfigured(view.teamId)
      : false;
    const workerKeyPresent = Boolean(
      this.handle.sqlite.prepare('SELECT 1 FROM agent_worker_keys WHERE agent_id = ?').get(id),
    );
    let probe: Awaited<ReturnType<SuperAgentAdapter['probe']>> | undefined;
    if (row.adapterType === 'superagent') {
      probe = await SuperAgentAdapter.fromArgs(parseJson<string[]>(row.args, [])).probe();
    }
    return buildSuperAgentProfile({
      agent: view,
      origin,
      honchoConfigured,
      workerKeyPresent,
      probe,
    });
  }

  /** 探测单个 agent 并写回 health/version/lastHeartbeatAt。 */ async probe(
    id: string, force = false,
  ): Promise<AgentView> {
    const row = this.requireRow(id);
    if (row.adapterType === 'dsh' && (row.scope !== 'local' || row.deviceId)) {
      throw new AgentRegistryError('VALIDATION_ERROR', '此 DSH 的运行状态由远程设备上报，请在设备上检查连接');
    }
    if (row.adapterType === 'superagent') {
      const result = await SuperAgentAdapter.fromArgs(parseJson<string[]>(row.args, [])).probe();
      const health = result.status === 'ready' ? 'connected' : 'error';
      this.handle.db
        .update(agents)
        .set({
          health,
          healthDetail: result.detail,
          installedVersion: result.version,
          lastHeartbeatAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(agents.id, id), eq(agents.version, row.version)))
        .run();
      return { ...this.get(id), health, healthDetail: result.detail };
    }
    if (row.adapterType === 'workbuddy' && row.scope === 'local' && !row.deviceId && !row.command?.trim() && this.deps.workBuddyLogin) {
      const state = await this.deps.workBuddyLogin.status(force);
      const health = state === 'signed-in' ? 'connected' : state === 'missing' ? 'missing'
        : state === 'manual' || state === 'signed-out' ? 'unauthenticated' : 'error';
      const healthDetail = health === 'connected' ? 'WorkBuddy CLI 已登录，会话创建和续接检测通过'
        : health === 'missing' ? '请安装 WorkBuddy 官方 CLI'
        : health === 'unauthenticated' ? '请在 WorkBuddy CLI 中完成登录'
        : state === 'session-failed' ? '已登录，但 CLI 会话创建或续接失败，请重新授权后检查连接'
        : 'WorkBuddy CLI 暂不可用，请检查安装和网络';
      const now = new Date().toISOString();
      this.handle.db.update(agents).set({ health, healthDetail, updatedAt: now,
        connectionState: health === 'connected' ? 'connected' : 'unverified',
        lastHeartbeatAt: health === 'connected' ? now : null,
      }).where(and(eq(agents.id, id), eq(agents.version, row.version))).run();
      return this.get(id);
    }
    const command = row.command?.trim();
    if (!command) {
      throw new AgentRegistryError(
        'VALIDATION_ERROR',
        '该 agent 没有可探测的 command（HTTP 型请用 probe API）',
      );
    }
    // 只执行 probe 专用参数：运行时 args 可能长跑或产生副作用，绝不能拿来探测。
    const detectArgs = parseJson<string[]>(row.detectArgs, ['--version']);
    const result = row.adapterType === 'dsh'
      ? await this.detectDsh({
          command, args: parseJson<string[]>(row.args, []), detectArgs,
        }, parseJson<Record<string, string>>(row.env, {}))
      : row.platformId === 'grok' && !this.deps.detect
        ? await this.detectGrok(command, detectArgs, parseJson<Record<string, string>>(row.env, {}))
        : row.platformId === 'trae'
          ? await this.detectTrae(command, detectArgs, parseJson<Record<string, string>>(row.env, {}))
        : row.adapterType === 'claude' && !this.deps.detect
        ? await detectClaudeCli({ command, env: { ...process.env, ...parseJson<Record<string, string>>(row.env, {}) } })
        : await this.detect(command, detectArgs.length > 0 ? detectArgs : ['--version']);
    this.handle.db
      .update(agents)
      .set({
        health: result.status,
        healthDetail: result.detail,
        installedVersion: result.version,
        lastHeartbeatAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(agents.id, id), eq(agents.version, row.version)))
      .run();
    return { ...this.get(id), health: result.status, healthDetail: result.detail };
  }

  private async detectGrok(command: string, args: string[], overrides?: Record<string, string>): Promise<DetectResult> {
    const env = { ...process.env, ...overrides };
    const started = Date.now();
    const result = await this.detect(resolveGrokExecutable(command, env) ?? command, args.length ? args : ['--version'], env);
    if (result.status !== 'connected' || !result.path) return result;
    const auth = await new AcpAdapter({
      id: 'grok-probe', name: 'Grok', command: result.path, args: findAgentPlatform('grok')?.args,
      authentication: 'grok', env: overrides, timeoutMs: 8_000,
    }).probeAuthentication();
    const authenticated = auth.exitCode === 0;
    const needsLogin = auth.errorCode === 'AUTH_REQUIRED';
    return {
      ...result,
      status: authenticated ? 'connected' : needsLogin ? 'unauthenticated' : 'error',
      detail: authenticated ? 'Grok Build 已授权' : needsLogin ? 'Grok Build 已安装，请完成 grok login 授权' : 'Grok Build 认证探测失败，请检查 CLI 和网络',
      durationMs: Date.now() - started,
    };
  }

  /**
   * TAN-11241：TRAE CLI 探测。
   * `--version` 只证明安装；登录态以独立的 `traecli login status` 为准
   * （TRAE IDE 的登录与 CLI 不共享）。分类：connected / unauthenticated / missing。
   */
  private async detectTrae(
    command: string,
    args: string[],
    overrides?: Record<string, string>,
  ): Promise<DetectResult> {
    const env = { ...process.env, ...overrides };
    const started = Date.now();
    const explicit = command.trim();
    const resolved = resolveTraeExecutable(explicit, env);
    let executable: string;
    if (resolved) {
      executable = resolved;
    } else if (this.deps.detect) {
      // 测试注入 detect 时允许使用虚拟命令名，不依赖本机真实文件。
      executable = explicit;
    } else {
      return {
        status: 'missing',
        path: null,
        version: null,
        detail: '未找到 traecli（TRAE CLI 2.0）。请安装并确保在 PATH 中，或设置 TRAECLI_BIN / TRAECLI_INSTALL_DIR',
        durationMs: Date.now() - started,
      };
    }
    const versionResult = await this.detect(executable, args.length ? args : ['--version'], env);
    if (versionResult.status !== 'connected') return versionResult;
    const version = parseTraeVersion(versionResult.version ?? '') ?? versionResult.version;
    const login = await this.detect(executable, ['login', 'status'], env);
    const loginText = `${login.detail ?? ''}\n${login.version ?? ''}`;
    const signedIn = login.status === 'connected' && !isTraeLoggedOutText(loginText);
    return {
      ...versionResult,
      version,
      status: signedIn ? 'connected' : 'unauthenticated',
      detail: signedIn
        ? 'Trae CLI 已安装并已登录'
        : 'traecli 已安装但未登录：请在终端运行 traecli login 完成登录（自动化可用 traecli login --with-trae-pat）',
      durationMs: Date.now() - started,
    };
  }

  private async detectDsh(
    configured: Parameters<typeof dshLauncherCandidates>[0],
    overrides?: NodeJS.ProcessEnv,
  ): Promise<DetectResult> {
    const env = dshProbeEnv(overrides);
    if (this.deps.detect) {
      const { candidates, command, detectArgs } = dshLauncherCandidates(configured, env);
      return this.detect(candidates[0] ?? command, detectArgs?.length ? detectArgs : ['--version'], env);
    }
    const { binary, candidates, detectArgs } = resolveLocalDsh(configured, env, { force: true });
    if (binary) return this.detect(binary, detectArgs?.length ? detectArgs : ['--version'], env);
    if (candidates.length) {
      // A real DSH can require login even for --version. Only its own
      // diagnostic may set the registered agent's authentication state.
      for (const path of candidates) {
        if (!hasDshCliIdentity(path, env)) continue;
        const result = await this.detect(path, ['--version'], env);
        if (result.status === 'unauthenticated') return result;
      }
      return { status: 'error', path: null, version: null, durationMs: 0,
        detail: '未找到通过版本和身份探测的 DSH CLI' };
    }
    return {
      status: 'missing', path: null, version: null, durationMs: 0,
      detail: '未找到 DSH CLI，请先安装或设置 DAEX_DSH_BIN',
    };
  }

  /** 并行探测全部启用 agent；单个失败不影响其它（每个都有 5s 上限）。 */
  async probeAll(): Promise<AgentView[]> {
    const rows = this.handle.db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.enabled, true))
      .all();
    const results = await Promise.allSettled(rows.map((row) => this.probe(row.id)));
    return results
      .filter(
        (result): result is PromiseFulfilledResult<AgentView> => result.status === 'fulfilled',
      )
      .map((result) => result.value);
  }
}
