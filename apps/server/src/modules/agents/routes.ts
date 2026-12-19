import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { resolveExecutable } from '@daex/adapters';
import {
  AgentRegistryError,
  AgentSharingSchema,
  CloneAgentSchema,
  CreateAgentSchema,
  ListAgentsQuerySchema,
  UpdateAgentSchema,
} from './schemas.ts';
import type { AgentService } from './service.ts';
import type { AgentView } from './schemas.ts';
import { buildOpenClawProfile } from './openclaw-profile.ts';
import type { DbHandle } from '../../db/client.ts';
import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { TeamError } from '../teams/service.ts';
import { resolvePlatformId } from '@daex/core';
import { HonchoMemory } from '../agent-memory/honcho.ts';
import { buildDoubaoProfile } from './doubao-profile.ts';

export interface AgentRoutesDeps {
  accountId?: (request: FastifyRequest) => string;
  visibleAgentIds?: (request: FastifyRequest) => Set<string>;
  visibleTeamIds?: (request: FastifyRequest) => string[] | undefined;
  /** TAN-9891：团队级访问控制（JWT → 成员/权限）。 */
  authorizeTeam?: (
    request: unknown,
    teamId: string,
    permission: 'team.read' | 'settings.update',
  ) => string;
  /** 共享动作审计（写团队活动）。 */
  auditSharing?: (teamId: string, actorId: string, agentId: string, shared: boolean) => void;
  service: () => AgentService;
  canDetectInstalled?: (request: FastifyRequest) => boolean;
  /** TAN-11034：与 mcp-connect 同一套入口规则，档案里不能另编地址。 */
  mcpOrigin?: (binding: 'local' | 'remote') => string;
  /** 公网 HTTPS 入口；未配置返回 null。 */
  publicOrigin?: () => string | null;
  /** 该 Agent 是否已生成 Worker 连接密钥。 */
  hasWorkerKey?: (agentId: string) => boolean;
  /** 该 Agent Worker 密钥的实际 scopes；用于解释能否回写结果。 */
  workerScopes?: (agentId: string) => readonly string[];
  /** 是否已配置方舟凭据（保险库或环境变量）；只判断存在性。 */
  hasArkCredential?: () => boolean;
  /** TAN-11037：档案生成用的对外可达地址与 DB（统计真实调度配置条数）。 */
  origin?: () => string;
  db?: () => DbHandle;
  /** 本机智能体创建后自动配置原生 MCP（如 Antigravity 的 mcp_config.json）。 */
  repairLocalMcp?: (agent: AgentView, request: FastifyRequest) => string;
  /** TAN-11171：手工检查 MCP 时先跑一次分层巡检，再读健康矩阵。 */
  refreshMcp?: (agentId: string) => Promise<void> | void;
  refreshCapabilities?: (agent: AgentView, request: FastifyRequest) => Promise<void> | void;
  onLocalAgentCreated?: (agent: AgentView, accountId: string) => void | Promise<void>;
  onAgentCreated?: (agent: AgentView, accountId: string) => void;
  authorizeRegistration?: (request: FastifyRequest, input: z.infer<typeof CreateAgentSchema>) => void;
}

const IdSchema = z.string().trim().min(1).max(128);
const EnableSchema = z.object({ enabled: z.boolean() }).strict();
/** TAN-11033：coze-verify 只允许选是否发真实对话（smoke 会计入扣子用量）。 */
const CozeVerifySchema = z
  .object({
    smoke: z.boolean().optional(),
    prompt: z.string().trim().max(500).optional(),
  })
  .strict();

/**
 * 建 Agent 向导的本机探测（TAN-10075）：真实执行 `<command> <detectArgs>`，不依赖已注册 agent。
 * 状态：ok / missing / logged-out / error / timeout。
 */
const DetectSchema = z
  .object({
    command: z.string().trim().min(1).max(512),
    args: z.array(z.string().max(2000)).max(16).optional(),
    timeoutMs: z.number().int().min(500).max(10_000).optional(),
  })
  .strict();

