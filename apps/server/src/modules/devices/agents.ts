/**
 * 设备侧 Agent 发现 API（TAN-9893 / M8-2 / AND-4）。
 *
 * GET  /api/devices/:id/agents?refresh=1  → 探测结果（30s 缓存，5s 超时）
 * POST /api/devices/:id/agents           → 新建占位 Agent 记录（status=ok, placeholder=true）
 *
 * AND-4：
 * - 管理接口必须与 /api/devices 使用同一身份/团队范围；跨团队按 404；
 * - 设备离线或已吊销 → 409 DEVICE_OFFLINE，即使有旧缓存也不返回；
 * - 可选模型 = 实时探测 ∪ 最近一次 PC 上报 ∪ 已绑定 Agent 的 available_models；
 * - 实时探测成功后写入 device_agent_capabilities，PC 掉线时仍可在设备详情看到最近能力。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import {
  MemoryProbeCache,
  probeAgents,
  type AgentKind,
  type AgentProbe,
  type ProbeExec,
} from '@daex/device-agent/probe';
import { execFile } from 'node:child_process';
import type { TunnelRegistry } from './tunnel.ts';
import {
  scopeForOwner,
  type AgentCapabilityKind,
  type AgentCapabilityView,
  type DeviceMcpEvidence,
  type DeviceOwner,
  type DeviceService,
} from './service.ts';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const defaultExec: ProbeExec = async (command: string, args: string[]) => {
  const result = await execFileAsync(command, args, { timeout: 4500, windowsHide: true });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
};

const CreateSchema = z
  .object({
    kind: z.enum([
      'dsh',
      'workbuddy',
      'codex',
      'claude',
      'gemini',
      'coze',
      'antigravity',
      'external',
    ]),
    version: z.string().trim().max(64).optional(),
  })
  .strict();

const IdSchema = z.string().trim().min(1).max(128);

export interface DeviceAgentDeps {
  /** 设备服务：校验 owner/team 范围与在线租约。 */
  service: () => DeviceService;
  /** 管理接口鉴权：dashboard 静态 token 或 M7 用户 JWT；返回 null → 401。 */
  authorize: (request: { headers: Record<string, unknown> }) => DeviceOwner | null;
  exec?: ProbeExec;
  cache?: MemoryProbeCache;
  timeoutMs?: number;
  /** 设备隧道注册表：远程设备必须经隧道探测，绝不回退到服务端本机。 */
  registry?: TunnelRegistry;
}

const placeholders = new Map<string, AgentProbe[]>();
const AGENT_KINDS = new Set<AgentCapabilityKind>([
  'dsh',
  'workbuddy',
  'codex',
  'claude',
  'gemini',
  'coze',
  'antigravity',
  'external',
]);

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function models(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const model = text(item, 160);
    if (!model || out.includes(model)) continue;
    out.push(model);
    if (out.length >= 200) break;
  }
  return out;
}

/** 设备智能体条目：CLI 探针与桌面库已配置智能体共用，但用 source/localAgentId 区分。 */
export interface DeviceAgentItem extends AgentProbe {
  source: 'probe' | 'local';
  localAgentId?: string;
  name?: string;
  adapterType?: AgentCapabilityKind;
  teamId?: string | null;
  enabled?: boolean;
  defaultModel?: string | null;
  chatBridgeReady?: boolean;
  agentId?: string | null;
  connectionState?: string;
  observedAt?: string;
  heartbeatAt?: string;
  mcp?: DeviceMcpEvidence | null;
}

