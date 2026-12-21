import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { ProviderDefinition } from '@daex/core';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import { SecretVaultError, type SecretVault } from '../secrets/vault.ts';
import {
  listUpstreamModels,
  probeProvider,
  type ListModelsResult,
  type ProbeDeps,
  type ProbeError,
  type ProbeResult,
} from '../providers/probe.ts';
import {
  capabilitiesFor,
  credentialForProtocol,
  isSelfHostedProtocol,
  selfHostedHint,
  SELF_HOSTED_PROFILES,
  type ConnectionCapabilities,
} from '../../lib/self-hosted.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { resolveRole } from '../authz/policy.ts';
import type { DeviceService } from '../devices/service.ts';
import {
  assertConnectionDevice,
  assertDeviceOwnership,
  type DeviceAccessDeps,
  type RequestDeviceContext,
} from '../devices/connection-access.ts';
import { probeBackendCapabilities, type BackendCapabilities } from '../../lib/self-hosted-capabilities.ts';
import { joinUpstreamUrl, validateUpstreamBaseUrl } from '../../lib/upstream-url.ts';
import {
  ModelConnectionStore,
  type ConnectionPatch,
  type ConnectionProtocol,
  type ConnectionRecord,
  type ConnectionScope,
} from './store.ts';

/** vault 中连接凭据的固定命名空间；label = `${ownerKey}:${connectionId}`。 */
export const CONNECTION_VAULT_PROVIDER = 'model-connection';
const LOCAL_ACTOR = 'local-user';

export interface ModelConnectionView extends ConnectionRecord {
  credential: {
    id: string;
    provider: string;
    label: string;
    masked: string;
    last4: string;
    updatedAt: string;
    version: number;
  } | null;
}

/** TAN-11053：模型发现结果；capabilities 是协议文档事实，不是真实模型探测结论。 */
export interface ConnectionModelsResult {
  ok: boolean;
  protocol: ConnectionProtocol;
  endpoints: { models: string; chat: string };
  modelNaming: string;
  capabilities: ConnectionCapabilities | null;
  /** 真实后端回读的能力；回读失败时为 null，不冒充已探测。 */
  backendCapabilities: BackendCapabilities | null;
  latencyMs: number;
  models: ListModelsResult['models'];
  skipped?: number;
  error?: ProbeError;
}

export interface CreateConnectionInput {
  name: string;
  scope: ConnectionScope;
  protocol: ConnectionProtocol;
  baseUrl: string;
  credential: string;
  modelAliases?: Record<string, string>;
  /** 非空表示回环地址属于该设备，所有上游请求都经设备隧道。 */
  deviceId?: string | null;
}

export interface ModelConnectionServiceDeps {
  db: () => DbHandle;
  vault: () => SecretVault;
  now?: () => Date;
  trustedHosts?: readonly string[];
  probe?: typeof probeProvider;
  listModels?: typeof listUpstreamModels;
  probeDeps?: ProbeDeps;
  devices?: () => DeviceService;
  deviceAccess?: DeviceAccessDeps;
  /** 设备隧道 HTTP 代理；仅对绑定设备的连接使用。 */
  deviceFetch?: (
    deviceId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => Promise<Response>;
}

export interface ConnectionOwnerContext {
  actorId: string | null;
  teamId: string | null;
  /** 服务端计算出的可访问 owner_key；不信任前端传入。 */
  ownerKeys: string[];
}

/**
 * TAN-11053：ollama/lmstudio 使用 OpenAI 兼容协议；无 Key 时统一写占位凭据，
 * 探测与网关 translator 都识别占位值并不下发 Authorization；若用户填了 Key 则照常 Bearer。
 */
const PROTOCOLS: Record<
  ConnectionProtocol,
  { authStyle: 'bearer' | 'header'; authHeader?: string }
> = {
  'openai-compatible': { authStyle: 'bearer' },
  anthropic: { authStyle: 'header', authHeader: 'x-api-key' },
  google: { authStyle: 'header', authHeader: 'x-goog-api-key' },
  dashscope: { authStyle: 'bearer' },
  ollama: { authStyle: 'bearer' },
  lmstudio: { authStyle: 'bearer' },
};

function isProtocol(value: string): value is ConnectionProtocol {
  return Object.prototype.hasOwnProperty.call(PROTOCOLS, value);
}

function normalizeAliases(input: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [alias, model] of Object.entries(input ?? {})) {
    const key = alias.trim();
    const value = model.trim();
    if (!key || key.length > 200 || !value || value.length > 200) {
      throw appError('VALIDATION_ERROR', '模型别名的 key/value 必须为 1..200 字符');
    }
    out[key] = value;
  }
  return out;
}