const execFileAsync = promisify(execFile);

const LOGGED_OUT_HINT = /(not logged in|login|sign in|auth|credential|api[_-]?key|token)/i;

function firstLine(value: string): string {
  return (
    value
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim()
      .slice(0, 200) ?? ''
  );
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AgentRegistryError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof TeamError) {
    return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
  }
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

/** `/api/agents`：注册表 CRUD、预设、启停、克隆、探测；写操作受全局 x-daex-token 保护。 */
function buildAgentRepairPrompt(
  agent: { id: string; name: string; adapterType: string; scope: string; enabled: boolean },
  matrix: {
    dimensions: Array<{ key: string; label: string; status: string; summary: string; detail: string | null }>;
  },
  repairActions: string[],
): string | undefined {
  const unresolved = matrix.dimensions.filter((dim) => {
    if (dim.status === 'ok') return false;
    if (dim.key === 'memorySync' && /未开启|未绑定/.test(dim.detail ?? '')) return false;
    return true;
  });
  if (!unresolved.length) return undefined;
  const lines = [
    `请帮我排查并修复 Daxe 智能体「${agent.name}」（id=${agent.id}，adapter=${agent.adapterType}，scope=${agent.scope}）。`,
    '',
    'Daxe 一键修复已执行以下自动检查与修复：',
    ...(repairActions.length ? repairActions.map((item) => `- ${item}`) : ['- 已执行本机配置复查与健康矩阵刷新']),
    '',
    '以下维度仍未通过或待验证：',
    ...unresolved.map((dim) => `- ${dim.label}（${dim.status}）：${dim.summary}${dim.detail ? ` — ${dim.detail}` : ''}`),
    '',
    '请按以下步骤逐项验证并修复：',
  ];
  for (const dim of unresolved) {
    if (dim.key === 'installed') lines.push('1. 检查本机 CLI 是否已安装且命令路径在 PATH 或 Daxe 智能体配置中正确。');
    else if (dim.key === 'authenticated') lines.push('2. 检查客户端登录态与授权凭据是否有效，必要时重新登录授权。');
    else if (dim.key === 'sessionReady') lines.push('3. 发起一条最小只读测试会话（例如回复 OK），确认可正常创建会话并收到回复。');
    else if (dim.key === 'taskReady') lines.push('4. 核对可用模型列表（若为空请调用 register_agent_models 登记）、工作目录读写权限及自动领取模式（autoProcessMode）。');
    else if (dim.key === 'mcpHealthy') lines.push('5. 核对 daxe MCP 配置是否指向当前本机 Daxe 地址并包含有效令牌，在客户端重载 MCP 工具后调用 get_workspace_info 验证。');
    else if (dim.key === 'memorySync') lines.push('6. 核对共享记忆服务（Honcho）连接地址与密钥配置是否可用。');
  }
  lines.push('', '完成后请汇总：每项检查结果、实际修改内容及仍需人工处理的步骤。');
  return lines.join('\n');
}

