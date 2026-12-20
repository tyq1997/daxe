import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { resolvePlatformId } from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import {
  agentConnectionEvents,
  agentConnections,
  agents,
  type AgentConnectionEventRow,
  type AgentConnectionRow,
} from '../../db/schema.ts';
import { appError, type AppError } from '../../http/errors.ts';
import type { SecretVault } from '../secrets/vault.ts';
import {
  hasSplitModelKeys,
  readModelStateOrigin,
  summarizeModelStates,
} from './model-catalog.ts';
import {
  canonicalModelId,
  CAPABILITY_STATES,
  MODEL_CATALOG_CLEARABLE_FIELDS,
  MODEL_CATALOG_EVIDENCE_SCHEMA,
  MODEL_CATALOG_EVIDENCE_SCHEMA_V2,
  type CapabilityState,
  type ModelCatalogClearableField,
} from './model-aliases.ts';

export {
  CAPABILITY_STATES,
  MODEL_CATALOG_CLEARABLE_FIELDS,
  MODEL_CATALOG_EVIDENCE_SCHEMA,
  MODEL_CATALOG_EVIDENCE_SCHEMA_V2,
};
export type { CapabilityState, ModelCatalogClearableField };

/** 会话状态与能力状态分开：能力不再用一个“已连接”布尔值掩盖。 */
export const AGENT_CONNECTION_STATES = [
  'new',
  'loaded',
  'resumed',
  'pending_rebind',
  'canceled',
  'awaiting_approval',
] as const;
export type AgentConnectionState = (typeof AGENT_CONNECTION_STATES)[number];

export const AGENT_CONNECTION_EVENT_KINDS = [
  'new',
  'loaded',
  'resumed',
  'rebind',
  'history',
  'canceled',
  'approval',
  'model',
  'mcp',
  'memory',
  'probe',
] as const;
export type AgentConnectionEventKind = (typeof AGENT_CONNECTION_EVENT_KINDS)[number];

export interface AgentConnectionIdentity {
  agentId: string;
  /** 缺省从 agents.platform_id / adapter_type 推导；推导结果落库，重启不变。 */
  platformId?: string;
  deviceId?: string;
  /** vault 中 key 的 id，不是密钥明文。 */
  accountRef?: string;
  cwd?: string;
  /** 展示用会话名；不参与单独寻址。 */
  sessionKey: string;
}

export interface BindAgentConnectionInput extends AgentConnectionIdentity {
  upstreamSessionId?: string;
}

/** 内部使用：所有身份字段已归一化且非空，唯一索引严格按这些字段生效。 */
interface NormalizedIdentity extends AgentConnectionIdentity {
  platformId: string;
  deviceId: string;
  accountRef: string;
  cwd: string;
  sessionKey: string;
}

export interface AgentConnectionProbeInput extends AgentConnectionIdentity {
  upstreamSessionId: string | null;
}

export interface AgentConnectionProbeResult {
  status?: CapabilityState;
  detail: string;
  model?: CapabilityState;
  mcp?: CapabilityState;
  memory?: CapabilityState;
}

/**
 * TAN-11108 返修：模型目录的正式结构化写入契约（v1）。
 * 与 probe() 的自由文本 detail 严格分开：只有本方法写入的白名单字段会进入模型目录；
 * 历史行（普通文字或只有 {state,detail}）不会命中该 schema，保持未知状态。
 */
export type ModelCatalogProfile = 'native' | 'custom-gateway';
export type ModelCatalogBillingSource =
  'platform-subscription' | 'harness-profile' | 'gateway-byok' | 'unknown';

export interface AgentConnectionModelEvidenceInput {
  modelId: string;
  /** 省略表示保留上次有效证据；传 null 或 clear 表示明确清除。 */
  alias?: string | null;
  /** 必须有实际依据；transport=app-server 本身不能证明 native。 */
  profile?: ModelCatalogProfile | null;
  tiers?: readonly string[];
  billingSource?: ModelCatalogBillingSource | null;
  price?: { inputPerMTok: number | null; outputPerMTok: number | null } | null;
  /** 只有已拿到实测回读才可为 true，且必须带 observedAt；false 本身不清除旧实测。 */
  verified?: boolean;
  observedAt?: string | null;
  /** 明确失效某字段，区别于“本次未提供”。 */
  clear?: readonly ModelCatalogClearableField[];
}

export interface AgentConnectionServiceDeps {
  now?: () => Date;
  /** 若提供账号引用，则用 vault 校验 ref 存在；服务本身只保存引用。 */
  vault?: Pick<SecretVault, 'get'>;
  /** 能力探针；缺省记录为 unverified，不把“适配器存在”当成平台已连通。 */
  probe?: (
    input: AgentConnectionProbeInput,
  ) => AgentConnectionProbeResult | Promise<AgentConnectionProbeResult>;
}