function headerTeam(request: FastifyRequest): string | null {
  const value = request.headers['x-daex-team'];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** 只接受 `team:<非空 ID>`，不能把 `team:` / 纯空白当成合法团队 owner。 */
function teamIdFromOwnerKey(ownerKey: string): string | null {
  if (!ownerKey.startsWith('team:')) return null;
  const teamId = ownerKey.slice('team:'.length);
  return teamId.trim() ? teamId : null;
}

/**
 * 从 JWT + 团队头解析连接作用域。无 JWT 的本地静态 token 模式只允许个人连接。
 * 团队头存在时必须校验真实成员关系，不能靠前端过滤或请求体里的 teamId。
 */
export function resolveConnectionOwner(
  db: DbHandle,
  auth: AuthzRoutesDeps['auth'],
  request: FastifyRequest,
  options: { deviceWide?: boolean } = {},
): ConnectionOwnerContext {
  const actor = actorIdFromRequest(request, auth);
  const team = headerTeam(request);
  const deviceWide = Boolean(options.deviceWide);
  const withDeviceOwners = (base: string[]): string[] => {
    if (!deviceWide) return base;
    try {
      const rows = db.sqlite
        .prepare('SELECT DISTINCT owner_key AS ownerKey FROM model_connections')
        .all() as Array<{ ownerKey: string }>;
      return [...new Set([...base, ...rows.map((row) => row.ownerKey).filter(Boolean)])];
    } catch {
      return base;
    }
  };
  if (!actor) {
    if (team && !deviceWide) throw appError('UNAUTHORIZED', '需要登录');
    return {
      actorId: null,
      teamId: null,
      ownerKeys: withDeviceOwners([`personal:${LOCAL_ACTOR}`]),
    };
  }
  if (team) {
    const member = Boolean(resolveRole(db, team, actor));
    if (!member && !deviceWide) throw appError('FORBIDDEN', '不是该团队成员');
    return {
      actorId: actor,
      teamId: member ? team : null,
      ownerKeys: withDeviceOwners(member ? [`personal:${actor}`, `team:${team}`] : [`personal:${actor}`]),
    };
  }
  const teams = db.sqlite
    .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ?')
    .all(actor) as Array<{ teamId: string }>;
  return {
    actorId: actor,
    teamId: null,
    ownerKeys: withDeviceOwners([`personal:${actor}`, ...teams.map((row) => `team:${row.teamId}`)]),
  };
}

/** `/v1` 用连接标识时的 owner_key，取自已验证的范围。 */
export function gatewayOwnerKey(ctx: Pick<ConnectionOwnerContext, 'actorId' | 'teamId'>): string {
  return ctx.teamId ? `team:${ctx.teamId}` : `personal:${ctx.actorId ?? LOCAL_ACTOR}`;
}

export class ModelConnectionService {
  private readonly deps: ModelConnectionServiceDeps;
  private readonly store: ModelConnectionStore;
  private readonly now: () => Date;

  constructor(deps: ModelConnectionServiceDeps) {
    this.deps = deps;
    this.store = new ModelConnectionStore(deps.db());
    this.now = deps.now ?? (() => new Date());
  }

  list(ownerKeys: readonly string[]): ModelConnectionView[] {
    return this.store.list(ownerKeys).map((record) => this.view(record));
  }

  create(ownerKey: string, input: CreateConnectionInput, actorId?: string | null): ModelConnectionView {
    const name = input.name.trim();
    if (!name || name.length > 80) throw appError('VALIDATION_ERROR', '连接名称长度必须为 1..80');
    if (!isProtocol(input.protocol)) throw appError('VALIDATION_ERROR', '不支持的协议');
    const scope = input.scope;
    if (scope !== 'personal' && scope !== 'team') {
      throw appError('VALIDATION_ERROR', 'scope 只能是 personal 或 team');
    }
    const teamId = scope === 'team' ? teamIdFromOwnerKey(ownerKey) : null;
    if (scope === 'team' && !teamId) {
      throw appError('VALIDATION_ERROR', '团队连接必须提供非空的团队 ID 并验证成员关系');
    }
    if (scope === 'personal' && !ownerKey.startsWith('personal:')) {
      throw appError('UNAUTHORIZED', '需要登录');
    }
    const checked = validateUpstreamBaseUrl(input.baseUrl, this.deps.trustedHosts ?? []);
    if (!checked.ok || !checked.root) {
      throw appError('VALIDATION_ERROR', checked.message ?? 'baseUrl 不合法');
    }
    // TAN-11053：本机/Ollama/LM Studio 允许无 Key；vault 仍保存固定占位值，
    // 网关识别占位值后不下发 Authorization 头。需鉴权的协议仍强制 8..4096。
    const credential = credentialForProtocol(input.protocol, input.credential);
    if (credential.length < 8 || credential.length > 4096) {
      throw appError('VALIDATION_ERROR', '凭据长度必须为 8..4096；本机/Ollama/LM Studio 可留空');
    }
    const aliases = normalizeAliases(input.modelAliases);
    const deviceId = input.deviceId?.trim() || null;
    if (deviceId) {
      if (!this.deps.devices) throw appError('VALIDATION_ERROR', '服务端未启用设备归属校验');
      const device = this.deps.devices().get(deviceId);
      if (!device) throw appError('NOT_FOUND', '设备不存在');
      assertDeviceOwnership(device, {
        actorId:
          actorId ?? (ownerKey.startsWith('personal:') ? ownerKey.slice('personal:'.length) : null),
        teamId: scope === 'team' ? teamId : null,
        scope,
      });
    }
    const timestamp = this.now().toISOString();
    const id = randomUUID();
    const label = `${ownerKey}:${id}`;
    const vault = this.deps.vault();

    let keyId: string;
    try {
      keyId = vault.create({
        provider: CONNECTION_VAULT_PROVIDER,
        label,
        secret: credential,
      }).id;
    } catch (error) {
      throw this.vaultFailure(error);
    }
    try {
      const record = this.store.insert({
        id,
        name,
        scope,
        ownerKey,
        teamId,
        protocol: input.protocol,
        baseUrl: checked.root,
        ...(deviceId ? { deviceId } : {}),
        credentialRef: keyId,
        modelAliases: aliases,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return this.view(record);
    } catch (error) {
      // 补偿：连接落库失败时不能留下孤立凭据。
      try {
        vault.remove(keyId);
      } catch {
        /* 保留原始错误 */
      }
      if (isUniqueViolation(error)) {
        throw appError('CONFLICT', '同一作用域下连接名称已存在');
      }
      throw error;
    }
  }

  update(
    ownerKeys: readonly string[],
    id: string,
    patch: ConnectionPatch,
    actorId?: string | null,
  ): ModelConnectionView {
    const current = this.owned(ownerKeys, id);
    const next: ConnectionPatch = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 80) throw appError('VALIDATION_ERROR', '连接名称长度必须为 1..80');
      next.name = name;
    }
    if (patch.protocol !== undefined) {
      if (!isProtocol(patch.protocol)) throw appError('VALIDATION_ERROR', '不支持的协议');
      next.protocol = patch.protocol;
    }
    if (patch.baseUrl !== undefined) {
      const checked = validateUpstreamBaseUrl(patch.baseUrl, this.deps.trustedHosts ?? []);
      if (!checked.ok || !checked.root) {
        throw appError('VALIDATION_ERROR', checked.message ?? 'baseUrl 不合法');
      }
      next.baseUrl = checked.root;
    }
    if (patch.deviceId !== undefined) {
      const deviceId = patch.deviceId?.trim() || null;
      if (deviceId) {
        if (!this.deps.devices) throw appError('VALIDATION_ERROR', '服务端未启用设备归属校验');
        const device = this.deps.devices().get(deviceId);
        if (!device) throw appError('NOT_FOUND', '设备不存在');
        assertDeviceOwnership(device, {
          actorId: actorId ?? null,
          teamId: current.teamId,
          scope: current.scope,
        });
      }
      next.deviceId = deviceId;
    }
    if (patch.modelAliases !== undefined) next.modelAliases = normalizeAliases(patch.modelAliases);
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    const record = this.store.patch(current.ownerKey, id, next, this.now().toISOString());
    return this.view(record);
  }

  /** 轮换通过 vault 原地更新密文，credentialRef 不变，版本递增。 */
  rotate(ownerKeys: readonly string[], id: string, credential: string): ModelConnectionView {
    const current = this.owned(ownerKeys, id);
    this.assertCredential(current);
    const next = credentialForProtocol(current.protocol, credential);
    if (next.length < 8 || next.length > 4096) {
      throw appError('VALIDATION_ERROR', '凭据长度必须为 8..4096；本机/Ollama/LM Studio 可留空');
    }
    try {
      this.deps.vault().rotate(current.credentialRef, next);
    } catch (error) {
      throw this.vaultFailure(error);
    }
    return this.view(this.store.findById(id) as ConnectionRecord);
  }

  /** 测试连接：优先用已存凭据；内联凭据仅用于本次探测，不落库。 */
  async test(
    ownerKeys: readonly string[],
    id: string,
    inlineCredential?: string,
    context?: RequestDeviceContext | null,
  ): Promise<{ result: ProbeResult; connection: ModelConnectionView }> {
    const current = this.owned(ownerKeys, id);
    assertConnectionDevice(current, context ?? null);
    const credential = await this.credentialFor(current, inlineCredential);
    const probe = this.deps.probe ?? probeProvider;
    const result = await probe(
      { provider: this.providerDefinition(current), apiKey: credential },
      this.probeDepsFor(current),
    );
    const safe = this.safeProbeResult(result, current.protocol);
    const record = this.store.setProbe(
      current.ownerKey,
      id,
      {
        status: safe.ok ? 'ok' : 'error',
        latencyMs: safe.latencyMs,
        model: safe.model ?? null,
        error: safe.error ? `${safe.error.code}: ${safe.error.message}` : null,
        probedAt: this.now().toISOString(),
      },
      this.now().toISOString(),
    );
    return { result: safe, connection: this.view(record) };
  }

  /**
   * TAN-11053：从自托管端点的 `/models` 发现完整模型清单。
   * 只读探测，不写入 model_aliases；调用方可按返回的 id 自行设置别名。
   */
  async listModels(
    ownerKeys: readonly string[],
    id: string,
    inlineCredential?: string,
    context?: RequestDeviceContext | null,
  ): Promise<ConnectionModelsResult> {
    const current = this.owned(ownerKeys, id);
    assertConnectionDevice(current, context ?? null);
    const credential = await this.credentialFor(current, inlineCredential);
    const probeDeps = this.probeDepsFor(current);
    const list = this.deps.listModels ?? listUpstreamModels;
    const result = await list(
      { provider: this.providerDefinition(current), apiKey: credential },
      probeDeps,
    );
    const safe = this.safeListResult(result, current.protocol);
    const profile = isSelfHostedProtocol(current.protocol)
      ? SELF_HOSTED_PROFILES[current.protocol]
      : null;
    // 能力后端回读：只对自托管协议尝试；失败保留 documented 说明，不标成已探测。
    let backendCapabilities: BackendCapabilities | null = null;
    if (safe.ok && profile) {
      backendCapabilities = await probeBackendCapabilities({
        protocol: current.protocol,
        baseUrl: current.baseUrl,
        apiKey: credential,
        models: safe.models.map((item) => item.id),
        fetchImpl: probeDeps.fetchImpl ?? fetch,
      });
    }
    return {
      ...safe,
      protocol: current.protocol,
      endpoints: {
        models: joinUpstreamUrl(current.baseUrl, 'models'),
        chat: joinUpstreamUrl(current.baseUrl, 'chat/completions'),
      },
      modelNaming:
        profile?.modelNaming ?? '由上游定义；建议使用 /models 返回的 id，或配置 modelAliases 别名',
      capabilities: capabilitiesFor(current.protocol),
      backendCapabilities,
    };
  }

  /** 绑定设备的连接：探测请求走设备隧道，绝不在服务端本机访问其回环地址。 */
  private probeDepsFor(record: ConnectionRecord): ProbeDeps {
    const base = this.deps.probeDeps ?? {};
    if (!record.deviceId) return base;
    const deviceFetch = this.deps.deviceFetch;
    if (!deviceFetch) throw appError('SERVICE_UNAVAILABLE', '设备模型隧道不可用');
    const deviceId = record.deviceId;
    return {
      ...base,
      fetchImpl: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        deviceFetch(deviceId, input, init),
    };
  }

  disable(ownerKeys: readonly string[], id: string): ModelConnectionView {
    return this.update(ownerKeys, id, { enabled: false });
  }

  remove(ownerKeys: readonly string[], id: string): void {
    const current = this.owned(ownerKeys, id);
    this.assertCredential(current);
    this.deps.vault().remove(current.credentialRef);
    this.store.remove(current.ownerKey, id);
  }

  /** 网关只读视图：仅返回启用连接，凭据仍由 resolveCredential 按 ownerKey 校验后取。 */
  forGateway(ownerKey: string): Array<{
    id: string;
    name: string;
    protocol: string;
    baseUrl: string;
    deviceId: string | null;
    credentialRef: string;
    modelAliases: Record<string, string>;
    enabled: boolean;
  }> {
    return this.store
      .list([ownerKey])
      .filter((record) => record.enabled)
      .map((record) => ({
        id: record.id,
        name: record.name,
        protocol: record.protocol,
        baseUrl: record.baseUrl,
        deviceId: record.deviceId,
        credentialRef: record.credentialRef,
        modelAliases: record.modelAliases,
        enabled: record.enabled,
      }));
  }

  resolveCredential(ownerKey: string, connectionId: string): string {
    const record = this.store.get(ownerKey, connectionId);
    if (!record || !record.enabled) throw appError('NOT_FOUND', '连接不存在或已停用');
    this.assertCredential(record);
    try {
      return this.deps.vault().resolve(record.credentialRef);
    } catch (error) {
      throw this.vaultFailure(error);
    }
  }

  /** 供网关按 ownerKey 解析连接凭据的便捷入口。 */
  resolveGatewayCredential(
    ownerKey: string,
    connection: { id: string; credentialRef: string },
  ): string {
    const record = this.store.get(ownerKey, connection.id);
    if (!record || record.credentialRef !== connection.credentialRef) {
      throw appError('NOT_FOUND', '连接不存在或凭据已变更');
    }
    return this.resolveCredential(ownerKey, connection.id);
  }

  /** 供地址拼接回归：返回实际探测 URL，不发请求。 */
  probeUrl(baseUrl: string): string {
    return joinUpstreamUrl(baseUrl, 'models');
  }

  private owned(ownerKeys: readonly string[], id: string): ConnectionRecord {
    const record = this.store.findById(id);
    if (!record || !ownerKeys.includes(record.ownerKey)) {
      throw appError('NOT_FOUND', '连接不存在');
    }
    return record;
  }

  /** 已存凭据优先，内联凭据只在本次请求内使用；免密协议把空值换成占位值。 */
  private async credentialFor(record: ConnectionRecord, inline?: string): Promise<string> {
    let credential = inline;
    if (credential === undefined) {
      this.assertCredential(record);
      try {
        credential = this.deps.vault().resolve(record.credentialRef);
      } catch (error) {
        throw this.vaultFailure(error);
      }
    }
    const normalized = credentialForProtocol(record.protocol, credential);
    if (!normalized) {
      throw appError('VALIDATION_ERROR', '该连接需要凭据；本机/Ollama/LM Studio 可留空');
    }
    return normalized;
  }

  /** 合成只读 ProviderDefinition，复用统一探测/发现的地址与鉴权逻辑。 */
  private providerDefinition(record: ConnectionRecord): ProviderDefinition {
    const meta = PROTOCOLS[record.protocol];
    return {
      id: 'custom',
      name: record.name,
      baseUrl: record.baseUrl,
      authStyle: meta.authStyle,
      ...(meta.authHeader ? { authHeader: meta.authHeader } : {}),
      docsUrl: isSelfHostedProtocol(record.protocol)
        ? SELF_HOSTED_PROFILES[record.protocol].docsUrl
        : 'https://example.invalid/docs',
      models: [
        {
          id: 'probe-model',
          name: 'probe-model',
          contextWindow: 128000,
          price: { inputPerMTok: 0, outputPerMTok: 0 },
          capabilities: ['stream'],
        },
      ],
      custom: true,
    };
  }

  private safeProbeResult(result: ProbeResult, protocol: ConnectionProtocol): ProbeResult {
    if (!result.error) return result;
    return {
      ...result,
      error: {
        ...result.error,
        message: redactSecrets(result.error.message),
        hint: this.safeHint(result.error, protocol),
      },
    };
  }

  private safeListResult(result: ListModelsResult, protocol: ConnectionProtocol): ListModelsResult {
    return {
      ...result,
      ...(result.error
        ? {
            error: {
              ...result.error,
              message: redactSecrets(result.error.message),
              hint: this.safeHint(result.error, protocol),
            },
          }
        : {}),
    };
  }

  private safeHint(error: ProbeError, protocol: ConnectionProtocol): string {
    const parts = [redactSecrets(error.hint)];
    const extra = selfHostedHint(protocol, error.code);
    if (extra) parts.push(extra);
    return parts.filter(Boolean).join('；');
  }

  private assertCredential(record: ConnectionRecord): void {
    let key;
    try {
      key = this.deps.vault().get(record.credentialRef);
    } catch (error) {
      throw this.vaultFailure(error);
    }
    if (key.provider !== CONNECTION_VAULT_PROVIDER || key.label !== `${record.ownerKey}:${record.id}`) {
      // TAN-11081：历史迁移连接复用旧 provider vault key（provider=旧 provider 名，
      // label 没有 owner 前缀）。只放行迁移台账明确登记的引用，普通连接仍严格校验命名空间。
      if (!record.id.startsWith('legacy-model:') || !this.isMigratedCredential(record.id, key.provider)) {
        throw appError('NOT_FOUND', '连接凭据不存在或归属不匹配');
      }
    }
  }

  /** 只有 0051 台账记录过的 (目标连接, 旧 provider) 才允许复用旧凭据。 */
  private isMigratedCredential(connectionId: string, provider: string): boolean {
    try {
      return Boolean(
        this.deps
          .db()
          .sqlite.prepare(
            "SELECT 1 FROM legacy_migration_ledger WHERE kind = 'model' AND target_id = ? AND source_id = ?",
          )
          .get(connectionId, provider),
      );
    } catch {
      return false;
    }
  }

  private view(record: ConnectionRecord): ModelConnectionView {
    let credential: ModelConnectionView['credential'] = null;
    try {
      const key = this.deps.vault().get(record.credentialRef);
      credential = {
        id: key.id,
        provider: key.provider,
        label: key.label,
        masked: key.masked,
        last4: key.last4,
        updatedAt: key.updatedAt,
        version: key.version,
      };
    } catch {
      // 凭据被单独删除时连接仍可读，但标记 credential=null。
    }
    return { ...record, credential };
  }

  private vaultFailure(error: unknown): never {
    if (error instanceof SecretVaultError) {
      if (error.code === 'key_missing') throw appError('NOT_FOUND', '连接凭据不存在');
      if (error.code === 'key_exists') throw appError('CONFLICT', '连接凭据已存在');
      throw appError('VALIDATION_ERROR', error.message);
    }
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    String((error as { code?: unknown }).code).startsWith('SQLITE_CONSTRAINT')
  );
}

