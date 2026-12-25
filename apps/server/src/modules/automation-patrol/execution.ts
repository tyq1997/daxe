import { patrolTurnLimit } from './turn-limit.ts';
import { createHash, randomUUID } from 'node:crypto';
import { assertCwdAllowed, resolveAgentAccess } from '@daex/core';
import type { DispatchWorkBuddyInput, NativeChatSettings } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { nativeChatProvider, type AgentRecord } from '../chat/native-sessions.ts';
import { WorkBuddyDesktopChat } from '../chat/workbuddy-desktop.ts';
import { parseJson } from '../agents/view.ts';
import { AgentConnectionService } from '../agent-connections/service.ts';
import { readAgentConnectionModelCatalog } from '../agent-connections/model-catalog.ts';
import { createWorkBuddyGatewayExecutor } from '../runs/workbuddy-gateway.ts';
import { PatrolBlock } from './repository.ts';
import type { ExecutionActivityEvent } from './activity.ts';
import type { SessionProbeState } from './handoff.ts';
import { decideWorkBuddyRoute } from './line-health.ts';
import {
  AccountProfileRuntimeError,
  defaultAccountProfilesRoot,
  resolveAccountProfileRuntime,
} from './account-relay-runtime.ts';
import type { FailureCode, Issue, Runner, Session } from './contracts.ts';

type Agent = AgentRecord & { name: string };
type Turn = {
  runner: Runner; issue: Issue; directory: string; prompt: string; mode: 'work' | 'review' | 'escalate' | 'resolve' | 'plan' | 'draft';
  session?: Session; imagePaths?: string[];
  /** 可选：远端 external 智能体执行代码任务时的 Git 仓库与交付分支元数据。 */
  remoteGit?: { remoteUrl: string; base: string; branch: string };
  paidOnQuota?: boolean;
  /** 免费线路仍在冷却时，直接使用已授权付费版；未授权则阻塞，不产生付费探测。 */
  freeLineAvailable?: boolean;
  freeLineCode?: FailureCode;
  onFailureReceipt?: (receipt: { runner: Runner; error: unknown }) => void;
  onQuotaFallback?: () => void;
  signal: AbortSignal;
  onSession: (session: Session, runner: Runner) => void;
  onStarted: (runner: Runner) => void;
  onDelta?: (text: string) => void;
  onProgress?: (event: { kind: 'tool' | 'text' | 'status' | 'thinking'; detail?: string }) => void;
  /** TAN-11162：接收、首个响应、工具进展与心跳，供卡死识别使用。 */
  onActivity?: (event: ExecutionActivityEvent) => void;
};
const workBuddyEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const workBuddyModel = 'hy4flash';
const freeWorkBuddyModel = 'hy4flash-free';
const isHy4Flash = (model: string) => /^hy4[- ]?flash(?:-free)?$/i.test(model);
const usesWorkBuddyGateway = (agent: Agent) => agent.scope === 'remote' || Boolean(agent.deviceId);
export function isFreeQuotaFailure(reason: string) {
  return /(?:quota[_ ](?:exceeded|exhausted)|insufficient[_ ]quota|(?:免费|模型|今日|当日|本月).{0,24}(?:额度|次数|用量|配额).{0,10}(?:已用完|已耗尽|用尽|不足|达到上限|已达上限)|(?:额度|次数|用量|配额).{0,10}(?:已用完|已耗尽|已达上限)|消耗积分使用该模型)/i.test(reason);
}
export function shouldRetryPaid(input: {
  workBuddy: boolean; paidOnQuota?: boolean; session?: Session; model?: string; aborted: boolean; reason: unknown;
}) {
  return input.workBuddy && input.paidOnQuota === true && Boolean(input.session) &&
    input.model === freeWorkBuddyModel && !input.aborted && isFreeQuotaFailure(String(input.reason));
}
export class ManualArchiveRequired extends PatrolBlock {}

function difficultyFor(turn: Turn) {
  const { issue, mode } = turn;
  if (mode === 'review' || mode === 'escalate' || issue.priority === 'urgent' || issue.priority === 'high' ||
      (issue.description?.length ?? 0) > 2500) return 'high';
  return issue.priority === 'low' ? 'low' : 'medium';
}