export interface AgentConnectionView {
  id: string;
  agentId: string;
  platformId: string;
  deviceId: string;
  accountRef: string;
  cwd: string;
  sessionKey: string;
  upstreamSessionId: string | null;
  state: AgentConnectionState;
  lastRunId: string | null;
  lastJobId: string | null;
  probeStatus: CapabilityState;
  probeDetail: string | null;
  probedAt: string | null;
  capabilities: {
    model: CapabilityState;
    mcp: CapabilityState;
    memory: CapabilityState;
  };
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface AgentConnectionEventView {
  id: string;
  connectionId: string;
  runId: string | null;
  jobId: string | null;
  kind: AgentConnectionEventKind;
  detail: unknown;
  createdAt: string;
}

interface RunEventLike {
  type: string;
  payload?: unknown;
  seq?: number;
}

const SESSION_ID_KEYS = [
  'upstreamSessionId',
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id',
  'threadId',
  'thread_id',
  'chatId',
  'chat_id',
] as const;

const JOB_ID_KEYS = ['jobId', 'job_id', 'daexJobId'] as const;

function trimmed(value: string | undefined, field: string, max: number): string {
  const result = (value ?? '').trim();
  if (result.length > max) throw appError('VALIDATION_ERROR', `${field} 过长（最大 ${max} 字符）`);
  return result;
}

function normalizeCwd(value: string | undefined): string {
  return trimmed(value, 'cwd', 2000).replace(/\\/g, '/').replace(/\/+$/, '').trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 Supervisor/RunService 的事件 payload 中取上游会话 ID；不读取任何凭据字段。 */
function extractSessionId(payload: unknown, depth = 0): string | null {
  if (depth > 4 || !isRecord(payload)) return null;
  for (const key of SESSION_ID_KEYS) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 500);
  }
  for (const key of ['detail', 'init', 'result', 'payload', 'data']) {
    const nested = payload[key];
    if (typeof nested === 'string') {
      const match = nested.match(
        /(?:session|conversation|thread|chat)[\s:_=-]+([A-Za-z0-9._:-]{4,500})/i,
      );
      if (match?.[1]) return match[1];
    } else {
      const found = extractSessionId(nested, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 运行事件可能直接带调度 jobId；不读取任何凭据字段。 */
function extractJobId(payload: unknown, depth = 0): string | null {
  if (depth > 4 || !isRecord(payload)) return null;
  for (const key of JOB_ID_KEYS) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
  }
  for (const key of ['detail', 'payload', 'data']) {
    const found = extractJobId(payload[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function eventKind(event: RunEventLike): AgentConnectionEventKind | null {
  const type = event.type.toLowerCase();
  const payload = isRecord(event.payload) ? event.payload : {};
  if (type.includes('approval')) return 'approval';
  if (type === 'status' && payload['status'] === 'canceled') return 'canceled';
  if (type === 'done' && payload['status'] === 'canceled') return 'canceled';
  if (type === 'history') return 'history';
  if (type === 'new_session') return 'new';
  return null;
}

/**
 * TAN-11056：跨重启的 Agent 会话绑定服务。
 *
 * 边界：
 * - `agent_connections` 是“连接/绑定”记录，只有一条当前状态；
 * - `agent_connection_events` 是会话事件历史，run/job 只是最近一次回执；
 * - `runs` 仍表示单次执行，`model_connections` 仍表示模型网关 BYOK，二者语义不混用。
 */
export class AgentConnectionService {
  private readonly handle: DbHandle;
  private readonly deps: AgentConnectionServiceDeps;

  constructor(handle: DbHandle, deps: AgentConnectionServiceDeps = {}) {
    this.handle = handle;
    this.deps = deps;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private identity(input: AgentConnectionIdentity): NormalizedIdentity {
    const agentId = trimmed(input.agentId, 'agentId', 128);
    const agent = this.handle.db
      .select({ id: agents.id, platformId: agents.platformId, adapterType: agents.adapterType })
      .from(agents)
      .where(eq(agents.id, agentId))
      .get();
    if (!agent) throw appError('NOT_FOUND', `agent 不存在：${agentId}`);
    const explicitPlatform = trimmed(input.platformId, 'platformId', 64);
    // TAN-11085：云 Open API 通道不是向导平台枚举，必须按显式 ID 落库，
    // 否则会被 agent.adapterType 归一化成 codex，云任务与 PC 助理就无法分开显示。
    const isWorkBuddyCloudChannel =
      explicitPlatform === 'workbuddy-cloud' || explicitPlatform === 'workbuddy-localassistant';
    const platform = isWorkBuddyCloudChannel
      ? explicitPlatform
      : (resolvePlatformId(explicitPlatform || agent.platformId, agent.adapterType) ??
        explicitPlatform ??
        agent.platformId ??
        agent.adapterType);
    const sessionKey = trimmed(input.sessionKey, 'sessionKey', 200);
    if (!sessionKey) throw appError('VALIDATION_ERROR', 'sessionKey 不能为空');
    return {
      agentId,
      platformId: platform || 'custom',
      deviceId: trimmed(input.deviceId, 'deviceId', 128),
      accountRef: trimmed(input.accountRef, 'accountRef', 128),
      cwd: normalizeCwd(input.cwd),
      sessionKey,
    };
  }

  private validateAccountRef(accountRef: string): void {
    if (!accountRef || !this.deps.vault) return;
    try {
      this.deps.vault.get(accountRef);
    } catch {
      throw appError('VALIDATION_ERROR', '账号凭据引用不存在或不可用，请重新选择账号', {
        accountRef,
      });
    }
  }

  private find(input: NormalizedIdentity): AgentConnectionRow | undefined {
    return this.handle.db
      .select()
      .from(agentConnections)
      .where(
        and(
          eq(agentConnections.agentId, input.agentId),
          eq(agentConnections.platformId, input.platformId),
          eq(agentConnections.deviceId, input.deviceId),
          eq(agentConnections.accountRef, input.accountRef),
          eq(agentConnections.cwd, input.cwd),
          eq(agentConnections.sessionKey, input.sessionKey),
        ),
      )
      .get();
  }

  private requireRow(id: string): AgentConnectionRow {
    const row = this.handle.db
      .select()
      .from(agentConnections)
      .where(eq(agentConnections.id, id))
      .get();
    if (!row) throw appError('NOT_FOUND', `会话连接不存在：${id}`);
    return row;
  }

  /**
   * 连接级 model 状态取最近一次有效写入来源的结论：
   * - probe/recordCapability 的显式探针结果直接采用它写入的 model_state；
   * - 结构化证据的普通库采用写入时已计算好的持久摘要，不重放全部历史；
   * - 只有真实的双键旧库才按别名回放，修正历史 error 压住新 ready 的问题。
   */
  private connectionModelState(row: AgentConnectionRow): CapabilityState {
    const fallback = row.modelState as CapabilityState;
    if (readModelStateOrigin(this.handle, row.id) !== 'structured') return fallback;
    if (!hasSplitModelKeys(this.handle, row.id, row.platformId)) return fallback;
    return summarizeModelStates(this.handle, row, fallback);
  }

  private rebindError(input: NormalizedIdentity, reason: string): AppError {
    return appError(
      'VALIDATION_ERROR',
      `找不到原会话「${input.sessionKey}」或绑定已失效（${reason}），请重新绑定原会话后再继续；不要新建同名会话，以免误投。`,
      {
        kind: 'rebind-required',
        action: 'rebind',
        reason,
        identity: { ...input },
      },
    );
  }

  private addEvent(input: {
    connectionId: string;
    kind: AgentConnectionEventKind;
    runId?: string | null;
    jobId?: string | null;
    detail?: Record<string, unknown>;
  }): void {
    this.handle.db
      .insert(agentConnectionEvents)
      .values({
        id: randomUUID(),
        connectionId: input.connectionId,
        runId: input.runId ?? null,
        jobId: input.jobId ?? null,
        kind: input.kind,
        detail: JSON.stringify(input.detail ?? {}),
        createdAt: this.now(),
      })
      .run();
  }

  private view(row: AgentConnectionRow): AgentConnectionView {
    return {
      id: row.id,
      agentId: row.agentId,
      platformId: row.platformId,
      deviceId: row.deviceId,
      accountRef: row.accountRef,
      cwd: row.cwd,
      sessionKey: row.sessionKey,
      upstreamSessionId: row.upstreamSessionId,
      state: row.state as AgentConnectionState,
      lastRunId: row.lastRunId,
      lastJobId: row.lastJobId,
      probeStatus: row.probeStatus as CapabilityState,
      probeDetail: row.probeDetail,
      probedAt: row.probedAt,
      capabilities: {
        model: this.connectionModelState(row),
        mcp: row.mcpState as CapabilityState,
        memory: row.memoryState as CapabilityState,
      },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      version: row.version,
    };
  }

  private eventView(row: AgentConnectionEventRow): AgentConnectionEventView {
    let detail: unknown = {};
    try {
      detail = JSON.parse(row.detail) as unknown;
    } catch {
      detail = {};
    }
    return {
      id: row.id,
      connectionId: row.connectionId,
      runId: row.runId,
      jobId: row.jobId,
      kind: row.kind as AgentConnectionEventKind,
      detail,
      createdAt: row.createdAt,
    };
  }

  list(agentId?: string): AgentConnectionView[] {
    const rows = agentId
      ? this.handle.db
          .select()
          .from(agentConnections)
          .where(eq(agentConnections.agentId, agentId))
          .all()
      : this.handle.db.select().from(agentConnections).all();
    return rows.map((row) => this.view(row));
  }

  get(id: string): AgentConnectionView {
    return this.view(this.requireRow(id));
  }

  /** 按完整身份新建或加载；同名但 Agent/设备/账号/cwd 不同会各归各，不会误投。 */
  bind(input: BindAgentConnectionInput): AgentConnectionView {
    const identity = this.identity(input);
    this.validateAccountRef(identity.accountRef);
    const upstream = trimmed(input.upstreamSessionId, 'upstreamSessionId', 500) || null;
    const existing = this.find(identity);
    if (existing) {
      if (upstream && existing.upstreamSessionId && upstream !== existing.upstreamSessionId) {
        throw appError('CONFLICT', '同名会话已绑定不同上游会话 ID，请使用重新绑定', {
          kind: 'session-binding-conflict',
          action: 'rebind',
          connectionId: existing.id,
        });
      }
      if (upstream && !existing.upstreamSessionId) {
        this.handle.db
          .update(agentConnections)
          .set({ upstreamSessionId: upstream, state: 'loaded', updatedAt: this.now() })
          .where(eq(agentConnections.id, existing.id))
          .run();
      }
      this.addEvent({
        connectionId: existing.id,
        kind: 'loaded',
        detail: { reason: 'bind', upstreamSessionId: upstream ?? existing.upstreamSessionId },
      });
      return this.get(existing.id);
    }

    const id = randomUUID();
    const now = this.now();
    this.handle.db
      .insert(agentConnections)
      .values({
        id,
        agentId: identity.agentId,
        platformId: identity.platformId,
        deviceId: identity.deviceId,
        accountRef: identity.accountRef,
        cwd: identity.cwd,
        sessionKey: identity.sessionKey,
        upstreamSessionId: upstream,
        state: upstream ? 'loaded' : 'new',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    this.addEvent({
      connectionId: id,
      kind: 'new',
      detail: { reason: 'bind', upstreamSessionId: upstream },
    });
    return this.get(id);
  }

  /** 恢复原会话：只用完整身份查，不做名字模糊匹配。找不到返回可操作的 rebind 提示。 */
  resolve(input: AgentConnectionIdentity): AgentConnectionView {
    const identity = this.identity(input);
    this.validateAccountRef(identity.accountRef);
    const row = this.find(identity);
    if (!row) throw this.rebindError(identity, '完整身份未匹配到连接记录');
    if (!row.upstreamSessionId) throw this.rebindError(identity, '连接记录没有上游会话 ID');
    this.handle.db
      .update(agentConnections)
      .set({ state: 'loaded', updatedAt: this.now() })
      .where(eq(agentConnections.id, row.id))
      .run();
    this.addEvent({
      connectionId: row.id,
      kind: 'loaded',
      detail: { reason: 'resolve', upstreamSessionId: row.upstreamSessionId },
    });
    return this.get(row.id);
  }

  /** 显式重新绑定；只更新已存在的连接，避免误建同名会话。 */
  rebind(input: BindAgentConnectionInput & { upstreamSessionId: string }): AgentConnectionView {
    const identity = this.identity(input);
    this.validateAccountRef(identity.accountRef);
    const row = this.find(identity);
    if (!row) throw this.rebindError(identity, '重新绑定前未找到原连接');
    const upstream = trimmed(input.upstreamSessionId, 'upstreamSessionId', 500);
    if (!upstream) throw appError('VALIDATION_ERROR', 'upstreamSessionId 不能为空');
    this.handle.db
      .update(agentConnections)
      .set({
        upstreamSessionId: upstream, state: 'loaded', updatedAt: this.now(),
        ...(row.platformId === 'workbuddy' && row.upstreamSessionId !== upstream ? { lastJobId: null } : {}),
      })
      .where(eq(agentConnections.id, row.id))
      .run();
    this.addEvent({
      connectionId: row.id,
      kind: 'rebind',
      detail: { reason: 'explicit-rebind', upstreamSessionId: upstream },
    });
    return this.get(row.id);
  }

  /** 运行开始前登记 run/job 回执；resume 模式没有原会话时直接要求重新绑定。 */
  startRun(
    connectionId: string,
    input: { runId: string; jobId?: string; mode?: 'new' | 'resume' },
  ): AgentConnectionView {
    const row = this.requireRow(connectionId);
    const mode = input.mode ?? (row.upstreamSessionId ? 'resume' : 'new');
    if (mode === 'resume' && !row.upstreamSessionId) {
      throw this.rebindError(this.identity(row), '续接模式缺少上游会话 ID');
    }
    const runId = trimmed(input.runId, 'runId', 200);
    if (!runId) throw appError('VALIDATION_ERROR', 'runId 不能为空');
    const jobId = trimmed(input.jobId, 'jobId', 200) || null;
    this.handle.db
      .update(agentConnections)
      .set({
        state: mode === 'resume' ? 'resumed' : 'new',
        // 新开会话时清空旧 ID，避免旧会话误投；后续事件会写入新的上游会话 ID。
        upstreamSessionId: mode === 'new' ? null : row.upstreamSessionId,
        lastRunId: runId,
        lastJobId: jobId,
        updatedAt: this.now(),
      })
      .where(eq(agentConnections.id, connectionId))
      .run();
    this.addEvent({
      connectionId,
      kind: mode === 'resume' ? 'resumed' : 'new',
      runId,
      jobId,
      detail: { mode },
    });
    return this.get(connectionId);
  }

  /**
   * 把 Supervisor / RunService 的事件流写入当前连接。
   * 只处理最后一次登记的连接（按 runId 精确匹配），不对同名会话做猜测。
   */
  recordRunEvent(
    runId: string,
    event: RunEventLike,
    options: { jobId?: string } = {},
  ): AgentConnectionView | null {
    const row = this.handle.db
      .select()
      .from(agentConnections)
      .where(eq(agentConnections.lastRunId, runId))
      .get();
    if (!row) return null;

    const upstream = extractSessionId(event.payload);
    const jobId = options.jobId?.trim() || extractJobId(event.payload);
    const patch: Partial<typeof agentConnections.$inferInsert> = { updatedAt: this.now() };
    if (jobId) patch.lastJobId = jobId.slice(0, 200);
    if (upstream) {
      if (row.upstreamSessionId && row.upstreamSessionId !== upstream && row.state !== 'new') {
        throw appError('CONFLICT', '运行事件报告了不同的上游会话 ID，请重新绑定', {
          kind: 'session-binding-conflict',
          action: 'rebind',
          connectionId: row.id,
        });
      }
      patch.upstreamSessionId = upstream;
    }
    const kind = eventKind(event);
    if (kind === 'canceled') patch.state = 'canceled';
    if (kind === 'approval') patch.state = 'awaiting_approval';
    this.handle.db.update(agentConnections).set(patch).where(eq(agentConnections.id, row.id)).run();

    // TAN-11064：Supervisor.replay() 可能被重复消费（断线重连/连接侧栏刷新）。
    // 同一 run 的同一 seq 只记一条连接事件；状态字段仍按事件更新，不丢语义。
    let duplicate = false;
    if (kind && event.seq !== undefined) {
      const existing = this.handle.db
        .select()
        .from(agentConnectionEvents)
        .where(and(eq(agentConnectionEvents.runId, runId), eq(agentConnectionEvents.kind, kind)))
        .all();
      duplicate = existing.some((item) => {
        try {
          return (JSON.parse(item.detail) as { seq?: unknown }).seq === event.seq;
        } catch {
          return false;
        }
      });
    }

    if (kind && !duplicate) {
      this.addEvent({
        connectionId: row.id,
        kind,
        runId,
        jobId: jobId ?? row.lastJobId,
        detail: {
          type: event.type,
          seq: event.seq ?? null,
          ...(upstream ? { upstreamSessionId: upstream } : {}),
        },
      });
    }
    return this.get(row.id);
  }

  /** 批量消化 Supervisor.replay() / run_events 的事件。 */
  recordRunEvents(
    runId: string,
    events: readonly RunEventLike[],
    options: { jobId?: string } = {},
  ): AgentConnectionView | null {
    let result: AgentConnectionView | null = null;
    for (const event of events) result = this.recordRunEvent(runId, event, options);
    return result;
  }

  /** 能力探测结果按 model/mcp/memory 分列保存，并写入独立事件。 */
  async probe(connectionId: string): Promise<AgentConnectionView> {
    const row = this.requireRow(connectionId);
    const input: AgentConnectionProbeInput = {
      agentId: row.agentId,
      platformId: row.platformId,
      deviceId: row.deviceId,
      accountRef: row.accountRef,
      cwd: row.cwd,
      sessionKey: row.sessionKey,
      upstreamSessionId: row.upstreamSessionId,
    };
    const result: AgentConnectionProbeResult = this.deps.probe
      ? await this.deps.probe(input)
      : { status: 'unverified', detail: '未注入能力探针；适配器存在不等于平台已连通' };
    this.handle.db
      .update(agentConnections)
      .set({
        probeStatus: result.status ?? 'unverified',
        probeDetail: result.detail.slice(0, 2000),
        probedAt: this.now(),
        updatedAt: this.now(),
      })
      .where(eq(agentConnections.id, connectionId))
      .run();
    if (result.model) this.recordCapability(connectionId, 'model', result.model, result.detail);
    if (result.mcp) this.recordCapability(connectionId, 'mcp', result.mcp, result.detail);
    if (result.memory) this.recordCapability(connectionId, 'memory', result.memory, result.detail);
    this.addEvent({
      connectionId,
      kind: 'probe',
      detail: { status: result.status ?? 'unverified' },
    });
    return this.get(connectionId);
  }

  /** 单独写一类能力状态，避免模型/MCP/Daxe Memory 互相覆盖。 */
  recordCapability(
    connectionId: string,
    capability: 'model' | 'mcp' | 'memory',
    state: CapabilityState,
    detail = '',
    /** TAN-11171：附加证据只允许白名单标量（如 toolCount），由调用方负责脱敏。 */
    extra: Record<string, string | number | boolean | null | string[]> = {},
  ): AgentConnectionView {
    this.requireRow(connectionId);
    const patch: Partial<typeof agentConnections.$inferInsert> = { updatedAt: this.now() };
    if (capability === 'model') patch.modelState = state;
    if (capability === 'mcp') patch.mcpState = state;
    if (capability === 'memory') patch.memoryState = state;
    this.handle.db
      .update(agentConnections)
      .set(patch)
      .where(eq(agentConnections.id, connectionId))
      .run();
    this.addEvent({
      connectionId,
      kind: capability,
      detail: { state, detail: detail.slice(0, 2000), ...extra },
    });
    return this.get(connectionId);
  }

  /**
   * 连接级 model_state 只作为各模型最新证据的摘要，不能由单次写入（如 B 的 error）
   * 覆盖掉 A 的 ready；模型目录始终按自己的事件记录读回每模型状态。
   */
  private summarizeModelState(connectionId: string): CapabilityState {
    const row = this.requireRow(connectionId);
    return summarizeModelStates(this.handle, row, row.modelState as CapabilityState);
  }

  /**
   * TAN-11108 返修：按单条模型写入结构化能力证据，供只读模型目录回读。
   * 只接受白名单字段并逐项校验；不解析 probe() 的自由文本，不读取凭据，不发上游请求。
   * 每次调用只描述一个模型，避免把不同模型的档位/价目串到一起。
   */
  recordModelEvidence(
    connectionId: string,
    input: AgentConnectionModelEvidenceInput,
    state: CapabilityState = 'configured',
  ): AgentConnectionView {
    const connection = this.requireRow(connectionId);
    if (!CAPABILITY_STATES.includes(state)) {
      throw appError('VALIDATION_ERROR', `无效的能力状态：${state}`);
    }
    const inputModelId = trimmed(input.modelId, 'modelId', 200);
    if (!inputModelId) throw appError('VALIDATION_ERROR', 'modelId 不能为空');
    // 与只读目录共用平台确认的别名规则：hy4-flash / hy4flash 只写一条投影，
    // 后续按 ID 的部分刷新不会把先前的档位/价目/实测分到另一行。
    const modelId = canonicalModelId(connection.platformId, inputModelId);

    const cleared = new Set<ModelCatalogClearableField>(input.clear ?? []);
    for (const field of cleared) {
      if (!MODEL_CATALOG_CLEARABLE_FIELDS.includes(field)) {
        throw appError('VALIDATION_ERROR', `无效的清除字段：${String(field)}`);
      }
    }
    const provided = new Set<ModelCatalogClearableField>();
    if (input.alias !== undefined) provided.add('alias');
    if (input.profile !== undefined) provided.add('profile');
    if (input.tiers !== undefined) provided.add('tiers');
    if (input.billingSource !== undefined) provided.add('billingSource');
    if (input.price !== undefined) provided.add('price');
    if (input.verified === true) provided.add('verification');
    for (const field of cleared) {
      if (provided.has(field)) {
        throw appError('VALIDATION_ERROR', `字段不能同时写入和清除：${field}`);
      }
    }

    const alias = input.alias == null ? null : trimmed(input.alias, 'alias', 200) || null;
    const profile = input.profile ?? null;
    if (profile !== null && profile !== 'native' && profile !== 'custom-gateway') {
      throw appError('VALIDATION_ERROR', `无效的 Codex profile：${String(profile)}`);
    }
    const tiers: string[] = [];
    if (input.tiers !== undefined) {
      if (!Array.isArray(input.tiers)) throw appError('VALIDATION_ERROR', 'tiers 必须是数组');
      for (const item of input.tiers) {
        if (typeof item !== 'string') throw appError('VALIDATION_ERROR', 'tiers 必须是字符串数组');
        const tier = trimmed(item, 'tier', 32);
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(tier)) {
          throw appError('VALIDATION_ERROR', `无效的推理档位：${tier}`);
        }
        if (!tiers.includes(tier)) tiers.push(tier);
        if (tiers.length >= 8) break;
      }
    }
    const billingSource = input.billingSource ?? null;
    if (
      billingSource !== null &&
      billingSource !== 'platform-subscription' &&
      billingSource !== 'harness-profile' &&
      billingSource !== 'gateway-byok' &&
      billingSource !== 'unknown'
    ) {
      throw appError('VALIDATION_ERROR', `无效的计费来源：${String(billingSource)}`);
    }
    let price: { inputPerMTok: number | null; outputPerMTok: number | null } | null = null;
    if (input.price != null) {
      if (!isRecord(input.price)) throw appError('VALIDATION_ERROR', 'price 必须是对象');
      const normalized: { inputPerMTok: number | null; outputPerMTok: number | null } = {
        inputPerMTok: null,
        outputPerMTok: null,
      };
      for (const key of ['inputPerMTok', 'outputPerMTok'] as const) {
        const value = input.price[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          throw appError('VALIDATION_ERROR', `price.${key} 必须是非负有限数`);
        }
        normalized[key] = value;
      }
      if (normalized.inputPerMTok !== null || normalized.outputPerMTok !== null) {
        price = normalized;
      }
    }
    const observedAt = input.observedAt ?? null;
    if (observedAt !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(observedAt)) {
      throw appError('VALIDATION_ERROR', 'observedAt 必须是 ISO 时间');
    }
    const verified = input.verified === true;
    if (verified && !observedAt) {
      throw appError('VALIDATION_ERROR', 'verified 证据必须带 observedAt');
    }

    const now = this.now();
    const nowIso = now;
    const hasAlias = provided.has('alias') || cleared.has('alias');
    const hasProfile = provided.has('profile') || cleared.has('profile');
    // profile 的选取时间只随 profile 自身写入/清除推进，不能被其它字段刷新带动。
    const profileAt = hasProfile ? nowIso : null;
    const hasTiers = provided.has('tiers') || cleared.has('tiers');
    const hasBilling = provided.has('billingSource') || cleared.has('billingSource');
    const hasPrice = provided.has('price') || cleared.has('price');
    const hasVerification = provided.has('verification') || cleared.has('verification');
    const setFields = [...provided].sort();
    const clearFields = [...cleared].sort();

    // 投影、审计事件、连接摘要必须同生共死：任一步失败都不能留下“看起来已写入”的模型。
    // IMMEDIATE 先取得写锁再分配序号：多进程同时写同一连接也不会拿到相同 MAX+1。
    const commit = this.handle.sqlite.transaction(() => {
      // 同一毫秒内也要有确定顺序：每条 profile 写入/清除在该连接内取递增序号，
      // 无关字段刷新不推进序号，旧库由 0059 从审计事件 rowid 回填。
      const profileSeq = hasProfile
        ? Number(
            (
              this.handle.sqlite
                .prepare(
                  `SELECT COALESCE(MAX(profile_seq), 0) + 1 AS seq
                     FROM agent_connection_model_catalog
                    WHERE connection_id = ?`,
                )
                .get(connectionId) as { seq: number }
            ).seq,
          )
        : 0;
      this.handle.sqlite
        .prepare(
          `INSERT INTO agent_connection_model_catalog
            (connection_id, model_id, state, alias, profile, profile_at, profile_seq, tiers_json,
             billing_source, price_json, verified, observed_at, event_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (connection_id, model_id) DO UPDATE SET
             state = excluded.state,
             alias = CASE WHEN ? = 1 THEN excluded.alias
                          ELSE agent_connection_model_catalog.alias END,
             profile = CASE WHEN ? = 1 THEN excluded.profile
                            ELSE agent_connection_model_catalog.profile END,
             profile_at = CASE WHEN ? = 1 THEN excluded.profile_at
                               ELSE agent_connection_model_catalog.profile_at END,
             profile_seq = CASE WHEN ? = 1 THEN excluded.profile_seq
                                ELSE agent_connection_model_catalog.profile_seq END,
             tiers_json = CASE WHEN ? = 1 THEN excluded.tiers_json
                               ELSE agent_connection_model_catalog.tiers_json END,
             billing_source = CASE WHEN ? = 1 THEN excluded.billing_source
                                   ELSE agent_connection_model_catalog.billing_source END,
             price_json = CASE WHEN ? = 1 THEN excluded.price_json
                               ELSE agent_connection_model_catalog.price_json END,
             verified = CASE WHEN ? = 1 THEN excluded.verified
                             ELSE agent_connection_model_catalog.verified END,
             observed_at = CASE WHEN ? = 1 THEN excluded.observed_at
                                ELSE agent_connection_model_catalog.observed_at END,
             event_at = excluded.event_at,
             updated_at = excluded.event_at`,
        )
        .run(
          connectionId,
          modelId,
          state,
          hasAlias ? alias : null,
          hasProfile ? profile : null,
          profileAt,
          profileSeq,
          hasTiers ? JSON.stringify(tiers) : null,
          hasBilling ? billingSource : null,
          hasPrice ? JSON.stringify(price) : null,
          hasVerification && verified ? 1 : 0,
          hasVerification && verified ? observedAt : null,
          nowIso,
          hasAlias ? 1 : 0,
          hasProfile ? 1 : 0,
          hasProfile ? 1 : 0,
          hasProfile ? 1 : 0,
          hasTiers ? 1 : 0,
          hasBilling ? 1 : 0,
          hasPrice ? 1 : 0,
          hasVerification ? 1 : 0,
          hasVerification ? 1 : 0,
        );

      this.addEvent({
        connectionId,
        kind: 'model',
        detail: {
          state,
          detail: '',
          modelCatalog: {
            schema: MODEL_CATALOG_EVIDENCE_SCHEMA_V2,
            modelId,
            state,
            provided: setFields,
            cleared: clearFields,
            alias: hasAlias ? alias : null,
            profile: hasProfile ? profile : null,
            profileAt,
            profileSeq: hasProfile ? profileSeq : null,
            tiers: hasTiers ? tiers : [],
            billingSource: hasBilling ? billingSource : null,
            price: hasPrice ? price : null,
            verified: hasVerification && verified,
            observedAt: hasVerification && verified ? observedAt : null,
          },
        },
      });
      this.handle.db
        .update(agentConnections)
        .set({ modelState: this.summarizeModelState(connectionId), updatedAt: now })
        .where(eq(agentConnections.id, connectionId))
        .run();
    });
    commit.immediate();
    return this.get(connectionId);
  }

  /**
   * TAN-11065：Gateway 事件写入连接历史。detail 先做白名单，避免把上游事件里的
   * 凭据/请求头原样落库；没有 runId 的事件只记连接事件，不冒充 run 回执。
   */
  recordGatewayEvent(
    connectionId: string,
    input: {
      kind: AgentConnectionEventKind;
      runId?: string | null;
      jobId?: string | null;
      detail?: Record<string, unknown>;
    },
  ): AgentConnectionView {
    this.requireRow(connectionId);
    const safeDetail: Record<string, unknown> = {};
    for (const key of ['type', 'seq', 'status', 'sessionId', 'reason']) {
      const value = input.detail?.[key];
      if (typeof value === 'string' || typeof value === 'number') safeDetail[key] = value;
    }
    this.addEvent({
      connectionId,
      kind: input.kind,
      runId: input.runId ?? null,
      jobId: input.jobId ?? null,
      detail: safeDetail,
    });
    this.handle.db
      .update(agentConnections)
      .set({ updatedAt: this.now() })
      .where(eq(agentConnections.id, connectionId))
      .run();
    return this.get(connectionId);
  }

  /** TAN-11065：撤销后连接进入 canceled，后续 run 必须显式重绑，不自动续接。 */
  setGatewayState(connectionId: string, state: AgentConnectionState): AgentConnectionView {
    this.requireRow(connectionId);
    this.handle.db
      .update(agentConnections)
      .set({ state, updatedAt: this.now() })
      .where(eq(agentConnections.id, connectionId))
      .run();
    this.addEvent({ connectionId, kind: state === 'canceled' ? 'canceled' : 'rebind', detail: { state } });
    return this.get(connectionId);
  }

  /**
   * 删除连接记录；用于账号创建补偿回滚，事件表由外键级联清理。
   * 只按精确 ID 删除，避免误删同名会话。
   */
  remove(connectionId: string): void {
    const row = this.requireRow(connectionId);
    this.handle.sqlite.transaction(() => {
      this.handle.db.delete(agentConnections).where(eq(agentConnections.id, row.id)).run();
    })();
  }

  /** 读取会话历史；读取动作本身也记一条 history 事件，便于审计谁在何时查看。 */
  history(connectionId: string, limit = 100): AgentConnectionEventView[] {
    this.requireRow(connectionId);
    this.addEvent({ connectionId, kind: 'history', detail: { limit } });
    return this.handle.db
      .select()
      .from(agentConnectionEvents)
      .where(eq(agentConnectionEvents.connectionId, connectionId))
      .orderBy(desc(agentConnectionEvents.createdAt))
      .limit(Math.min(500, Math.max(1, limit)))
      .all()
      .map((row) => this.eventView(row));
  }
}