/** 把探测/缓存/能力快照统一成契约里的 DeviceAgent 形状，并合并可选模型。 */
function normalizeAgent(
  raw: Record<string, unknown>,
  capability?: AgentCapabilityView,
  boundModels: string[] = [],
): DeviceAgentItem | null {
  const kind = (text(raw['adapterType'] ?? raw['kind'], 32)?.toLowerCase() ??
    capability?.kind ??
    null) as AgentKind | null;
  if (!kind || !AGENT_KINDS.has(kind as AgentCapabilityKind)) return null;
  const statusRaw = text(raw['status'], 32) ?? 'missing';
  const status = (
    ['ok', 'missing', 'logged-out', 'timeout', 'error', 'offline', 'paused'] as const
  ).includes(statusRaw as AgentProbe['status'])
    ? (statusRaw as AgentProbe['status'])
    : 'missing';
  const loginRaw = text(raw['login'], 32) ?? 'unknown';
  const login = (['logged-in', 'logged-out', 'unknown'] as const).includes(
    loginRaw as AgentProbe['login'],
  )
    ? (loginRaw as AgentProbe['login'])
    : 'unknown';
  const concurrencyRaw = Number(raw['concurrency']);
  const concurrency = Number.isFinite(concurrencyRaw)
    ? Math.min(64, Math.max(1, Math.round(concurrencyRaw)))
    : 1;
  const mergedModels = [
    ...new Set([...models(raw['models']), ...(capability?.models ?? []), ...boundModels]),
  ].slice(0, 200);
  const error = text(raw['error'], 2000);
  const localAgentId = text(raw['localAgentId'], 128) ?? capability?.localAgentId ?? null;
  const enabledRaw = raw['enabled'] ?? capability?.enabled;
  const chatBridgeReady = raw['chatBridgeReady'] === true || capability?.chatBridgeReady === true;
  const defaultModel = text(raw['defaultModel'], 160) ?? capability?.defaultModel ?? null;
  const item: DeviceAgentItem = {
    kind,
    installed: raw['installed'] === true,
    version: text(raw['version'], 64),
    login,
    models: mergedModels,
    concurrency,
    status,
    source: localAgentId ? 'local' : 'probe',
    ...(error ? { error } : {}),
    ...(localAgentId ? { localAgentId } : {}),
    ...((text(raw['name'], 120) ?? capability?.name)
      ? { name: text(raw['name'], 120) ?? capability?.name ?? undefined }
      : {}),
    adapterType: kind as AgentCapabilityKind,
    ...(raw['teamId'] !== undefined || capability?.teamId !== undefined
      ? { teamId: (raw['teamId'] as string | null | undefined) ?? capability?.teamId ?? null }
      : {}),
    ...(enabledRaw === undefined ? {} : { enabled: enabledRaw !== false }),
    ...(defaultModel ? { defaultModel } : {}),
    chatBridgeReady,
    ...(capability?.agentId !== undefined ? { agentId: capability.agentId } : {}),
    ...(capability?.connectionState ? { connectionState: capability.connectionState } : {}),
    ...(capability?.observedAt ? { observedAt: capability.observedAt } : {}),
    ...(capability?.heartbeatAt ? { heartbeatAt: capability.heartbeatAt } : {}),
    mcp: capability?.mcp ?? null,
  };
  return item;
}

function mergeItems(
  probed: readonly unknown[],
  capabilities: readonly AgentCapabilityView[],
  bound: readonly { id: string; kind: string; localAgentId: string | null; models: string[] }[],
): DeviceAgentItem[] {
  const localCaps = capabilities.filter((item) => item.localAgentId);
  const probeCaps = capabilities.filter((item) => !item.localAgentId);
  const localKinds = new Set(localCaps.map((item) => item.kind));
  const boundFor = (kind: string, localAgentId: string | null, agentId?: string | null): string[] =>
    bound
      .filter((agent) =>
        localAgentId
          ? agent.localAgentId === localAgentId || agent.id === agentId
          : !agent.localAgentId && agent.kind === kind,
      )
      .flatMap((agent) => agent.models);

  const out: DeviceAgentItem[] = [];
  // 桌面库已配置智能体是权威清单：同类型不再重复展示 CLI 探针条目。
  for (const capability of localCaps) {
    const normalized = normalizeAgent(
      {
        kind: capability.kind,
        localAgentId: capability.localAgentId,
        name: capability.name,
        adapterType: capability.kind,
        teamId: capability.teamId,
        enabled: capability.enabled,
        installed: capability.installed,
        version: capability.version,
        login: capability.login,
        models: capability.models,
        defaultModel: capability.defaultModel,
        concurrency: capability.concurrency,
        status: capability.status,
        chatBridgeReady: capability.chatBridgeReady,
        mcp: capability.mcp,
        ...(capability.error ? { error: capability.error } : {}),
      },
      capability,
      boundFor(capability.kind, capability.localAgentId, capability.agentId),
    );
    if (!normalized) continue;
    out.push(normalized);
  }

  const seen = new Set<string>();
  for (const raw of probed) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const kind = text(record['adapterType'] ?? record['kind'], 32)?.toLowerCase();
    if (!kind || !AGENT_KINDS.has(kind as AgentCapabilityKind) || seen.has(kind)) continue;
    if (localKinds.has(kind as AgentCapabilityKind)) continue;
    const normalized = normalizeAgent(
      record,
      probeCaps.find((item) => item.kind === kind),
      boundFor(kind, null),
    );
    if (!normalized) continue;
    seen.add(kind);
    out.push(normalized);
  }
  // 探测列表可能只包含部分 Agent；补上最近一次上报/占位记录，避免设备在线时能力闪没。
  for (const capability of probeCaps) {
    if (seen.has(capability.kind)) continue;
    if (localKinds.has(capability.kind)) continue;
    const normalized = normalizeAgent(
      {
        kind: capability.kind,
        installed: capability.installed,
        version: capability.version,
        login: capability.login,
        models: capability.models,
        concurrency: capability.concurrency,
        status: capability.status,
        ...(capability.error ? { error: capability.error } : {}),
      },
      capability,
      boundFor(capability.kind, null, capability.agentId),
    );
    if (!normalized) continue;
    seen.add(capability.kind);
    out.push(normalized);
  }
  return out;
}