export function registerAgentRoutes(app: FastifyInstance, deps: AgentRoutesDeps): void {
  const authorizeWorkerChange = (request: unknown, id: string) => {
    const agent = deps.service().get(id);
    if (agent.adapterType === 'external' && agent.teamId)
      deps.authorizeTeam?.(request, agent.teamId, 'settings.update');
    return agent;
  };

  let cachedPublicIp: { ip: string | null; at: number } | null = null;
  const detectPublicIp = async (): Promise<string | null> => {
    if (process.env['NODE_ENV'] === 'test') return null;
    if (cachedPublicIp && Date.now() - cachedPublicIp.at < 5 * 60_000) return cachedPublicIp.ip;
    for (const probeUrl of ['https://api.ipify.org', 'https://ifconfig.me/ip']) {
      try {
        const res = await fetch(probeUrl, { signal: AbortSignal.timeout(1800) });
        if (!res.ok) continue;
        const text = (await res.text()).trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
          cachedPublicIp = { ip: text, at: Date.now() };
          return text;
        }
      } catch {
        // 尝试下一个探测源
      }
    }
    cachedPublicIp = { ip: null, at: Date.now() };
    return null;
  };

  app.get('/api/agents/remote-endpoints', async (_request, reply) => {
    const localUrl = deps.mcpOrigin?.('local') ?? 'http://127.0.0.1:5181';
    let port = '5181';
    try {
      const parsed = new URL(localUrl);
      port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    } catch {
      // 保留默认端口
    }
    const ifaces = networkInterfaces();
    const preferredLan: string[] = [];
    const fallbackLan: string[] = [];
    for (const [name, list] of Object.entries(ifaces)) {
      if (!list) continue;
      const isVirtual = /vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox|Loopback/i.test(name);
      for (const info of list) {
        if (info.family !== 'IPv4' || info.internal) continue;
        if (info.address.startsWith('169.254.')) continue;
        const origin = `http://${info.address}:${port}`;
        if (!isVirtual && (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address))) {
          preferredLan.push(origin);
        } else if (!isVirtual) {
          fallbackLan.push(origin);
        }
      }
    }
    const lanOrigins = [...new Set([...preferredLan, ...fallbackLan])];
    const publicOrigin = deps.publicOrigin?.()?.replace(/\/+$/, '') || null;
    const publicIp = await detectPublicIp();
    const publicIpOrigin = publicIp ? `http://${publicIp}:${port}` : null;
    const recommendedOrigin = publicOrigin ?? lanOrigins[0] ?? publicIpOrigin ?? localUrl.replace(/\/+$/, '');
    return reply.header('cache-control', 'no-store').send({
      port: Number(port) || 5181,
      publicOrigin,
      lanOrigins,
      publicIpOrigin,
      loopbackOrigin: localUrl.replace(/\/+$/, ''),
      recommendedOrigin,
    });
  });

  app.get('/api/agents/presets', async (_request, reply) =>
    reply.send({ items: deps.service().presets() }),
  );

  app.post('/api/agents/detect-installed', async (request, reply) => {
    if (!deps.canDetectInstalled?.(request)) {
      return reply.status(403).send({ error: { code: 'FORBIDDEN', message: '请在本机 Daxe 桌面端检查智能体' } });
    }
    try {
      const { presetKey } = z.object({ presetKey: IdSchema.optional() }).strict().parse(request.body ?? {});
      return reply.send({ items: await deps.service().detectInstalled(presetKey) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/agents', async (request, reply) => {
    try {
      const query = ListAgentsQuerySchema.parse(request.query);
      // TAN-9891：按团队查询必须带 JWT 且是该团队成员（否则 403/404）。
      if (query.teamId) {
        if (!deps.authorizeTeam) {
          return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
        }
        deps.authorizeTeam(request, query.teamId, 'team.read');
      }
      const teams = deps.visibleTeamIds?.(request);
      const allowed = deps.visibleAgentIds?.(request);
      const owner = query.mine ? (deps.accountId?.(request) ?? 'local-user') : undefined;
      const items = deps.service().list(query, owner).filter(item => !allowed || allowed.has(item.id));
      const visible = teams ? items
        .filter((item) => !item.teamIds?.length || item.teamIds.some((teamId) => teams.includes(teamId)))
        .map((item) => ({ ...item, teamIds: item.teamIds?.filter((teamId) => teams.includes(teamId)) })) : items;
      return reply.send({ items: visible });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents', async (request, reply) => {
    try {
      const input = CreateAgentSchema.parse(request.body);
      deps.authorizeRegistration?.(request, input);
      if (input.teamId) deps.authorizeTeam?.(request, input.teamId, 'settings.update');
      const created = deps.service().create(input, deps.accountId?.(request));
      deps.onAgentCreated?.(created, deps.accountId?.(request) ?? 'local-user');
      if (created.enabled && created.scope === 'local' && !created.deviceId) {
        await Promise.resolve(deps.onLocalAgentCreated?.(created, deps.accountId?.(request) ?? 'local-user')).catch(() => {});
      }
      if (created.enabled && created.scope === 'local' && !created.deviceId && (created.command || created.adapterType === 'workbuddy')) {
        const probed = await Promise.race([
          deps.service().probe(created.id).catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
        ]);
        if (probed) return reply.status(201).send(probed);
      }
      return reply.status(201).send(created);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/agents/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      return reply.send(deps.service().get(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11024：四项能力状态（真实来源，前端不写死）。 */
  app.get('/api/agents/:id/capabilities', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      return reply.send(deps.service().capabilities(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11194：6 维分层健康状态矩阵（列表与详情）。 */
  app.get('/api/agents/health-matrix', async (request, reply) => {
    try {
      const allowed = deps.visibleAgentIds?.(request);
      const items = deps
        .service()
        .healthMatrices()
        .filter((item) => !allowed || allowed.has(item.agentId));
      return reply.send({ items });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/agents/:id/health-matrix', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      if (deps.visibleAgentIds && !deps.visibleAgentIds(request).has(id)) return reply.code(404).send();
      return reply.send(deps.service().healthMatrix(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/:id/health-check', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const body = z
        .object({
          fix: z
            .enum([
              'installed',
              'authenticated',
              'sessionReady',
              'taskReady',
              'auto',
              'mcpHealthy',
              'memorySync',
            ])
            .optional(),
        })
        .strict()
        .parse(request.body ?? {});
      if (deps.visibleAgentIds && !deps.visibleAgentIds(request).has(id)) return reply.code(404).send();
      const service = deps.service();
      const agent = service.get(id);
      let repairNote: string | undefined;
      const repairActions: string[] = [];
      let repairPrompt: string | undefined;
      if (body.fix === 'auto' || body.fix === 'mcpHealthy') {
        if (!agent.enabled) {
          repairNote = '智能体已停用，请先启用。';
          repairActions.push('检查启用状态：当前已停用');
        } else if (agent.deviceId || agent.scope !== 'local' || agent.adapterType === 'external') {
          repairNote = '已刷新远端状态。离线时请在对应设备启动桥接服务。';
          repairActions.push('已刷新远端智能体心跳与在线状态');
        } else if (deps.canDetectInstalled?.(request) && deps.repairLocalMcp) {
          if (agent.teamId) deps.authorizeTeam?.(request, agent.teamId, 'settings.update');
          repairNote = deps.repairLocalMcp(agent, request);
          repairActions.push(`本机 MCP 配置：${repairNote}`);
        } else {
          repairNote = '请在本机桌面端执行修复。';
          repairActions.push('跳过本机 MCP 写入（非桌面端请求）');
        }
      }
      // 手动健康检查（无论是否修复）都先刷新一次分层 MCP 证据，再主动探测本机 CLI 并重算 6 维矩阵。
      await Promise.all([deps.refreshMcp?.(id),
        deps.canDetectInstalled?.(request) && deps.refreshCapabilities?.(agent, request)]);
      if (deps.refreshMcp) repairActions.push('已重新核验 MCP 分层连接证据');
      const matrix = await service.healthCheck(id, body.fix && body.fix !== 'auto' ? { fix: body.fix } : undefined);
      repairActions.push(`已重测客户端与授权状态（当前 ${matrix.okCount}/${matrix.totalCount} 项通过）`);
      if (body.fix === 'auto') {
        repairPrompt = buildAgentRepairPrompt(agent, matrix, repairActions);
        if (!repairPrompt) {
          repairNote = '已完成自检与修复，各项检查均已通过。';
        } else if (!repairNote) {
          repairNote = `已完成自检，仍有 ${matrix.totalCount - matrix.okCount} 项未通过或待验证，可复制下方修复提示词交由智能体处理。`;
        }
      }
      return reply.send({ ...matrix, repairNote, repairActions, repairPrompt });
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11035：反重力平台档案（启动参数、MCP 配置、调度前置条件与「暂不支持」清单）。
   * origin 默认取本次请求的实际地址；远程部署可用 ?origin=https://... 覆盖。
   */
  app.get('/api/agents/:id/antigravity-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const query = request.query as { origin?: string };
      const origin = query.origin?.trim()
        ? query.origin.trim()
        : `${request.protocol}://${request.headers.host ?? '127.0.0.1'}`;
      return reply.send(deps.service().antigravityProfile(id, origin));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11031：Codex 平台档案（启动参数、结构化输出、MCP TOML、团队/调度前置条件）。
   * origin 默认取本次请求的实际地址；远程部署可用 ?origin=https://... 覆盖。
   */
  app.get('/api/agents/:id/codex-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const query = request.query as { origin?: string };
      const origin = query.origin?.trim()
        ? query.origin.trim()
        : `${request.protocol}://${request.headers.host ?? '127.0.0.1'}`;
      return reply.send(deps.service().codexProfile(id, origin));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11037：OpenClaud/OpenClaw 平台档案（只给真实能力状态与原生配置命令）。 */
  app.get('/api/agents/:id/openclaw-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const agent = deps.service().get(id);
      // TAN-11065：历史 openclaud 与规范 openclaw 都能读同一份平台档案。
      if (agent.platformId !== 'openclaw' && agent.platformId !== 'openclaud') {
        throw new AgentRegistryError('VALIDATION_ERROR', '仅 OpenClaw/OpenClaud 平台有该档案');
      }
      const query = z.object({
        verifiedVersion: z.string().trim().max(120).optional(),
        mcpProbeVerified: z.enum(['1', 'true']).optional(),
      }).strict().parse(request.query ?? {});
      let scheduleConfigCount = 0;
      if (deps.db) {
        const row = deps.db().sqlite.prepare(
          'SELECT COUNT(*) AS n FROM schedule_configs WHERE agent_id = ?',
        ).get(id) as { n?: number } | undefined;
        scheduleConfigCount = Number(row?.n ?? 0);
      }
      return reply.send(buildOpenClawProfile({
        agent,
        origin: deps.origin?.() ?? process.env['DAEX_MCP_PUBLIC_ORIGIN'] ?? 'http://127.0.0.1:5181',
        capabilities: deps.service().capabilities(id),
        scheduleConfigCount,
        verifiedVersion: query.verifiedVersion ?? null,
        mcpProbeVerified: Boolean(query.mcpProbeVerified),
      }));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11036：DSH 平台档案（真实启动参数、原生 MCP patch、团队/调度前置条件）。
   * origin 默认取本次请求地址；远程部署可用 ?origin=https://... 覆盖。
   */
  app.get('/api/agents/:id/dsh-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const query = request.query as { origin?: string };
      const origin = query.origin?.trim()
        ? query.origin.trim()
        : `${request.protocol}://${request.headers.host ?? '127.0.0.1'}`;
      return reply.send(deps.service().dshProfile(id, origin));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11033：扣子平台档案（三项能力 + 平台事实 + 明确未支持项）。
   * origin 默认取本次请求地址；远程部署可用 ?origin=https://... 覆盖。
   */
  app.get('/api/agents/:id/coze-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const query = request.query as { origin?: string };
      const origin = query.origin?.trim()
        ? query.origin.trim()
        : `${request.protocol}://${request.headers.host ?? '127.0.0.1'}`;
      return reply.send(deps.service().cozeProfile(id, origin));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11033：真实调用扣子 OpenAPI（令牌取自密钥保险库）；smoke=1 才发真实对话。 */
  app.post('/api/agents/:id/coze-verify', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = CozeVerifySchema.parse(request.body ?? {});
      return reply.send(
        await deps.service().cozeVerify(id, {
          ...(input.smoke ? { smoke: true } : {}),
          ...(input.prompt ? { prompt: input.prompt } : {}),
        }),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11034：豆包接入档案（消费端 vs 方舟、两套 MCP 通道、调度前置条件与阻塞）。 */
  app.get('/api/agents/:id/doubao-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const agent = deps.service().get(id);
      const platformId = agent.platformId ?? resolvePlatformId(null, agent.adapterType);
      if (platformId !== 'doubao') {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: '该 Agent 不是豆包平台' },
        });
      }
      const localOrigin = deps.mcpOrigin?.('local') ?? 'http://127.0.0.1:5181';
      return reply.send(
        buildDoubaoProfile({
          agent,
          localOrigin,
          publicOrigin: deps.publicOrigin?.() ?? null,
          honchoConfigured: agent.teamId
            ? new HonchoMemory(process.env).status(agent.teamId).configured
            : false,
          workerKeyPresent: deps.hasWorkerKey?.(id) ?? false,
          workerScopes: deps.workerScopes?.(id) ?? [],
          arkKeyConfigured:
            deps.hasArkCredential?.() ??
            Boolean(process.env['DAEX_ARK_API_KEY'] || process.env['ARK_API_KEY']),
        }),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11037：真实执行固定参数的 OpenClaw CLI 检查（不执行用户拼接的命令）。 */
  app.post('/api/agents/:id/openclaw-profile/verify', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const agent = deps.service().get(id);
      // TAN-11065：历史 openclaud 与规范 openclaw 都能读同一份平台档案。
      if (agent.platformId !== 'openclaw' && agent.platformId !== 'openclaud') {
        throw new AgentRegistryError('VALIDATION_ERROR', '仅 OpenClaw/OpenClaud 平台有该档案');
      }
      const serverName = agent.platformConfig.mcpServerName ?? 'daxe';
      // Windows 的 npm bin 是 openclaw.cmd，execFile 需要 shell 才能启动；DAEX_OPENCLAW_BIN 仅供服务端部署覆盖路径。
      const cli =
        process.env['DAEX_OPENCLAW_BIN'] ??
        (process.platform === 'win32' ? 'openclaw.cmd' : 'openclaw');
      const invoke = async (args: string[], timeoutMs: number) => {
        try {
          const result = await execFileAsync(cli, args, {
            timeout: timeoutMs,
            windowsHide: true,
            shell: process.platform === 'win32',
          });
          return {
            ok: true,
            output: firstLine(String(result.stdout ?? '') || String(result.stderr ?? '')),
          };
        } catch (error) {
          const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          return {
            ok: false,
            output: firstLine([err.stdout, err.stderr].filter(Boolean).join('\n')) || err.message,
          };
        }
      };
      return reply.send({
        version: await invoke(['--version'], 5_000),
        probe: await invoke(['mcp', 'doctor', serverName, '--probe'], 15_000),
        serverName,
        observedAt: new Date().toISOString(),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11038：SuperAgent 平台档案（管理 API 状态、异步回传、原生 MCP patch、调度前置条件）。
   */
  app.get('/api/agents/:id/superagent-profile', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const query = request.query as { origin?: string };
      const origin = query.origin?.trim()
        ? query.origin.trim()
        : `${request.protocol}://${request.headers.host ?? '127.0.0.1'}`;
      return reply.send(await deps.service().superagentProfile(id, origin));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/agents/:id/sharing', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = AgentSharingSchema.parse(request.body ?? {});
      if (!deps.authorizeTeam)
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      const previous = authorizeWorkerChange(request, id);
      // teamId=null（收回个人）只需当前用户；非空需该团队管理权限。
      if (input.teamId) {
        const actorId = deps.authorizeTeam(request, input.teamId, 'settings.update');
        if (input.requirePersonal && previous.teamId && previous.teamId !== input.teamId) {
          return reply.status(409).send({ error: { code: 'CONFLICT', message: '此智能体已加入其他团队，请刷新后重新选择' } });
        }
        const result = deps.service().setTeamSharing(id, input.teamId);
        deps.auditSharing?.(input.teamId, actorId, id, true);
        return reply.send(result);
      }
      return reply.send(deps.service().setTeamSharing(id, input.teamId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/agents/:id/teams/:teamId', async (request, reply) => {
    try {
      const { id, teamId } = z.object({ id: IdSchema, teamId: IdSchema }).parse(request.params);
      if (!deps.authorizeTeam) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      const actor = deps.authorizeTeam(request, teamId, 'settings.update');
      const service = deps.service();
      const previous = service.get(id);
      if (previous.teamId && previous.teamId !== teamId) deps.authorizeTeam(request, previous.teamId, 'settings.update');
      const result = service.addTeam(id, teamId);
      if (!previous.teamIds?.includes(teamId)) deps.auditSharing?.(teamId, actor, id, true);
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/agents/:id/teams/:teamId', async (request, reply) => {
    try {
      const { id, teamId } = z.object({ id: IdSchema, teamId: IdSchema }).parse(request.params);
      if (!deps.authorizeTeam) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      const actor = deps.authorizeTeam(request, teamId, 'settings.update');
      const service = deps.service();
      if (service.get(id).teamIds?.includes(teamId)) {
        service.removeAdditionalTeam(id, teamId);
        deps.auditSharing?.(teamId, actor, id, false);
      }
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/agents/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      authorizeWorkerChange(request, id);
      const input = UpdateAgentSchema.parse(request.body);
      // TAN-11031/11032/11036：本机 CLI（Codex/DSH）与桥接平台都能绑定团队（调度/团队记忆/MCP 都按团队授权），
      // 因此改 teamId 必须校验目标团队的管理权限。
      if (input.teamId) {
        if (!deps.authorizeTeam) {
          return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
        }
        deps.authorizeTeam(request, input.teamId, 'settings.update');
      }
      const result = deps.service().update(id, input);
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/:id/enabled', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      authorizeWorkerChange(request, id);
      const { enabled } = EnableSchema.parse(request.body);
      return reply.send(deps.service().setEnabled(id, enabled));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/:id/clone', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = CloneAgentSchema.parse(request.body ?? {});
      authorizeWorkerChange(request, id);
      const accountId = deps.accountId?.(request) ?? 'local-user';
      const created = deps.service().clone(id, input.name, accountId);
      deps.onAgentCreated?.(created, accountId);
      return reply.status(201).send(created);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/:id/probe', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      return reply.send(await deps.service().probe(id, true));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/probe', async (_request, reply) => {
    try {
      return reply.send({ items: await deps.service().probeAll() });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/detect', async (request, reply) => {
    const parsed = DetectSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues.map((item) => item.message).join('; '),
        },
      });
    }
    const { command, args, timeoutMs } = parsed.data;
    try {
      const binary = command === 'agy' ? (resolveExecutable(command) ?? command) : command;
      const result = await execFileAsync(binary, args ?? ['--version'], {
        timeout: timeoutMs ?? 4_500,
        windowsHide: true,
      });
      const output = String(result.stdout ?? '') || String(result.stderr ?? '');
      return reply.send({
        installed: true,
        status: 'ok',
        version: firstLine(output) || null,
        detail: firstLine(output) || null,
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        killed?: boolean;
        signal?: string;
      };
      const output = [err.stdout, err.stderr].filter(Boolean).join('\n');
      if (err.code === 'ENOENT') {
        return reply.send({
          installed: false,
          status: 'missing',
          version: null,
          detail: `未找到命令：${command}`,
        });
      }
      if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
        return reply.send({
          installed: true,
          status: 'timeout',
          version: null,
          detail: '探测超时',
        });
      }
      // 二进制存在但退出非 0：优先判断“未登录”，否则按 error 返回原始输出片段
      const detail = firstLine(output) || err.message;
      const status = LOGGED_OUT_HINT.test(output) ? 'logged-out' : 'error';
      return reply.send({ installed: true, status, version: null, detail });
    }
  });

  app.delete('/api/agents/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      authorizeWorkerChange(request, id);
      deps.service().remove(id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