function pickModel(settings: NativeChatSettings, turn: Turn) {
  const difficulty = difficultyFor(turn);
  const match = difficulty === 'high' ? /astra/i : difficulty === 'medium' ? /sol/i : /luna/i;
  const suited = settings.models.find(({ id, label }) => match.test(id + ' ' + label));
  const model = turn.runner.model
    ? settings.models.find(({ id }) => id === turn.runner.model)
    : suited ?? settings.models.find(({ id }) => id === (settings.currentModel ?? settings.defaultModel)) ?? settings.models[0];
  if (!model) throw new PatrolBlock(turn.runner.model
    ? `执行模型 ${turn.runner.model} 不在当前会话的可用模型中`
    : '没有找到可用模型', '在智能体中完成账号授权，并检查模型配置。');
  const requestedEffort = turn.runner.effort;
  const desired = requestedEffort ?? difficulty;
  const effort = model.efforts.find(({ id }) => id === desired)?.id;
  if (requestedEffort && !effort) {
    throw new PatrolBlock(`执行模型 ${model.id} 不支持所选的推理档位 ${requestedEffort}`,
      '改用此模型支持的推理档位，再恢复轮巡。');
  }
  const chosenEffort = effort ?? model.defaultEffort ??
    (model.efforts.length ? model.efforts[Math.floor(model.efforts.length / 2)]?.id : undefined);
  // 不写入 undefined 键：Runner 会落库/回读，键存在与否不应改变“同一锁定模型”的语义。
  return { ...turn.runner, model: model.id, ...(chosenEffort ? { effort: chosenEffort } : {}) };
}

interface LiveInstruction {
  key: string;
  sessionId: string;
  signal: AbortSignal;
  send(text: string): Promise<boolean>;
}
const liveInstructions = new WeakMap<DbHandle, Map<string, LiveInstruction>>();

export function instructionFor(db: DbHandle, issueId: string, sessionId?: string) {
  const current = liveInstructions.get(db)?.get(issueId);
  return current && !current.signal.aborted && current.sessionId === sessionId ? current : undefined;
}

export class PatrolExecution {
  private readonly db: DbHandle;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly catalogs = new Map<string, { configuration: string; until: number; request: Promise<NativeChatSettings> }>();
  constructor(db: DbHandle, env: NodeJS.ProcessEnv, options: { now?: () => Date } = {}) {
    this.db = db;
    this.env = env;
    this.now = options.now ?? (() => new Date());
  }

  agent(id: string): Agent | undefined {
    return this.db.sqlite.prepare(`SELECT id, name, platform_id AS platformId, adapter_type AS adapterType, adapter_config AS adapterConfig,
      command, args, cwd, device_id AS deviceId, team_id AS teamId, scope, health, env, enabled, model_ref AS modelRef
      FROM agents WHERE id=? AND coalesce(seed_source, '')!='seed'`).get(id) as Agent | undefined;
  }

  /** 与状态接口同一口径：设备解绑/租约过期即不可派发。 */
  deviceOnline(deviceId: string): boolean {
    const row = this.db.sqlite.prepare(`SELECT d.revoked_at AS revokedAt, l.state AS leaseState, l.expires_at AS expiresAt
      FROM devices d LEFT JOIN device_leases l ON l.device_id = d.id WHERE d.id = ?`).get(deviceId) as
      { revokedAt: string | null; leaseState: string | null; expiresAt: string | null } | undefined;
    return Boolean(row && !row.revokedAt && row.leaseState === 'connected' && row.expiresAt &&
      Date.parse(row.expiresAt) > Date.now());
  }