export function registerDeviceAgentRoutes(app: FastifyInstance, deps: DeviceAgentDeps): void {
  const exec = deps.exec ?? defaultExec;
  const cache = deps.cache ?? new MemoryProbeCache();
  const timeoutMs = deps.timeoutMs ?? 5000;

  const requireManager = (
    request: Parameters<DeviceAgentDeps['authorize']>[0],
    reply: FastifyReply,
  ): DeviceOwner | null => {
    const owner = deps.authorize(request);
    if (!owner) {
      reply
        .status(401)
        .send({ error: { code: 'UNAUTHORIZED', message: '需要 dashboard/用户鉴权' } });
      return null;
    }
    return owner;
  };

  /** 本机探测（向导「本机」模式）：服务端所在机器即用户本机（单机部署）。 */
  app.get('/api/agents/probe', async (_request, reply) => {
    const cached = cache.get('__local__');
    if (cached) return reply.send({ items: cached, cached: true });
    const items = await probeAgents(exec, { timeoutMs });
    cache.set('__local__', items);
    return reply.send({ items, cached: false });
  });

  app.get('/api/devices/:id/agents', async (request, reply) => {
    const manager = requireManager(request, reply);
    if (!manager) return reply;
    try {
      const { id } = request.params as { id: string };
      const deviceId = IdSchema.parse(id);
      const refresh = (request.query as { refresh?: string }).refresh === '1';
      const service = deps.service();
      const scope = scopeForOwner(manager);
      const isLocal = deviceId === 'local';
      let capabilities: AgentCapabilityView[] = [];
      let bound: Array<{
        id: string;
        kind: string;
        localAgentId: string | null;
        models: string[];
      }> = [];

      if (!isLocal) {
        const device = service.get(deviceId, scope);
        if (!device) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '设备不存在' } });
        }
        if (device.status === 'revoked' || device.status === 'offline') {
          return reply.status(409).send({
            error: {
              code: 'DEVICE_OFFLINE',
              message: '设备离线或已解绑，无法读取智能体能力',
              details: {
                deviceId: device.id,
                status: device.status,
                lastSeenAt: device.lastSeenAt,
                reason: device.status === 'revoked' ? 'revoked' : 'no_tunnel',
              },
            },
          });
        }
        capabilities = service.listAgentCapabilities(deviceId);
        bound = service.listBoundAgents(deviceId);
      }

      const cached = refresh ? undefined : cache.get(deviceId);
      if (cached) {
        return reply.send({ items: mergeItems(cached, capabilities, bound), cached: true });
      }

      let probed: AgentProbe[];
      if (isLocal) {
        probed = await probeAgents(exec, { timeoutMs });
      } else {
        const registry = deps.registry;
        if (!registry?.isOnline(deviceId)) {
          return reply.status(409).send({
            error: {
              code: 'DEVICE_OFFLINE',
              message: '设备离线或未建立隧道，无法探测其本机 Agent',
              details: { deviceId, status: 'offline', reason: 'no_tunnel' },
            },
          });
        }
        try {
          probed = (await registry.request(
            deviceId,
            { type: 'probe.request' },
            timeoutMs,
          )) as AgentProbe[];
        } catch (error) {
          // 在线但探测失败：优先返回最近一次 PC 上报的能力快照，避免把在线设备误判为无 Agent。
          if (capabilities.length > 0) {
            return reply.send({
              items: mergeItems([], capabilities, bound),
              cached: true,
            });
          }
          return reply.status(409).send({
            error: {
              code: 'CONFLICT',
              message: `设备探测失败：${(error as Error).message}`,
            },
          });
        }
      }
      const items = mergeItems(probed, capabilities, bound);
      if (!isLocal) {
        try {
          // 读接口只把 CLI 探针结果写回能力快照；本地配置清单由隧道 localAgents 单独同步。
          service.recordAgentReport(
            deviceId,
            items.filter((item) => item.source === 'probe'),
          );
        } catch {
          // 探测期间设备被吊销/转移：不写入能力快照。
        }
      }
      cache.set(deviceId, probed);
      return reply.send({ items, cached: false });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/devices/:id/agents', async (request, reply) => {
    const manager = requireManager(request, reply);
    if (!manager) return reply;
    try {
      const { id } = request.params as { id: string };
      const deviceId = IdSchema.parse(id);
      if (deviceId !== 'local') {
        const device = deps.service().get(deviceId, scopeForOwner(manager));
        if (!device) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '设备不存在' } });
        }
        if (device.status === 'revoked') {
          return reply.status(409).send({
            error: { code: 'DEVICE_OFFLINE', message: '设备已解绑，不能创建占位 Agent' },
          });
        }
      }
      const parsed = CreateSchema.safeParse(request.body ?? {});
      if (!parsed.success) throw appError('VALIDATION_ERROR', '参数不合法');
      const existing = placeholders.get(deviceId) ?? [];
      if (existing.some((item) => item.kind === parsed.data.kind)) {
        throw appError('CONFLICT', '该设备已有同类型 Agent 占位');
      }
      const placeholder: AgentProbe = {
        kind: parsed.data.kind as AgentKind,
        installed: false,
        version: parsed.data.version ?? null,
        login: 'unknown',
        models: [],
        concurrency: 1,
        status: 'ok',
        error: '占位记录：待设备上报能力',
      };
      placeholders.set(deviceId, [...existing, placeholder]);
      cache.set(deviceId, [...(cache.get(deviceId) ?? []), placeholder]);
      return reply.status(201).send(placeholder);
    } catch (error) {
      return fail(reply, error);
    }
  });
}
