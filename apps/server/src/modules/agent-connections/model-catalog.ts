/**
 * TAN-11108 (B08)：Agent 连接的只读模型目录。
 *
 * 严格边界：
 * - 只读取已落库证据，不请求上游、不读凭据、不发付费探测；
 * - 不写库、不新增列、不依赖新迁移，历史库（普通字符串 detail / 无新列）也能读；
 * - 证据按 agent_connections.id 收敛：配置别名、可信运行回读、连接能力事件各自留痕；
 * - 缺价目/档位/探测时间给 null 或空集合，绝不把“配置过”当“验证通过”。
 */
import type { DbHandle } from '../../db/client.ts';
import {
  canonicalModelId,
  CAPABILITY_STATES,
  isWorkBuddyPlatform,
  MODEL_CATALOG_EVIDENCE_SCHEMA,
  MODEL_CATALOG_EVIDENCE_SCHEMA_V2,
  type CapabilityState,
  type ModelCatalogClearableField,
} from './model-aliases.ts';

export const MODEL_CATALOG_EVIDENCE_KINDS = [
  'configuration',
  'runtime-readback',
  'capability',
] as const;
export type ModelCatalogEvidenceKind = (typeof MODEL_CATALOG_EVIDENCE_KINDS)[number];

export interface ModelCatalogEvidence {
  kind: ModelCatalogEvidenceKind;
  /** 固定枚举来源，不回显原始 detail/payload，避免带出命令、会话正文或凭据。 */
  source: string;
  observedAt: string | null;
}

export interface ModelCatalogPrice {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
}

export interface ModelCatalogEntry {
  modelId: string;
  configuredAlias: string | null;
  observedModel: string | null;
  capabilityState: CapabilityState;
  tiers: string[];
  billingSource: string;
  price: ModelCatalogPrice | null;
  lastObservedAt: string | null;
  evidence: ModelCatalogEvidence[];
}

export type ConnectionProfile = 'native' | 'custom-gateway' | 'unknown';

export interface AgentConnectionModelCatalogView {
  connectionId: string;
  platform: string;
  connectionState: string;
  /** 仅来自该连接已落库证据；没有证据时是 unknown，不按平台常量猜。 */
  profile: ConnectionProfile;
  models: ModelCatalogEntry[];
  notes: string[];
}

/** 只取路由已经做过可见性判断的字段，避免服务层重新推导团队边界。 */
export interface ModelCatalogConnection {
  id: string;
  agentId: string;
  platformId: string;
  state: string;
  capabilities: { model: CapabilityState };
}

const TEXT_LIMIT = 200;
const BILLING_SOURCES = new Set([
  'unknown',
  'platform-subscription',
  'harness-profile',
  'gateway-byok',
]);
const PROFILES = new Set<ConnectionProfile>(['native', 'custom-gateway']);
const TIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // 历史 detail 可能是普通文本，按“没有结构化证据”处理。
    return null;
  }
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= TEXT_LIMIT ? trimmed : null;
}

function observedAt(value: unknown): string | null {
  const parsed = text(value);
  return parsed && ISO_PATTERN.test(parsed) ? parsed : null;
}