  async models(agent: Agent): Promise<NativeChatSettings> {
    if (agent.adapterType === 'workbuddy') {
      const efforts = usesWorkBuddyGateway(agent) ? workBuddyEfforts : ['enabled', 'high', 'medium'];
      const options = efforts.map((id) => ({ id, label: id === 'enabled' ? '开启' : id }));
      return { models: [{ id: workBuddyModel, label: 'Hy4 flash 付费版', efforts: options },
        ...(!usesWorkBuddyGateway(agent) ? [{ id: freeWorkBuddyModel, label: 'Hy4 flash 免费版', efforts: options }] : [])],
        defaultModel: workBuddyModel };
    }
    const provider = nativeChatProvider(this.db, agent, this.env, { forceDshProbe: true });
    let live: NativeChatSettings | null = null;
    if (provider?.settingsScope === 'agent' && provider.settings) {
      live = await provider.settings();
    } else if (provider?.modelCatalog) {
      const configuration = JSON.stringify([agent.command, agent.args, agent.cwd, agent.env, agent.adapterConfig]);
      const cached = this.catalogs.get(agent.id);
      if (cached && cached.configuration === configuration && cached.until > Date.now()) {
        live = await cached.request;
      } else {
        const request = provider.modelCatalog();
        this.catalogs.set(agent.id, { configuration, until: Date.now() + 60_000, request });
        try { live = await request; } catch (error) {
          if (this.catalogs.get(agent.id)?.request === request) this.catalogs.delete(agent.id);
          throw error;
        }
      }
    }
    if (live && live.models.length > 0) return live;
    const config = this.db.sqlite.prepare('SELECT available_models AS models FROM agents WHERE id=?')
      .get(agent.id) as { models: string } | undefined;
    const configuredIds = parseJson<unknown>(config?.models ?? '', []);
    const fallbackIds = [agent.modelRef, ...(Array.isArray(configuredIds) ? configuredIds : [])]
      .filter((model): model is string => typeof model === 'string' && Boolean(model.trim()));
    const connections = new AgentConnectionService(this.db).list(agent.id);
    const catalogIds = connections
      .flatMap((row) => readAgentConnectionModelCatalog(this.db, row).models)
      .filter((row) => row.capabilityState === 'configured' || row.capabilityState === 'ready')
      .map((row) => row.configuredAlias ?? row.modelId);
    const merged = [...new Set([...fallbackIds.map((m) => m.trim()), ...catalogIds.map((m) => m.trim()).filter(Boolean)])];
    return {
      models: merged.map((id) => ({ id, label: id, efforts: [] })),
      ...(live?.currentModel ? { currentModel: live.currentModel } : agent.modelRef ? { defaultModel: agent.modelRef } : {}),
    };
  }

  private profileOptions(agent: Agent, accountProfileId?: string) {
    if (!accountProfileId) return {};
    // Antigravity CLI（agy）与桌面端共用系统凭据库（Windows Credential Manager）及真实 USERPROFILE
    // 下的 ~/.gemini/antigravity-cli/brain；与普通会话（chat-accounts.ts）保持一致，绝不把 HOME/USERPROFILE
    // 重定向到空的隔离 profile 目录，否则换号登录后 agy 会报 Please sign in 且无法续跑原会话。
    if (agent.adapterType === 'antigravity') return {};
    try {
      const resolved = resolveAccountProfileRuntime(
        this.db,
        accountProfileId,
        { agentId: agent.id, adapterType: agent.adapterType },
        defaultAccountProfilesRoot(this.db, this.env),
        this.now(),
      );
      return { profile: { env: resolved.env, home: resolved.launchHome } };
    } catch (error) {
      if (error instanceof AccountProfileRuntimeError) {
        throw new PatrolBlock(error.message, '检查账号 Profile 的状态、归属与隔离目录后恢复轮巡。');
      }
      throw error;
    }
  }

  private provider(agent: Agent, directory: string, accountProfileId?: string) {
    const access = resolveAgentAccess(agent.adapterType, parseJson(agent.adapterConfig, {}));
    assertCwdAllowed(directory, access.allowedDirs ?? []);
    return nativeChatProvider(
      this.db,
      { ...agent, cwd: directory },
      this.env,
      { cwd: directory, ...this.profileOptions(agent, accountProfileId) },
    );
  }

  private markLocalWorkBuddyConnected(agentId: string) {
    const now = new Date().toISOString();
    this.db.sqlite.prepare(
      "UPDATE agents SET health = 'connected', health_detail = NULL, last_heartbeat_at = ?, updated_at = ? WHERE id = ?",
    ).run(now, now, agentId);
    this.db.sqlite.prepare(
      "UPDATE agent_connections SET state = 'connected', updated_at = ? WHERE agent_id = ?",
    ).run(now, agentId);
  }

  async verifyLocalWorkBuddy(agent: Agent, signal: AbortSignal) {
    if (agent.adapterType !== 'workbuddy' || usesWorkBuddyGateway(agent)) return false;
    const provider = nativeChatProvider(this.db, agent, this.env);
    if (!(provider instanceof WorkBuddyDesktopChat) || !await provider.verifyCliLogin(signal)) {
      throw new PatrolBlock('WorkBuddy 本机 CLI 尚未登录', '在 Daxe 的智能体页连接 WorkBuddy CLI 后重试。');
    }
    this.markLocalWorkBuddyConnected(agent.id);
    return true;
  }

  async list(agent: Agent) {
    const provider = nativeChatProvider(this.db, agent, this.env);
    if (!provider) throw new PatrolBlock('智能体会话接口不可用', '确认账号、网关和本机执行方式已授权。');
    return provider.list(true);
  }

  async workbenchReplies(agentId: string, sessionId: string, profileId?: string) {
    const agent = this.agent(agentId);
    if (!agent?.enabled) return [];
    const provider = nativeChatProvider(this.db, agent, this.env, this.profileOptions(agent, profileId));
    if (!provider) return [];
    const snapshot = await provider.read(sessionId);
    if (snapshot.session.id !== sessionId) return [];
    return snapshot.messages.filter(m => m.role === 'assistant' && m.content.trim()).slice(-12)
      .map(m => ({ at: m.createdAt, text: m.content, status: m.status }));
  }

  async sessionBusy(agent: Agent, sessionId: string, accountProfileId?: string, directory?: string): Promise<boolean | undefined> {
    const provider = directory && agent.adapterType !== 'workbuddy'
      ? this.provider(agent, directory, accountProfileId)
      : nativeChatProvider(this.db, agent, this.env, this.profileOptions(agent, accountProfileId));
    return provider ? (await provider.read(sessionId)).busy : undefined;
  }

  /** 读取忙碌状态和最后一条消息时间，用来识别“只有心跳、没有新消息”的假活跃。 */
  async sessionActivity(agent: Agent, sessionId: string, accountProfileId?: string, directory?: string): Promise<SessionProbeState | undefined> {
    const provider = directory && agent.adapterType !== 'workbuddy'
      ? this.provider(agent, directory, accountProfileId)
      : nativeChatProvider(this.db, agent, this.env, this.profileOptions(agent, accountProfileId));
    if (!provider) return undefined;
    const snapshot = await provider.read(sessionId);
    const replies = snapshot.messages.filter(({ role, content }) => role === 'assistant' && content.trim());
    const lastMessage = replies.at(-1);
    let lastMessageAt = lastMessage?.createdAt;
    let lastMessageKey = lastMessage
      ? `${replies.length}:${createHash('sha256').update(lastMessage.content).digest('hex')}`
      : undefined;
    // Renewals prove ownership, not progress. Only a new progress sequence
    // should advance the watchdog after a restart.
    if (agent.adapterType === 'external' && snapshot.busy) {
      try {
        const runningOutbox = this.db.sqlite.prepare(
          `SELECT id, updated_at AS updatedAt, progress_seq AS progressSeq FROM remote_chat_outbox
           WHERE agent_id = ? AND session_id = ? AND status = 'running'
           ORDER BY updated_at DESC LIMIT 1`,
        ).get(agent.id, sessionId) as { id: string; updatedAt: string; progressSeq?: number } | undefined;
        if (runningOutbox?.updatedAt && (!lastMessageAt || runningOutbox.updatedAt > lastMessageAt)) {
          lastMessageAt = (runningOutbox.progressSeq ?? 0) > 0 ? runningOutbox.updatedAt : undefined;
          lastMessageKey = `remote-outbox:${runningOutbox.id}:${runningOutbox.progressSeq ?? 0}`;
        }
      } catch { /* table may not exist yet in minimal test DBs */ }
    }
    return {
      busy: snapshot.busy,
      messages: snapshot.messages.length,
      ...(lastMessageAt ? {
        lastMessageAt,
        ...(lastMessageKey ? { lastMessageKey } : {}),
      } : {}),
    };
  }