/** 与 WorkBuddy 网关一致：hy4flash / hy4-flash 是同一实际模型。 */
function normalizedModel(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sameModel(a: string, b: string): boolean {
  return normalizedModel(a) === normalizedModel(b);
}

function tiers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (TIER_PATTERN.test(trimmed) && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out;
}

function price(value: unknown): ModelCatalogPrice | null {
  if (!isRecord(value)) return null;
  const input = value['inputPerMTok'];
  const output = value['outputPerMTok'];
  if (typeof input !== 'number' && typeof output !== 'number') return null;
  return {
    inputPerMTok: typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : null,
    outputPerMTok:
      typeof output === 'number' && Number.isFinite(output) && output >= 0 ? output : null,
  };
}

function billingSource(value: unknown, platform: string): string {
  const source = text(value);
  if (!source || !BILLING_SOURCES.has(source)) return 'unknown';
  // DSH 是 Harness：即使历史证据误带独立 DeepSeek API 价目，也不并入本接口。
  if (platform === 'deepseek-harness' || platform === 'dsh') {
    return source === 'harness-profile' ? source : 'unknown';
  }
  return source;
}

function addEvidence(entry: ModelCatalogEntry, evidence: ModelCatalogEvidence): void {
  if (
    entry.evidence.some(
      (item) =>
        item.kind === evidence.kind &&
        item.source === evidence.source &&
        item.observedAt === evidence.observedAt,
    )
  ) {
    return;
  }
  entry.evidence.push(evidence);
}

function touch(entry: ModelCatalogEntry, at: string | null): void {
  if (at && (!entry.lastObservedAt || at > entry.lastObservedAt)) entry.lastObservedAt = at;
}

/**
 * 字段级证据：undefined=本次未提供（保留旧值），null=明确清除，
 * 其它值=本次有效资料。这样部分刷新不会覆盖同一模型的其它字段。
 */
type Field<T> = T | null | undefined;

interface CapabilityRecord {
  modelId: string;
  /** 审计/投影的真实插入顺序；双键旧库按它回放字段级写入。 */
  rowId: number;
  /** 每条证据自带状态；只作用于该模型，不套用到连接上的其它模型。 */
  state: CapabilityState | null;
  alias: Field<string>;
  profile: Field<ConnectionProfile>;
  /** profile 自身写入/清除的时间；不随其它字段刷新而改变。 */
  profileAt: string | null;
  /** 同一时间内的持久写入顺序；由服务递增，旧库从审计事件 rowid 回填。 */
  profileSeq: number;
  profileTouched: boolean;
  tiers: Field<string[]>;
  billingSource: Field<string>;
  price: Field<ModelCatalogPrice>;
  /** true=新观测，false=明确失效，undefined=本次未说明。 */
  verified: boolean | undefined;
  observedAt: string | null;
  eventAt: string;
}

const CAPABILITY_PAGE_SIZE = 200;
/** 每次只带 50 个 runId 查询 run_events，但不丢掉第 51 个之后的关联运行。 */
const RUN_ID_PAGE_SIZE = 50;
const CAPABILITY_FIELDS = new Set<ModelCatalogClearableField>([
  'alias',
  'profile',
  'tiers',
  'billingSource',
  'price',
  'verification',
]);

function capabilityState(value: unknown): CapabilityState | null {
  const parsed = text(value);
  return parsed && CAPABILITY_STATES.includes(parsed as CapabilityState)
    ? (parsed as CapabilityState)
    : null;
}

function capabilityProfile(value: unknown): ConnectionProfile | null {
  const parsed = text(value);
  return parsed && PROFILES.has(parsed as ConnectionProfile) ? (parsed as ConnectionProfile) : null;
}

function profileSequence(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function fieldSet(value: unknown): Set<ModelCatalogClearableField> {
  const out = new Set<ModelCatalogClearableField>();
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (typeof item === 'string' && CAPABILITY_FIELDS.has(item as ModelCatalogClearableField)) {
      out.add(item as ModelCatalogClearableField);
    }
  }
  return out;
}

/** 投影表：每个连接 + 模型一行，已是字段级合并后的当前有效资料，无事件视窗。 */
function readCatalogProjections(db: DbHandle, connectionId: string): CapabilityRecord[] {
  const rows = db.sqlite
    .prepare(
      `SELECT rowid AS rowId, model_id AS modelId, state, alias, profile, profile_at AS profileAt,
              profile_seq AS profileSeq, tiers_json AS tiersJson,
              billing_source AS billingSource, price_json AS priceJson,
              verified, observed_at AS observedAt, event_at AS eventAt
         FROM agent_connection_model_catalog
        WHERE connection_id = ?`,
    )
    .all(connectionId) as Array<{
    rowId: number;
    modelId: string;
    state: string | null;
    alias: string | null;
    profile: string | null;
    profileAt: string | null;
    profileSeq: number;
    tiersJson: string | null;
    billingSource: string | null;
    priceJson: string | null;
    verified: number;
    observedAt: string | null;
    eventAt: string;
  }>;
  return rows.map((row) => ({
    modelId: row.modelId,
    rowId: row.rowId,
    state: capabilityState(row.state),
    alias: row.alias,
    profile: capabilityProfile(row.profile),
    profileAt: observedAt(row.profileAt),
    profileSeq: Number.isFinite(Number(row.profileSeq)) ? Number(row.profileSeq) : 0,
    profileTouched: observedAt(row.profileAt) !== null,
    tiers: parseArray(row.tiersJson) ?? [],
    billingSource: row.billingSource,
    price: parsePrice(row.priceJson),
    verified: row.verified === 1,
    observedAt: observedAt(row.observedAt),
    eventAt: row.eventAt,
  }));
}

function parseArray(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? tiers(parsed) : null;
  } catch {
    return null;
  }
}