  async turn(turn: Turn): Promise<{ session: Session; output: string; runner: Runner }> {
    const agent = this.agent(turn.runner.agentId);
    if (!agent?.enabled) throw new PatrolBlock('智能体已停用或不存在', '选择可用的智能体后恢复。');
    if (agent.deviceId && !this.deviceOnline(agent.deviceId)) {
      throw new PatrolBlock('执行设备离线，无法派发', '在设备页确认电脑重新上线，或改派到本机智能体后恢复轮巡。',
        { failureCode: 'session-interrupted' });
    }
    if (turn.session && turn.session.agentId !== agent.id) throw new Error('会话与智能体不一致');
    if (agent.adapterType === 'workbuddy' && usesWorkBuddyGateway(agent)) {
      const access = resolveAgentAccess(agent.adapterType, parseJson(agent.adapterConfig, {}));
      assertCwdAllowed(turn.directory, access.allowedDirs ?? []);
      return this.workbuddy(agent, turn);
    }
    const provider = agent.adapterType === 'workbuddy'
      ? nativeChatProvider(this.db, agent, this.env)
      : this.provider(agent, turn.directory, turn.runner.accountProfileId);
    if (!provider) throw new PatrolBlock('这个智能体未接入可执行的会话接口', '检查本机 CLI、网关授权以及智能体连接状态。');
    if (turn.session) {
      const snapshot = await provider.read(turn.session.id);
      if (snapshot.busy) throw new PatrolBlock('原会话仍在运行', '等待当前回合结束。');
      if (agent.adapterType === 'workbuddy' && snapshot.session.cwd !== turn.session.directory) {
        throw new PatrolBlock('WorkBuddy 原会话目录不匹配', '核对事项的隔离目录和原会话绑定。');
      }
    }
    if (agent.adapterType === 'workbuddy' && (!(provider instanceof WorkBuddyDesktopChat) || !provider.cliAvailable)) {
      throw new PatrolBlock('WorkBuddy 本机 CLI 不可用', '在智能体设置中安装并登录 WorkBuddy CLI 后恢复轮巡。');
    }
    const workBuddy = provider instanceof WorkBuddyDesktopChat ? provider : undefined;
    const requestedWorkBuddyModel = turn.runner.model ?? workBuddyModel;
    if (workBuddy && turn.mode === 'work' && !turn.session && !isHy4Flash(requestedWorkBuddyModel)) {
      throw new PatrolBlock('常规 WorkBuddy 派单需要 Hy4 flash', '将派单模型设为 Hy4 flash。');
    }
    if (turn.imagePaths?.length && agent.adapterType !== 'codex') {
      throw new PatrolBlock('当前智能体的会话接口无法接收图片', '可以附上文字说明，或改用支持图片的派单智能体。');
    }
    const shouldPrepareSession = !turn.session && agent.adapterType !== 'codex';
    const prepared = !shouldPrepareSession ? undefined : workBuddy
      ? await workBuddy.preparePatrolSession(turn.directory, turn.signal)
      : await provider.prepareNewSession?.();
    let session = turn.session ?? (prepared ? { id: prepared.session.id, agentId: agent.id, directory: turn.directory } : undefined);
    let settings = prepared?.settings ?? await provider.settings?.(session?.id);
    if (!settings) throw new PatrolBlock('无法读取模型与推理档位', '检查智能体运行方式和模型授权。');
    if (agent.adapterType === 'dsh' && session && provider.settings && turn.runner.model && settings.currentModel !== turn.runner.model) {
      settings = await provider.settings(session.id, turn.runner.model);
    }
    let runner = workBuddy ? turn.runner : pickModel(settings, turn);
    const retryPaid = (error: unknown) => {
      // TAN-11159 把此判断抽成可单独测试的 shouldRetryPaid；这里只保留一处判断，
      // 避免与 R10 的 decideWorkBuddyQuotaFallback 形成两份互相独立的口径。
      if (!shouldRetryPaid({ workBuddy: Boolean(workBuddy), paidOnQuota: turn.paidOnQuota, session,
        model: runner.model, aborted: turn.signal.aborted, reason: error })) throw error;
      turn.onQuotaFallback?.();
      return this.turn({ ...turn, session, paidOnQuota: false, runner: { ...turn.runner, model: workBuddyModel } });
    };
    if (workBuddy && session) {
      const route = decideWorkBuddyRoute({
        newSession: !turn.session && turn.mode !== 'draft',
        paidRequested: requestedWorkBuddyModel === workBuddyModel,
        freeRequested: requestedWorkBuddyModel === freeWorkBuddyModel,
        freeCatalog: settings.models.some(({ id }) => id === freeWorkBuddyModel),
        freeAvailable: turn.freeLineAvailable !== false,
        paidAuthorized: Boolean(turn.paidOnQuota),
      });
      if (route === 'block') {
        const error = new PatrolBlock('WorkBuddy 免费线路冷却中，且未授权自动转付费',
          '等待免费额度恢复，或在轮巡设置中授权“免费额度不足时使用付费版”。',
          { failureCode: turn.freeLineCode ?? 'quota-exhausted' });
        // 这是免费线路的失败回执，不能把未实际调用的付费线路标记为不可用。
        turn.onFailureReceipt?.({ runner: { ...runner, model: freeWorkBuddyModel }, error });
        throw error;
      }
      const model = route === 'free' ? freeWorkBuddyModel : requestedWorkBuddyModel;
      runner = { ...runner, model };
      if (prepared) turn.onSession(session, runner);
      try { settings = await workBuddy.patrolSettings(session.id, model, turn.signal); }
      catch (error) {
        turn.onFailureReceipt?.({ runner, error });
        return retryPaid(error);
      }
      this.markLocalWorkBuddyConnected(agent.id);
      const effort = turn.runner.effort === 'medium' ? 'enabled' : turn.runner.effort;
      runner = pickModel(settings, { ...turn, runner: { ...runner, effort } });
    }
    if (session) turn.onSession(session, runner);
    let output = '';
    let finalText: string | undefined;
    let started = false;
    let emittedDelta = false;
    const onStarted = () => { if (!started) { started = true; turn.onStarted(runner); } };
    const attachContext = (err: unknown) => {
      if (err && typeof err === 'object') {
        const target = err as { sessionId?: string; tailOutput?: string };
        if (session?.id && !target.sessionId) target.sessionId = session.id;
        const tail = (finalText || output).slice(-1500);
        if (tail && !target.tailOutput) target.tailOutput = tail;
      }
      return err;
    };
    const instructions = liveInstructions.get(this.db) ?? new Map<string, LiveInstruction>();
    liveInstructions.set(this.db, instructions);
    let instruction: LiveInstruction | undefined;
    const send = async () => provider.send({
      onSteerReady: (_id, steer) => {
        if (!session || turn.signal.aborted || !['work', 'review'].includes(turn.mode)) return;
        instruction = { key: randomUUID(), sessionId: session.id, signal: turn.signal, send: text => steer(text) };
        instructions.set(turn.issue.id, instruction);
      },
      sessionId: session?.id, prompt: turn.prompt, model: runner.model, effort: runner.effort,
      permission: runner.permission, imagePaths: turn.imagePaths, signal: turn.signal,
      // Remote development already has the patrol's progress-aware abort signal.
      // A second fixed deadline would discard a healthy extended turn.
      ...(turn.remoteGit ? {} : { timeoutMs: patrolTurnLimit() }),
      waitForReply: true,
      stopRemoteOnAbort: turn.mode === 'resolve',
      auto: true,
      ...(turn.remoteGit ? { remoteGit: turn.remoteGit } : {}),
      onSession: (info) => {
        if (session && session.id !== info.id) throw new Error('智能体返回了不同的会话 ID');
        session = { id: info.id, agentId: agent.id, directory: info.cwd };
        turn.onSession(session, runner);
      },
      onAccepted: () => {
        turn.onActivity?.({ kind: 'accepted' });
        turn.onProgress?.({ kind: 'status', detail: 'accepted' });
        onStarted();
      },
      onProgress: (event) => {
        if (event.kind === 'status' && event.detail?.startsWith('thinking:')) {
          turn.onActivity?.({ kind: 'heartbeat', detail: event.detail });
          turn.onProgress?.({ kind: 'thinking', detail: event.detail.slice(9) });
          return;
        }
        turn.onActivity?.({
          kind: event.kind === 'tool' ? 'tool' : event.kind === 'text' ? 'response' : 'heartbeat',
          ...(event.detail ? { detail: event.detail } : {}),
        });
        turn.onProgress?.(event);
      },
      onDelta: (text) => {
        if (text.trim()) turn.onActivity?.({ kind: 'response', textLength: text.length });
        onStarted();
        emittedDelta = true;
        output = (output + text).slice(-40_000);
        turn.onDelta?.(text);
      },
      onFinalText: (text) => {
        if (text.trim()) turn.onActivity?.({ kind: 'response', textLength: text.length });
        finalText = text;
        if (!emittedDelta && text.trim()) {
          emittedDelta = true;
          turn.onDelta?.(text);
        }
      },
    });
    try {
      try {
        await send();
      } finally {
        if (instruction && instructions.get(turn.issue.id) === instruction) instructions.delete(turn.issue.id);
      }
    } catch (error) {
      turn.onFailureReceipt?.({ runner, error });
      if (output.trim() || finalText?.trim()) throw attachContext(error);
      try {
        return await retryPaid(error);
      } catch (retryError) {
        throw attachContext(retryError);
      }
    }
    if (finalText?.trim()) output = finalText.slice(-40_000);
    if (!session || !output.trim()) throw attachContext(new Error('未收到可核实的会话回执'));
    onStarted();
    return { session, output, runner };
  }

  private async workbuddy(agent: Agent, turn: Turn) {
    const baseUrl = this.env['DAEX_WORKBUDDY_GATEWAY_URL']?.trim() || this.env['WB_GATEWAY_BASE']?.trim();
    const token = this.env['CODEBUDDY_GATEWAY_PASSWORD']?.trim() || this.env['DAEX_WORKBUDDY_GATEWAY_TOKEN']?.trim();
    if (!baseUrl || !token) throw new PatrolBlock('WorkBuddy 正在等待网关授权', '登录 WorkBuddy 并通过已授权的网关启动 Daxe。');
    if (turn.session && (await nativeChatProvider(this.db, agent, this.env)?.read(turn.session.id))?.busy) {
      throw new PatrolBlock('原会话仍在运行', '等待当前回合结束。');
    }
    if (turn.imagePaths?.length) throw new PatrolBlock('WorkBuddy 当前接口无法直接接收图片', '可提交文字说明或选用支持图片的派单智能体。');
    const model = turn.runner.model || workBuddyModel;
    if (turn.mode === 'work' && !turn.session && !isHy4Flash(model)) {
      throw new PatrolBlock('常规 WorkBuddy 派单需要 Hy4 flash', '将派单模型设为 Hy4 flash，其他模型可用于审核或升级返修。');
    }
    const effort = workBuddyEfforts.find((id) => id === (turn.runner.effort ?? difficultyFor(turn)));
    if (!effort) throw new PatrolBlock('WorkBuddy 不支持所选推理档位', '从 WorkBuddy 支持的档位中重新选择。');
    const permissionMode: DispatchWorkBuddyInput['permissionMode'] = turn.runner.permission === 'danger-full-access'
      ? 'bypassPermissions' : turn.runner.permission === 'read-only' ? 'plan' : 'acceptEdits';
    const runner = { ...turn.runner, model, effort };
    let session = turn.session;
    let confirmed = false;
    let started = false;
    let emittedText = false;
    const executor = createWorkBuddyGatewayExecutor({
      baseUrl, token: () => token, identity: () => ({
        deviceId: 'local-workbuddy-gateway', accountRef: 'local-workbuddy-gateway', cwd: turn.directory,
      }),
    });
    // 与 ACP 口径一致：单轮给满轮巡时限（默认 90 分钟），不再固定 25 分钟。
    const result = await executor({
      runId: randomUUID(), agentId: agent.id, prompt: turn.prompt, workdir: turn.directory,
      signal: turn.signal, timeoutMs: patrolTurnLimit(), model,
      sessionMode: session ? 'resume' : 'new', upstreamSessionId: session?.id,
      workBuddyOptions: { effort, permissionMode },
      emit: (type, payload) => {
        const receipt = payload as { sessionId?: string; state?: string; status?: string; text?: string };
        if (receipt.sessionId && (!session || session.id === receipt.sessionId)) {
          session = { agentId: agent.id, id: receipt.sessionId, directory: turn.directory };
          turn.onSession(session, runner);
        }
        if (type === 'model') {
          if (receipt.state === 'confirmed') confirmed = true;
          if (receipt.state === 'mismatch' || receipt.state === 'conflict') confirmed = false;
        }
        if (type === 'status' || type === 'job') {
          turn.onActivity?.({ kind: 'heartbeat' });
          turn.onProgress?.({ kind: 'status', detail: receipt.status ?? receipt.state });
        }
        if (type === 'text') {
          turn.onActivity?.({ kind: 'response' });
          turn.onProgress?.({ kind: 'text' });
          if (typeof receipt.text === 'string' && receipt.text) {
            emittedText = true;
            turn.onDelta?.(receipt.text);
          }
        }
        if (type === 'tool_call') {
          const detail = receipt.state ?? receipt.status ?? 'workbuddy';
          turn.onActivity?.({ kind: 'tool', detail });
          turn.onProgress?.({ kind: 'tool', detail });
        }
        if (!started && (type === 'status' || type === 'job') && session &&
            /busy|running|working/i.test(receipt.status ?? '')) {
          started = true;
          turn.onActivity?.({ kind: 'accepted' });
          turn.onProgress?.({ kind: 'status', detail: 'accepted' });
          turn.onStarted(runner);
        }
      },
    });
    if (!session || result.status !== 'succeeded' || !result.stdout?.trim()) {
      const error = new Error(result.errorMessage ?? 'WorkBuddy 未完成本轮') as Error & { sessionId?: string; tailOutput?: string };
      if (session?.id) error.sessionId = session.id;
      if (result.stdout) error.tailOutput = result.stdout.slice(-1500);
      turn.onFailureReceipt?.({ runner, error });
      throw error;
    }
    if (!confirmed) throw new PatrolBlock('WorkBuddy 未返回可核实的实际模型', '在原会话核对实际模型，确认授权网关能返回模型回执后恢复。');
    if (!started) turn.onStarted(runner);
    if (!emittedText && result.stdout) turn.onDelta?.(result.stdout);
    return { session, output: result.stdout, runner };
  }