function parsePrice(raw: string | null): ModelCatalogPrice | null {
  if (raw === null) return null;
  try {
    return price(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function parseCapabilityEvent(
  detail: Record<string, unknown>,
  eventAt: string,
  rowId = 0,
): CapabilityRecord | null {
  const raw = detail['modelCatalog'];
  if (!isRecord(raw)) return null;
  const schema = raw['schema'];
  if (schema !== MODEL_CATALOG_EVIDENCE_SCHEMA && schema !== MODEL_CATALOG_EVIDENCE_SCHEMA_V2) {
    return null;
  }
  const modelId = text(raw['modelId']);
  if (!modelId) return null;
  const observed = observedAt(raw['observedAt']);
  const state = capabilityState(detail['state'] ?? raw['state']);
  const v2 = schema === MODEL_CATALOG_EVIDENCE_SCHEMA_V2;
  const provided = v2 ? fieldSet(raw['provided']) : new Set<ModelCatalogClearableField>();
  const cleared = v2 ? fieldSet(raw['cleared']) : new Set<ModelCatalogClearableField>();
  const value = <T>(field: ModelCatalogClearableField, parsed: T | null): Field<T> => {
    if (cleared.has(field)) return null;
    if (provided.has(field)) return parsed;
    // v1 没有 provided/cleared：非空值才是正式证据，null/空数组视为省略。
    if (v2) return undefined;
    return parsed === null || (Array.isArray(parsed) && parsed.length === 0) ? undefined : parsed;
  };
  let verified: boolean | undefined;
  if (cleared.has('verification')) verified = false;
  else if (provided.has('verification')) verified = raw['verified'] === true && observed !== null;
  else if (!v2 && raw['verified'] === true && observed !== null) verified = true;
  const profileTouched = v2
    ? provided.has('profile') || cleared.has('profile')
    : capabilityProfile(raw['profile']) !== null;
  const profileAt = profileTouched ? (observedAt(raw['profileAt']) ?? eventAt) : null;
  // 新事件带服务写入的序号；旧事件用审计 rowid 作为同时间内的稳定顺序。
  const profileSeq = profileTouched ? profileSequence(raw['profileSeq']) || rowId : 0;
  return {
    modelId,
    rowId,
    state,
    alias: value('alias', text(raw['alias'])),
    profile: value('profile', capabilityProfile(raw['profile'])),
    profileAt,
    profileSeq,
    profileTouched,
    tiers: value('tiers', tiers(raw['tiers'])),
    billingSource: value('billingSource', text(raw['billingSource'])),
    price: value('price', price(raw['price'])),
    verified,
    observedAt: observed,
    eventAt,
  };
}

/**
 * 事件历史只用于证据列表和“投影缺失时”的旧库回退。
 * 用 rowid 游标分页流式扫描，不设固定 5000 条上限，也不因其它模型刷屏而丢证据。
 */
function readCapabilityRecords(db: DbHandle, connectionId: string): CapabilityRecord[] {
  const statement = db.sqlite.prepare(
    `SELECT rowid AS rowId, detail, created_at AS createdAt
       FROM agent_connection_events
      WHERE connection_id = ? AND kind = 'model' AND rowid > ?
      ORDER BY rowid ASC
      LIMIT ?`,
  );
  const out: CapabilityRecord[] = [];
  let lastRowId = 0;
  for (;;) {
    const rows = statement.all(connectionId, lastRowId, CAPABILITY_PAGE_SIZE) as Array<{
      rowId: number;
      detail: string;
      createdAt: string;
    }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      lastRowId = row.rowId;
      const detail = parseObject(row.detail);
      if (!detail) continue;
      const record = parseCapabilityEvent(
        detail,
        observedAt(row.createdAt) ?? row.createdAt,
        row.rowId,
      );
      if (record) out.push(record);
    }
    if (rows.length < CAPABILITY_PAGE_SIZE) break;
  }
  return out;
}

interface RuntimeReadback {
  modelId: string;
  alias: string | null;
  at: string;
}

function readRuntimeReadbacks(
  db: DbHandle,
  connectionId: string,
  lastRunId: string | null,
): RuntimeReadback[] {
  const runIds = new Set<string>();
  if (lastRunId) runIds.add(lastRunId);
  const eventRuns = db.sqlite
    .prepare(
      `SELECT DISTINCT run_id AS runId
         FROM agent_connection_events
        WHERE connection_id = ? AND run_id IS NOT NULL`,
    )
    .all(connectionId) as Array<{ runId: string }>;
  for (const row of eventRuns) runIds.add(row.runId);
  if (runIds.size === 0) return [];

  const orderedIds = [...runIds].sort();
  const out: RuntimeReadback[] = [];
  // 只查该连接登记过的 run；按批取，不让第 51 个之后的 run 被静默截断。
  for (let offset = 0; offset < orderedIds.length; offset += RUN_ID_PAGE_SIZE) {
    const ids = orderedIds.slice(offset, offset + RUN_ID_PAGE_SIZE);
    const placeholders = ids.map(() => '?').join(',');
    // 必须按 seq 看完一次运行的全部 model 事件：首帧 confirmed 不能掩盖终态 conflict。
    const rows = db.sqlite
      .prepare(
        `SELECT run_id AS runId, seq, payload, created_at AS createdAt
           FROM run_events
          WHERE type = 'model' AND run_id IN (${placeholders})
          ORDER BY run_id ASC, seq ASC`,
      )
      .all(...ids) as Array<{ runId: string; seq: number; payload: string; createdAt: string }>;

    const byRun = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byRun.get(row.runId) ?? [];
      list.push(row);
      byRun.set(row.runId, list);
    }

    const orderedRuns = [...byRun.entries()].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    for (const [, events] of orderedRuns) {
      let rejected = false;
      let candidate: RuntimeReadback | null = null;
      let candidateActual: string | null = null;
      for (const row of events) {
        const payload = parseObject(row.payload);
        if (!payload) continue;
        // echo/requested 不是实测；只有 actual（兼容旧键 upstream）才是上游回读。
        const actual = text(payload['actual']) ?? text(payload['upstream']);
        const echo = text(payload['echo']);
        const requested = text(payload['requested']);
        const state = text(payload['state']);
        const mode = text(payload['mode']);
        const conflict =
          payload['conflict'] === true ||
          state === 'conflict' ||
          Boolean(actual && echo && !sameModel(actual, echo));
        const terminalChange = Boolean(
          mode === 'new-terminal' &&
            candidateActual &&
            actual &&
            !sameModel(actual, candidateActual),
        );
        if (conflict || state === 'mismatch' || terminalChange) rejected = true;
        if (rejected || state !== 'confirmed' || !actual) continue;
        candidate = {
          modelId: actual,
          alias: requested && requested !== actual ? requested : null,
          at: observedAt(row.createdAt) ?? row.createdAt,
        };
        candidateActual = actual;
      }
      // 一次运行内出现冲突就整 run 作废；其它独立 run 不受影响。
      if (!rejected && candidate) out.push(candidate);
    }
  }
  return out;
}

function readConfiguredAliases(db: DbHandle, agentId: string): string[] {
  const row = db.sqlite
    .prepare(
      'SELECT model_ref AS modelRef, available_models AS availableModels FROM agents WHERE id = ?',
    )
    .get(agentId) as { modelRef: string | null; availableModels: string } | undefined;
  if (!row) return [];
  const out: string[] = [];
  const modelRef = text(row.modelRef);
  if (modelRef) out.push(modelRef);
  let parsed: unknown = [];
  try {
    parsed = JSON.parse(row.availableModels || '[]');
  } catch {
    parsed = [];
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const value = text(item);
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

/** 状态只取该模型自己的最新显式证据；连接级 model_state 不再套到每个模型上。 */
function capabilityStateOf(
  state: CapabilityState | null,
  hasObserved: boolean,
  hasRuntimeReadback: boolean,
  hasConfigured: boolean,
): CapabilityState {
  if (state === 'unavailable' || state === 'error') return state;
  // 运行回读是实测；显式 configured 只是能力登记，不能把实测降级为未验证。
  if (hasRuntimeReadback && hasObserved && state !== 'ready') return 'ready';
  if (state === 'configured') return 'configured';
  if (state === 'ready') return hasObserved ? 'ready' : 'configured';
  if (state === 'unverified') return hasObserved ? 'ready' : 'unverified';
  return hasObserved ? 'ready' : hasConfigured ? 'configured' : 'unverified';
}

/** 每个模型单独聚合，绝不跨模型借用字段或状态。 */
interface ModelAggregate {
  entry: ModelCatalogEntry;
  state: CapabilityState | null;
  hasConfigured: boolean;
  hasRuntimeReadback: boolean;
}

/**
 * 读取单个已授权连接的模型目录。调用方必须先通过 requireVisible 做可见性判断。
 * 只读 SQLite；不调用 vault、网关、适配器或任何上游。
 */
export function readAgentConnectionModelCatalog(
  db: DbHandle,
  connection: ModelCatalogConnection,
): AgentConnectionModelCatalogView {
  const platform = connection.platformId;
  const isCodex = platform === 'codex' || platform === 'codex-app-server';
  const isDsh = platform === 'deepseek-harness' || platform === 'dsh';
  const isWorkBuddy = isWorkBuddyPlatform(platform);
  // 投影是字段级合并后的当前值；事件只用于证据列表和旧库回退，
  // 因此其它模型无论写入多少条事件都不会让本模型的有效资料消失。
  const projections = readCatalogProjections(db, connection.id);
  const capabilityRecords = readCapabilityRecords(db, connection.id);
  // 旧库可能已经把同一实际模型写成两条投影。写入端已统一别名，但兼容旧库时
  // 必须按审计的真实写入顺序逐字段重放，不能按主键字典序取其中一行的当前值。
  const rawKeysByCanonical = new Map<string, Set<string>>();
  for (const record of [...projections, ...capabilityRecords]) {
    const key = canonicalModelId(platform, record.modelId);
    const keys = rawKeysByCanonical.get(key) ?? new Set<string>();
    keys.add(record.modelId);
    rawKeysByCanonical.set(key, keys);
  }
  const splitModels = new Set(
    [...rawKeysByCanonical].filter(([, keys]) => keys.size > 1).map(([key]) => key),
  );
  const replayedModels = new Set(
    capabilityRecords
      .filter((record) => splitModels.has(canonicalModelId(platform, record.modelId)))
      .map((record) => canonicalModelId(platform, record.modelId)),
  );
  const projectedModels = new Set(
    projections.map((record) => canonicalModelId(platform, record.modelId)),
  );
  const runtime = readRuntimeReadbacks(db, connection.id, readLastRunId(db, connection.id));

  // WorkBuddy 的执行模型只能来自该连接的有效记录，不读 agent 常量或 UI 配置。
  const configured = isCodex || isDsh ? readConfiguredAliases(db, connection.agentId) : [];
  const byId = new Map<string, ModelAggregate>();

  const ensure = (modelId: string): ModelAggregate => {
    const key = canonicalModelId(platform, modelId);
    const existing = byId.get(key);
    if (existing) return existing;
    const created: ModelAggregate = {
      entry: {
        modelId: key,
        configuredAlias: null,
        observedModel: null,
        capabilityState: 'unverified',
        tiers: [],
        billingSource: 'unknown',
        price: null,
        lastObservedAt: null,
        evidence: [],
      },
      state: null,
      hasConfigured: false,
      hasRuntimeReadback: false,
    };
    byId.set(key, created);
    return created;
  };

  for (const alias of configured) {
    const aggregate = ensure(alias);
    aggregate.hasConfigured = true;
    // agents.model_ref / available_models 是模型 ID 而非别名；有显式别名时另填 configuredAlias。
    addEvidence(aggregate.entry, {
      kind: 'configuration',
      source: 'agents.model',
      observedAt: null,
    });
  }

  let profile: ConnectionProfile = 'unknown';
  let profileAt = '';
  let profileSeq = 0;
  const applyRecord = (record: CapabilityRecord, useValues: boolean, useProfile: boolean): void => {
    const aggregate = ensure(record.modelId);
    const { entry } = aggregate;
    const at = record.observedAt ?? record.eventAt;
    aggregate.hasConfigured = true;
    // profile 只看它自己的最近一次写入/清除；同时间按持久序号决定先后，
    // 被投影覆盖的模型不再从旧事件复活。
    if (useProfile && record.profileTouched && record.profileAt) {
      const later =
        record.profileAt > profileAt ||
        (record.profileAt === profileAt && record.profileSeq > profileSeq);
      if (later) {
        profile = record.profile ?? 'unknown';
        profileAt = record.profileAt;
        profileSeq = record.profileSeq;
      }
    }
    if (useValues) {
      if (record.state) aggregate.state = record.state;
      if (record.alias !== undefined) entry.configuredAlias = record.alias;
      if (record.tiers !== undefined) {
        entry.tiers = record.tiers && record.tiers.length > 0 ? [...record.tiers] : [];
      }
      if (record.billingSource !== undefined) {
        entry.billingSource = record.billingSource
          ? billingSource(record.billingSource, platform)
          : 'unknown';
      }
      if (record.price !== undefined) entry.price = isDsh ? null : record.price;
      if (record.verified === true) {
        entry.observedModel = entry.modelId;
        // 观测时间只来自证据本身，不用事件写入时间刷新旧实测。
        touch(entry, record.observedAt);
      } else if (record.verified === false) {
        entry.observedModel = null;
        entry.lastObservedAt = null;
      }
    }
    addEvidence(entry, {
      kind: 'capability',
      source: 'agentConnection.modelEvent',
      observedAt: at,
    });
  };

  for (const record of [...projections].sort((a, b) =>
    a.eventAt < b.eventAt ? -1 : a.eventAt > b.eventAt ? 1 : a.rowId - b.rowId,
  )) {
    // 双键旧库且已有审计时，投影只是某一原始键的当前值，不能用它覆盖重放结果。
    if (replayedModels.has(canonicalModelId(platform, record.modelId))) continue;
    applyRecord(record, true, true);
  }
  for (const record of capabilityRecords) {
    const key = canonicalModelId(platform, record.modelId);
    if (splitModels.has(key)) {
      // capabilityRecords 按 rowid 升序，即真实写入顺序；逐字段应用写入/清除/状态。
      applyRecord(record, true, true);
      continue;
    }
    // 已有投影的模型以投影为准；事件仍进证据列表，但不回写字段或 profile。
    const projected = projectedModels.has(key);
    applyRecord(record, !projected, !projected);
  }

  for (const readback of runtime) {
    const aggregate = ensure(readback.modelId);
    const { entry } = aggregate;
    aggregate.hasRuntimeReadback = true;
    entry.observedModel = entry.modelId;
    if (readback.alias && !entry.configuredAlias) entry.configuredAlias = readback.alias;
    touch(entry, readback.at);
    addEvidence(entry, {
      kind: 'runtime-readback',
      source: 'run.model.confirmed',
      observedAt: readback.at,
    });
  }

  const models = [...byId.values()]
    .map(({ entry, state, hasConfigured, hasRuntimeReadback }) => ({
      ...entry,
      capabilityState: capabilityStateOf(
        state,
        Boolean(entry.observedModel),
        hasRuntimeReadback,
        hasConfigured,
      ),
      tiers: [...entry.tiers].sort(),
      evidence: [...entry.evidence].sort((a, b) => {
        if (a.source !== b.source) return a.source < b.source ? -1 : 1;
        const left = a.observedAt ?? '';
        const right = b.observedAt ?? '';
        return left < right ? -1 : left > right ? 1 : 0;
      }),
    }))
    .sort((a, b) => (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));
  const notes: string[] = [];
  if (!isCodex && !isWorkBuddy && !isDsh)
    notes.push('本接口仅覆盖 Codex、WorkBuddy、DeepSeekHarness 三种连接');
  if (isCodex && profile === 'unknown')
    notes.push('未取得可信的 Codex profile 证据（transport 本身不算）');
  if (models.length === 0) notes.push('该连接没有可读取的模型证据');
  if (models.length > 0 && models.every((item) => item.tiers.length === 0))
    notes.push('未取得可用推理档位证据');
  if (models.length > 0 && models.every((item) => item.billingSource === 'unknown'))
    notes.push('未取得计费来源证据');

  return {
    connectionId: connection.id,
    platform,
    connectionState: connection.state,
    profile,
    models,
    notes,
  };
}

export type ModelStateOrigin = 'capability' | 'structured' | 'none';

/**
 * 连接级 model 状态的最近一次写入来源。
 * recordCapability/probe 写的是 {state,detail} 自由文本事件，必须直接采用它写入的
 * model_state；recordModelEvidence 写的是带 modelCatalog.schema 的结构化事件，
 * 才由逐模型摘要决定。按事件 rowid（持久写入顺序）判断，重启后依然成立。
 */
export function readModelStateOrigin(db: DbHandle, connectionId: string): ModelStateOrigin {
  const row = db.sqlite
    .prepare(
      `SELECT detail FROM agent_connection_events
        WHERE connection_id = ? AND kind = 'model'
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(connectionId) as { detail: string } | undefined;
  if (!row) return 'none';
  const detail = parseObject(row.detail);
  if (!detail) return 'capability';
  const catalog = detail['modelCatalog'];
  if (
    isRecord(catalog) &&
    (catalog['schema'] === MODEL_CATALOG_EVIDENCE_SCHEMA ||
      catalog['schema'] === MODEL_CATALOG_EVIDENCE_SCHEMA_V2)
  ) {
    return 'structured';
  }
  return 'capability';
}

/**
 * 只有真实存在双键旧库才需要全量回放。新写入已按平台确认别名规范化，(connection, model)
 * 投影天然唯一；这个检查只读每模型一行的投影表，不扫描全部历史事件。
 */
export function hasSplitModelKeys(db: DbHandle, connectionId: string, platform: string): boolean {
  const rows = db.sqlite
    .prepare('SELECT model_id AS modelId FROM agent_connection_model_catalog WHERE connection_id = ?')
    .all(connectionId) as Array<{ modelId: string }>;
  const seen = new Set<string>();
  for (const row of rows) {
    const key = canonicalModelId(platform, row.modelId);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * 连接级 model 摘要与模型目录共用同一套别名回放语义。
 * 旧库双键（hy4-flash / hy4flash）只算一个模型；不同真实模型仍按
 * error > unavailable > ready > configured 的原有优先级汇总。
 * 没有任何结构化模型证据时保留连接自身记录的状态，避免改动旧 probe 行为。
 */
export function summarizeModelStates(
  db: DbHandle,
  connection: {
    id: string;
    agentId: string;
    platformId: string;
    state: string;
  },
  fallback: CapabilityState,
): CapabilityState {
  const hasProjection = db.sqlite
    .prepare(
      'SELECT 1 AS found FROM agent_connection_model_catalog WHERE connection_id = ? LIMIT 1',
    )
    .get(connection.id);
  const hasEvidenceEvent = db.sqlite
    .prepare(
      `SELECT 1 AS found FROM agent_connection_events
        WHERE connection_id = ? AND kind = 'model' AND json_valid(detail)
          AND json_extract(detail, '$.modelCatalog.schema') IN (?, ?)
        LIMIT 1`,
    )
    .get(connection.id, MODEL_CATALOG_EVIDENCE_SCHEMA, MODEL_CATALOG_EVIDENCE_SCHEMA_V2);
  if (!hasProjection && !hasEvidenceEvent) return fallback;
  const catalog = readAgentConnectionModelCatalog(db, {
    ...connection,
    capabilities: { model: fallback },
  });
  const states = catalog.models.map((model) => model.capabilityState);
  for (const state of ['error', 'unavailable', 'ready', 'configured'] as const) {
    if (states.includes(state)) return state;
  }
  return states.length > 0 ? 'unverified' : fallback;
}

/** 只取已登记 run；旧库无 last_run_id 字段时返回 null。 */
function readLastRunId(db: DbHandle, connectionId: string): string | null {
  const row = db.sqlite
    .prepare('SELECT last_run_id AS lastRunId FROM agent_connections WHERE id = ?')
    .get(connectionId) as { lastRunId: string | null } | undefined;
  return row?.lastRunId ?? null;
}