  async archive(session: Session, identifier: string) {
    const agent = this.agent(session.agentId);
    const provider = agent ? this.provider(agent, session.directory) : null;
    if (agent?.adapterType !== 'codex' && provider && (await provider.read(session.id).catch(() => null))?.busy) {
      throw new PatrolBlock('原会话仍有回合在执行', '请等会话结束后再归档。');
    }
    if (!provider?.archive) {
      this.db.sqlite.exec(`CREATE TABLE IF NOT EXISTS native_chat_preferences (
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        pinned_at TEXT,
        archived_at TEXT,
        deleted_at TEXT,
        custom_title TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (agent_id, session_id)
      )`);
      const now = new Date().toISOString();
      this.db.sqlite.prepare(`
        INSERT INTO native_chat_preferences (agent_id, session_id, archived_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(agent_id, session_id) DO UPDATE SET archived_at = excluded.archived_at, updated_at = excluded.updated_at
      `).run(session.agentId, session.id, now, now);
      return;
    }
    try {
      await provider.archive(session.id);
    } catch (error) {
      if (agent?.adapterType === 'codex' && error instanceof Error && /already has an active writer/i.test(error.message)) {
        throw new ManualArchiveRequired('Codex 桌面端仍持有原会话', `在 Codex 中归档 ${identifier} 的会话 ${session.id} 后确认。`);
      }
      throw error;
    }
  }
}
