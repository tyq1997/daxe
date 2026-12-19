/**
 * TAN-11187 / M7-6：手机智能拆分预览、模型推荐与确认建单的授权通道。
 *
 * 边界：
 * - 手机只带登录态（Authorization: Bearer <JWT>），不冒充桌面、不带 MCP/设备密钥；
 * - 云端按账号、团队、项目和已配对电脑校验 issue.write + run.execute；
 * - 预览任务只排队给目标电脑，电脑用设备凭据领取并执行本机规划智能体；
 * - 云端只落预览任务状态，绝不写项目、里程碑、事项或依赖，确认才原子建单；
 * - 回执只含真实模型 ID、候选顺序、结构化计划与稳定错误码，不含任何凭据。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { issueScales, type IssuePlan } from '@daex/core/mcp-guide';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { DeviceService, DeviceView, AgentCapabilityView } from '../devices/service.ts';
import { scopeForOwner } from '../devices/service.ts';
import { ProjectService } from '../projects/service.ts';
import { can, isRole } from '../teams/roles.ts';
import {
  agentLabel,
  candidatePairSchema,
  deviceAgents,
  draftPrompt,
  inferModelTier,
  findDeviceCapability,
  newProjectSchema,
  parseDraftOutput,
  projectForTeam,
  validateDraft,
} from './smart.ts';

const id = z.string().trim().min(1).max(128);
const modelId = z.string().trim().min(1).max(1024);

export const SMART_PREVIEW_PROTOCOL = 'daxe-smart-preview';
export const SMART_PREVIEW_PROTOCOL_VERSION = 1;
export const SMART_PREVIEW_MIN_DEVICE_VERSION = '0.2.0';
export const SMART_PREVIEW_DEFAULT_TIMEOUT_MS = 180_000;
export const SMART_PREVIEW_CLAIM_LEASE_MS = 60_000;

const previewRequestSchema = z
  .object({
    /** 手机重试时复用同一编号；也作为预览编号与 PC 领取编号。 */
    requestId: z.uuid().optional(),
    deviceId: id,
    agentId: id,
    localAgentId: id.optional(),
    model: modelId,
    projectId: id.optional(),
    newProject: newProjectSchema.optional(),
    /** 可选执行候选白名单；省略时由目标电脑当前可用模型生成真实候选顺序。 */
    candidates: z.array(candidatePairSchema).max(100).default([]),
    requirement: z.string().trim().min(1).max(16_000),
    size: z
      .enum(['auto', 'local', 'single', 'module', 'flow', 'domain', 'product'])
      .default('auto'),
    strategy: z.enum(['standard', 'fast', 'economy']).default('standard'),
    timeoutSeconds: z.number().int().min(15).max(600).optional(),
  })
  .refine((body) => Boolean(body.projectId || body.newProject), '请选择已有项目或填写新项目名称');

const claimSchema = z.object({
  teamId: id,
  claimId: id,
  limit: z.number().int().min(1).max(5).default(1),
  protocolVersion: z.number().int().min(1).default(SMART_PREVIEW_PROTOCOL_VERSION),
});

const resultSchema = z.object({
  teamId: id,
  claimId: id,
  status: z.enum(['succeeded', 'failed']),
  plan: z.unknown().optional(),
  milestones: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
  error: z
    .object({
      code: z.string().trim().min(1).max(64).optional(),
      message: z.string().trim().min(1).max(1000),
    })
    .optional(),
});

export type SmartPreviewRequest = z.infer<typeof previewRequestSchema>;
export type SmartPreviewCandidate = {
  order: number;
  agentId: string;
  localAgentId?: string;
  model: string;
  name: string;
  label: string;
};
export type SmartPreviewError = { code: string; message: string };
export type SmartPreviewReceipt = {
  requestId: string;
  previewId: string;
  status: SmartPreviewStatus;
  deviceId: string;
  agentId: string;
  localAgentId: string | null;
  model: string;
  project: { id: string | null; name: string };
  size: string;
  strategy: string;
  candidates: SmartPreviewCandidate[];
  milestones: string[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  claimedAt: string | null;
  completedAt: string | null;
  plan?: IssuePlan;
  error?: SmartPreviewError;
};
export type SmartPreviewStatus =
  'queued' | 'claimed' | 'succeeded' | 'failed' | 'cancelled' | 'timeout';

type JobRow = {
  id: string;
  team_id: string;
  actor_id: string;
  device_id: string;
  agent_id: string;
  local_agent_id: string | null;
  model: string;
  project_id: string | null;
  project_name: string;
  new_project_json: string | null;
  request_hash: string;
  status: SmartPreviewStatus;
  prompt: string;
  size: string;
  strategy: string;
  candidates_json: string;
  milestones_json: string;
  plan_json: string | null;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  claim_id: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  expires_at: string;
  cancel_requested_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type SmartPreviewDeps = {
  db: () => DbHandle;
  devices: () => DeviceService;
  authorize: (
    request: FastifyRequest,
    teamId: string,
    permission: 'issue.write' | 'run.execute',
  ) => string;
  now?: () => number;
  timeoutMs?: number;
  leaseMs?: number;
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function parseVersion(value: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersion(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

export type SmartPreviewCompatibility = {
  compatible: boolean;
  protocolVersion: number;
  minDeviceVersion: string;
  reason: 'ok' | 'offline' | 'version_unknown' | 'version_unsupported';
};

export function smartPreviewCompatibility(device: DeviceView): SmartPreviewCompatibility {
  const base = {
    protocolVersion: SMART_PREVIEW_PROTOCOL_VERSION,
    minDeviceVersion: SMART_PREVIEW_MIN_DEVICE_VERSION,
  };
  if (device.status !== 'online') return { ...base, compatible: false, reason: 'offline' };
  if (!device.version?.trim()) return { ...base, compatible: false, reason: 'version_unknown' };
  const compared = compareVersion(device.version, SMART_PREVIEW_MIN_DEVICE_VERSION);
  if (compared === null) return { ...base, compatible: false, reason: 'version_unknown' };
  if (compared < 0) return { ...base, compatible: false, reason: 'version_unsupported' };
  return { ...base, compatible: true, reason: 'ok' };
}

function agentReady(agent: AgentCapabilityView): boolean {
  return agent.installed !== false && agent.status === 'ok' && agent.login !== 'logged-out';
}

function uniqueCandidates(rows: SmartPreviewCandidate[]): SmartPreviewCandidate[] {
  const seen = new Set<string>();
  const out: SmartPreviewCandidate[] = [];
  for (const row of rows) {
    const key = `${row.agentId}\0${row.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...row, order: out.length + 1 });
    if (out.length >= 100) break;
  }
  return out;
}

function candidateFor(
  agent: AgentCapabilityView,
  model: string,
  order: number,
): SmartPreviewCandidate {
  return {
    order,
    agentId: agent.agentId ?? agent.localAgentId ?? '',
    ...(agent.localAgentId ? { localAgentId: agent.localAgentId } : {}),
    model,
    name: agentLabel(agent),
    label: model,
  };
}

/** 显式白名单按目标电脑的真实能力重新解析；省略时生成真实候选顺序。 */
function resolvePreviewCandidates(
  agents: AgentCapabilityView[],
  requested: SmartPreviewRequest['candidates'],
  deviceId: string,
): SmartPreviewCandidate[] {
  if (requested.length > 0) {
    const rows: SmartPreviewCandidate[] = [];
    for (const item of requested) {
      if (item.deviceId && item.deviceId !== deviceId) {
        throw appError('VALIDATION_ERROR', '候选执行者必须来自目标电脑');
      }
      const agent = findDeviceCapability(agents, item);
      if (!agent) throw appError('VALIDATION_ERROR', '目标电脑上没有所选执行智能体');
      if (!agent.agentId && !agent.localAgentId) {
        throw appError('AGENT_OFFLINE', `${agentLabel(agent)} 缺少可寻址 ID，请重新同步设备能力`);
      }
      if (!agentReady(agent)) {
        throw appError('AGENT_OFFLINE', `${agentLabel(agent)} 当前不可用，请先在电脑端启用并登录`);
      }
      const model = agent.models.find((value) => value === item.model);
      if (!model) {
        throw appError('VALIDATION_ERROR', `${agentLabel(agent)} 的候选模型已变化，请重新选择`);
      }
      rows.push(candidateFor(agent, model, rows.length + 1));
    }
    return uniqueCandidates(rows);
  }
  const rows: SmartPreviewCandidate[] = [];
  for (const agent of agents) {
    if (!agentReady(agent) || agent.models.length === 0) continue;
    if (!agent.agentId && !agent.localAgentId) continue;
    const models = agent.defaultModel
      ? [agent.defaultModel, ...agent.models.filter((model) => model !== agent.defaultModel)]
      : agent.models;
    for (const model of models) rows.push(candidateFor(agent, model, rows.length + 1));
    if (rows.length >= 100) break;
  }
  return uniqueCandidates(rows);
}

function requestHash(body: SmartPreviewRequest): string {
  return digest([
    body.deviceId,
    body.agentId,
    body.localAgentId ?? '',
    body.model,
    body.projectId ?? '',
    body.newProject ?? null,
    body.requirement,
    body.size,
    body.strategy,
    // 只哈希用户输入，不哈希由电脑能力自动补全的候选；否则电脑模型列表变化
    // 会让同一 requestId 的重试误判为“内容不同”。
    body.candidates.map((candidate) => [
      candidate.agentId,
      candidate.model,
      candidate.deviceId ?? '',
      candidate.localAgentId ?? '',
    ]),
  ]);
}

function jobView(row: JobRow): SmartPreviewReceipt {
  const candidates = parseJson<SmartPreviewCandidate[]>(row.candidates_json, []);
  const plan = parseJson<IssuePlan | null>(row.plan_json, null);
  const result = parseJson<{ error?: SmartPreviewError } | null>(row.result_json, null);
  const error = row.error_code
    ? { code: row.error_code, message: row.error_message ?? '预览失败' }
    : result?.error;
  return {
    requestId: row.id,
    previewId: row.id,
    status: row.status,
    deviceId: row.device_id,
    agentId: row.agent_id,
    localAgentId: row.local_agent_id,
    model: row.model,
    project: { id: row.project_id, name: row.project_name },
    size: row.size,
    strategy: row.strategy,
    candidates,
    milestones: parseJson<string[]>(row.milestones_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    ...(plan && row.status === 'succeeded' ? { plan } : {}),
    ...(error ? { error } : {}),
  };
}

function resultHash(input: {
  status: 'succeeded' | 'failed';
  plan?: IssuePlan;
  milestones: string[];
  error?: SmartPreviewError;
}): string {
  return digest([
    input.status,
    input.status === 'succeeded' ? (input.plan ?? null) : null,
    input.status === 'succeeded' ? input.milestones : [],
    input.error ?? null,
  ]);
}

function sameResult(row: JobRow, hash: string): boolean {
  const stored = parseJson<{ resultHash?: string } | null>(row.result_json, null);
  return stored?.resultHash === hash;
}

function errorCode(value: string | undefined): string {
  const code = value
    ?.trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 64);
  return code || 'PREVIEW_FAILED';
}

export class SmartPreviewService {
  private readonly deps: SmartPreviewDeps;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly leaseMs: number;

  constructor(deps: SmartPreviewDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.timeoutMs = Math.max(15_000, deps.timeoutMs ?? SMART_PREVIEW_DEFAULT_TIMEOUT_MS);
    this.leaseMs = Math.max(5_000, deps.leaseMs ?? SMART_PREVIEW_CLAIM_LEASE_MS);
  }

  private get db(): DbHandle {
    return this.deps.db();
  }

  private expire(): void {
    const at = iso(this.now());
    this.db.sqlite
      .prepare(
        `UPDATE smart_preview_jobs
            SET status = 'timeout', error_code = 'PREVIEW_TIMEOUT',
                error_message = '预览超时，目标电脑未在时限内返回结果',
                completed_at = ?, updated_at = ?
          WHERE status IN ('queued', 'claimed') AND expires_at <= ?`,
      )
      .run(at, at, at);
  }

  private row(teamId: string, previewId: string): JobRow | undefined {
    return this.db.sqlite
      .prepare('SELECT * FROM smart_preview_jobs WHERE id = ? AND team_id = ?')
      .get(previewId, teamId) as JobRow | undefined;
  }

  private saveJob(row: JobRow, patch: Partial<JobRow>): JobRow {
    const next = { ...row, ...patch, updated_at: iso(this.now()) };
    this.db.sqlite
      .prepare(
        `UPDATE smart_preview_jobs
            SET status = ?, claim_id = ?, claimed_at = ?, lease_expires_at = ?,
                plan_json = ?, result_json = ?, error_code = ?, error_message = ?,
                cancel_requested_at = ?, updated_at = ?, completed_at = ?
          WHERE id = ?`,
      )
      .run(
        next.status,
        next.claim_id,
        next.claimed_at,
        next.lease_expires_at,
        next.plan_json,
        next.result_json,
        next.error_code,
        next.error_message,
        next.cancel_requested_at,
        next.updated_at,
        next.completed_at,
        next.id,
      );
    return next;
  }

  create(
    teamId: string,
    actorId: string,
    body: SmartPreviewRequest,
  ): { created: boolean; receipt: SmartPreviewReceipt } {
    const requestId = body.requestId ?? randomUUID();
    const hash = requestHash(body);
    const prior = this.db.sqlite
      .prepare('SELECT * FROM smart_preview_jobs WHERE team_id = ? AND actor_id = ? AND id = ?')
      .get(teamId, actorId, requestId) as JobRow | undefined;
    if (prior) {
      if (prior.request_hash !== hash) {
        throw appError('CONFLICT', '该请求编号已用于不同的预览内容，请使用新的 requestId');
      }
      // 重试/断线重连先返回原任务，不再要求目标电脑此刻仍在线。
      return { created: false, receipt: jobView(prior) };
    }
    const prepared = this.prepare(teamId, actorId, body);
    const at = iso(this.now());
    const timeoutMs = Math.max(
      15_000,
      body.timeoutSeconds ? body.timeoutSeconds * 1000 : this.timeoutMs,
    );
    const result = this.db.sqlite
      .transaction((): { created: boolean; row: JobRow } => {
        const raced = this.db.sqlite
          .prepare('SELECT * FROM smart_preview_jobs WHERE team_id = ? AND actor_id = ? AND id = ?')
          .get(teamId, actorId, requestId) as JobRow | undefined;
        if (raced) {
          if (raced.request_hash !== hash) {
            throw appError('CONFLICT', '该请求编号已用于不同的预览内容，请使用新的 requestId');
          }
          return { created: false, row: raced };
        }
        try {
          this.db.sqlite
            .prepare(
              `INSERT INTO smart_preview_jobs
               (id, team_id, actor_id, device_id, agent_id, local_agent_id, model, project_id,
                project_name, new_project_json, request_hash, status, prompt, size, strategy,
                candidates_json, milestones_json, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              requestId,
              teamId,
              actorId,
              body.deviceId,
              prepared.agentId,
              prepared.localAgentId,
              body.model,
              body.projectId ?? null,
              prepared.projectName,
              body.newProject ? JSON.stringify(body.newProject) : null,
              hash,
              prepared.prompt,
              body.size,
              body.strategy,
              JSON.stringify(prepared.candidates),
              JSON.stringify(prepared.milestones),
              iso(this.now() + timeoutMs),
              at,
              at,
            );
        } catch (error) {
          if (/UNIQUE constraint failed: smart_preview_jobs\.id/.test(String(error))) {
            throw appError('CONFLICT', '该请求编号已被其他账号使用，请更换 requestId');
          }
          throw error;
        }
        return {
          created: true,
          row: this.row(teamId, requestId)!,
        };
      })
      .immediate();
    return { created: result.created, receipt: jobView(result.row) };
  }

  private prepare(teamId: string, actorId: string, body: SmartPreviewRequest) {
    const { device, agents } = deviceAgents(this.deps, teamId, actorId, body.deviceId);
    const compatibility = smartPreviewCompatibility(device);
    if (!compatibility.compatible) {
      if (compatibility.reason === 'offline') {
        throw appError('DEVICE_OFFLINE', '目标电脑不在线，请先启动 Daxe 桌面端并保持连接', {
          deviceId: device.id,
          reason: 'offline',
        });
      }
      throw appError('CONFLICT', '目标电脑版本不支持手机智能拆分预览，请升级 Daxe 桌面端', {
        deviceId: device.id,
        reason: compatibility.reason,
        minDeviceVersion: SMART_PREVIEW_MIN_DEVICE_VERSION,
      });
    }
    const target = findDeviceCapability(agents, {
      agentId: body.agentId,
      model: body.model,
      ...(body.localAgentId ? { localAgentId: body.localAgentId } : {}),
      deviceId: body.deviceId,
    });
    if (!target) {
      throw appError('AGENT_OFFLINE', '目标电脑上没有该规划智能体，请重新选择', {
        reason: 'agent_missing',
      });
    }
    if (!agentReady(target)) {
      throw appError('AGENT_OFFLINE', `${agentLabel(target)} 当前不可用，请在电脑端启用并登录`, {
        reason: target.status === 'paused' ? 'paused' : 'not_ready',
      });
    }
    if (!target.models.includes(body.model)) {
      throw appError('VALIDATION_ERROR', `${agentLabel(target)} 没有所选模型，请重新选择`);
    }
    const agentId = target.agentId ?? target.localAgentId;
    if (!agentId) throw appError('AGENT_OFFLINE', '该规划智能体缺少可寻址 ID');

    const candidates = resolvePreviewCandidates(agents, body.candidates, body.deviceId);
    const project = body.projectId
      ? projectForTeam(this.db, teamId, body.projectId)
      : {
          name: body.newProject!.name,
          milestones: [] as { id: string; name: string; state: string }[],
        };
    const milestones = project.milestones.filter((m) => m.state === 'open').map((m) => m.name);
    const prompt = draftPrompt(
      { ...body, detailMode: 'standard', candidates: [], attachments: [] },
      project.name,
      milestones,
      candidates.map((candidate) => ({
        agentId: candidate.agentId,
        model: candidate.model,
        name: candidate.name,
        label: candidate.label,
        tier: inferModelTier(candidate.model, candidate.label),
      })),
      body.newProject?.description
        ? { isNewProject: true, projectDescription: body.newProject.description }
        : {
            isNewProject: body.newProject !== undefined,
          },
    );
    return {
      agentId,
      localAgentId: target.localAgentId,
      candidates,
      milestones,
      projectName: project.name,
      prompt,
    };
  }

  getForActor(teamId: string, actorId: string, previewId: string): SmartPreviewReceipt {
    this.expire();
    const row = this.db.sqlite
      .prepare('SELECT * FROM smart_preview_jobs WHERE id = ? AND team_id = ? AND actor_id = ?')
      .get(previewId, teamId, actorId) as JobRow | undefined;
    if (!row) throw appError('NOT_FOUND', '预览不存在或不属于当前账号');
    return jobView(row);
  }

  cancel(
    teamId: string,
    actorId: string,
    previewId: string,
  ): { changed: boolean; receipt: SmartPreviewReceipt } {
    this.expire();
    const row = this.db.sqlite
      .prepare('SELECT * FROM smart_preview_jobs WHERE id = ? AND team_id = ? AND actor_id = ?')
      .get(previewId, teamId, actorId) as JobRow | undefined;
    if (!row) throw appError('NOT_FOUND', '预览不存在或不属于当前账号');
    if (['succeeded', 'failed', 'cancelled', 'timeout'].includes(row.status)) {
      return { changed: false, receipt: jobView(row) };
    }
    const at = iso(this.now());
    const next = this.saveJob(row, {
      status: 'cancelled',
      cancel_requested_at: at,
      completed_at: at,
    });
    return { changed: true, receipt: jobView(next) };
  }

  capabilities(teamId: string, actorId: string) {
    const service = this.deps.devices();
    const devices = service
      .list(scopeForOwner({ ownerId: actorId, teamId, teamIds: [teamId] }))
      .filter(
        (device) =>
          device.teamId === teamId || (device.teamId === null && device.ownerId === actorId),
      )
      .map((device) => {
        const compatibility = smartPreviewCompatibility(device);
        const agents = service
          .listAgentCapabilities(device.id)
          .filter((agent) => agent.enabled)
          .map((agent) => ({
            agentId: agent.agentId ?? agent.localAgentId,
            localAgentId: agent.localAgentId,
            name: agentLabel(agent),
            kind: agent.kind,
            status: agent.status,
            login: agent.login,
            enabled: agent.enabled,
            ready: agentReady(agent),
            defaultModel: agent.defaultModel,
            models: agent.models.map((model) => ({ id: model, label: model })),
          }));
        return {
          id: device.id,
          name: device.name,
          status: device.status,
          version: device.version,
          lastSeenAt: device.lastSeenAt,
          compatible: compatibility.compatible,
          incompatibility: compatibility.compatible ? null : compatibility.reason,
          agents,
        };
      });
    return {
      protocol: {
        name: SMART_PREVIEW_PROTOCOL,
        version: SMART_PREVIEW_PROTOCOL_VERSION,
        minDeviceVersion: SMART_PREVIEW_MIN_DEVICE_VERSION,
      },
      strategies: ['standard', 'fast', 'economy'],
      sizes: issueScales.map((scale) => ({ id: scale.id, name: scale.name })),
      projects: new ProjectService(this.db)
        .listProjects({ teamId })
        .map(({ id: projectId, name }) => ({
          id: projectId,
          name,
        })),
      devices,
    };
  }

  claim(device: DeviceView, input: z.infer<typeof claimSchema>) {
    if (device.status !== 'online') {
      throw appError('DEVICE_OFFLINE', '电脑当前离线，无法领取预览任务', {
        deviceId: device.id,
        reason: 'offline',
      });
    }
    this.assertDeviceTeam(device, input.teamId);
    this.expire();
    const now = this.now();
    const at = iso(now);
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM smart_preview_jobs
          WHERE team_id = ? AND device_id = ? AND status IN ('queued', 'claimed')
          ORDER BY created_at, rowid LIMIT 20`,
      )
      .all(input.teamId, device.id) as JobRow[];
    const items: Array<Record<string, unknown>> = [];
    const claim = this.db.sqlite.prepare(
      `UPDATE smart_preview_jobs
          SET status = 'claimed', claim_id = ?, claimed_at = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND team_id = ? AND device_id = ? AND status IN ('queued', 'claimed')
          AND (status = 'queued' OR claim_id = ? OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    );
    for (const row of rows) {
      if (items.length >= input.limit) break;
      if (!this.actorAllowed(row.team_id, row.actor_id)) {
        this.fail(row, 'AUTHORIZATION_REVOKED', '发起人已失去当前团队的建单或执行权限');
        continue;
      }
      let resume = false;
      if (row.status === 'claimed') {
        const leaseActive = row.lease_expires_at !== null && Date.parse(row.lease_expires_at) > now;
        if (leaseActive && row.claim_id !== input.claimId) continue;
        resume = leaseActive && row.claim_id === input.claimId;
      }
      // 条件更新让多进程/双 worker 同时领取时只有一个能拿到任务。
      const changed = claim.run(
        input.claimId,
        row.claimed_at ?? at,
        iso(now + this.leaseMs),
        at,
        row.id,
        input.teamId,
        device.id,
        input.claimId,
        at,
      );
      if (changed.changes === 0) continue;
      const claimed = this.row(input.teamId, row.id)!;
      items.push({
        previewId: claimed.id,
        teamId: claimed.team_id,
        actorId: claimed.actor_id,
        deviceId: claimed.device_id,
        agentId: claimed.agent_id,
        localAgentId: claimed.local_agent_id,
        model: claimed.model,
        prompt: claimed.prompt,
        project: { id: claimed.project_id, name: claimed.project_name },
        newProject: parseJson<unknown>(claimed.new_project_json, null),
        size: claimed.size,
        strategy: claimed.strategy,
        candidates: parseJson<SmartPreviewCandidate[]>(claimed.candidates_json, []),
        milestones: parseJson<string[]>(claimed.milestones_json, []),
        resume,
        claimId: input.claimId,
        leaseExpiresAt: claimed.lease_expires_at,
        expiresAt: claimed.expires_at,
        status: claimed.status,
      });
    }
    return {
      claimExpiresAt: iso(now + this.leaseMs),
      nextPollMs: items.length > 0 ? 500 : 3000,
      items,
    };
  }

  observe(device: DeviceView, teamId: string, previewId: string) {
    this.assertDeviceTeam(device, teamId);
    this.expire();
    const row = this.row(teamId, previewId);
    if (!row || row.device_id !== device.id) throw appError('NOT_FOUND', '预览任务不存在');
    return {
      previewId: row.id,
      status: row.status,
      cancelRequested: Boolean(row.cancel_requested_at),
      expiresAt: row.expires_at,
      completedAt: row.completed_at,
    };
  }

  result(device: DeviceView, previewId: string, input: z.infer<typeof resultSchema>) {
    this.assertDeviceTeam(device, input.teamId);
    this.expire();
    const row = this.row(input.teamId, previewId);
    if (!row || row.device_id !== device.id) throw appError('NOT_FOUND', '预览任务不存在');
    if (row.status === 'cancelled') {
      throw appError('CONFLICT', '预览已取消，结果不再接收', { reason: 'cancelled' });
    }
    if (row.status === 'timeout') {
      throw appError('CONFLICT', '预览已超时，结果不再接收', { reason: 'timeout' });
    }
    if (row.status === 'queued') {
      throw appError('CONFLICT', '预览尚未被电脑领取', { reason: 'claim_required' });
    }
    if (!this.actorAllowed(row.team_id, row.actor_id)) {
      this.fail(row, 'AUTHORIZATION_REVOKED', '发起人已失去当前团队的建单或执行权限');
      throw appError('FORBIDDEN', '发起人已失去当前团队的建单或执行权限');
    }
    if (row.claim_id !== input.claimId) {
      throw appError('CONFLICT', '领取编号不一致，拒绝覆盖其它电脑的结果', {
        reason: 'claim_mismatch',
      });
    }

    let plan: IssuePlan | undefined;
    let error: SmartPreviewError | undefined;
    if (input.status === 'succeeded') {
      const count = parseJson<SmartPreviewCandidate[]>(row.candidates_json, []).length;
      try {
        plan = validateDraft(input.plan, count, row.size);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : '草案无效';
        this.fail(row, 'INVALID_PLAN', message);
        throw appError('VALIDATION_ERROR', message, { reason: 'invalid_plan' });
      }
    } else {
      if (!input.error) throw appError('VALIDATION_ERROR', '失败回执必须包含错误信息');
      error = {
        code: errorCode(input.error.code),
        message: input.error.message.slice(0, 1000),
      };
    }
    const hash = resultHash({
      status: input.status,
      ...(plan ? { plan } : {}),
      milestones: input.milestones,
      ...(error ? { error } : {}),
    });
    if (row.status === 'succeeded' || row.status === 'failed') {
      if (sameResult(row, hash)) return { duplicate: true, receipt: jobView(row) };
      throw appError('CONFLICT', '该预览已有不同的结果，请勿重复提交', {
        reason: 'result_conflict',
      });
    }
    const at = iso(this.now());
    const patch: Partial<JobRow> =
      input.status === 'succeeded'
        ? {
            status: 'succeeded',
            plan_json: JSON.stringify(plan),
            result_json: JSON.stringify({ resultHash: hash }),
            error_code: null,
            error_message: null,
            completed_at: at,
          }
        : {
            status: 'failed',
            result_json: JSON.stringify({ resultHash: hash }),
            error_code: error!.code,
            error_message: error!.message,
            completed_at: at,
          };
    const next = this.saveJob(row, patch);
    return { duplicate: false, receipt: jobView(next) };
  }

  private fail(row: JobRow, code: string, message: string): JobRow {
    const at = iso(this.now());
    const error = { code, message: message.slice(0, 1000) };
    return this.saveJob(row, {
      status: 'failed',
      error_code: error.code,
      error_message: error.message,
      result_json: JSON.stringify({
        resultHash: resultHash({ status: 'failed', milestones: [], error }),
      }),
      completed_at: at,
    });
  }

  private assertDeviceTeam(device: DeviceView, teamId: string): void {
    if (device.teamId === teamId) return;
    if (device.teamId) throw appError('FORBIDDEN', '该电脑已绑定其它团队，不能领取本团队预览');
    const member = this.db.sqlite
      .prepare('SELECT 1 FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, device.ownerId);
    if (!member) throw appError('FORBIDDEN', '该电脑的账号不属于当前团队');
  }

  /** 领取/回传时复核账号仍在团队且仍有建单与执行权限。 */
  private actorAllowed(teamId: string, actorId: string): boolean {
    const row = this.db.sqlite
      .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, actorId) as { role: string } | undefined;
    return Boolean(
      row && isRole(row.role) && can(row.role, 'issue.write') && can(row.role, 'run.execute'),
    );
  }
}

function mobileScope(request: FastifyRequest, deps: SmartPreviewDeps) {
  if (request.headers['x-daex-device-token']) {
    throw appError('FORBIDDEN', '手机预览只接受登录态，不接受电脑设备凭据');
  }
  if (Object.keys(request.headers).some((key) => key.toLowerCase().startsWith('x-daex-mcp-'))) {
    throw appError('FORBIDDEN', '手机预览不得携带 MCP 密钥，请使用手机登录态');
  }
  const { teamId } = request.params as { teamId: string };
  const actor = deps.authorize(request, teamId, 'issue.write');
  deps.authorize(request, teamId, 'run.execute');
  return { teamId, actor };
}

function deviceScope(request: FastifyRequest, deps: SmartPreviewDeps): DeviceView {
  const header = request.headers['x-daex-device-token'];
  const token = Array.isArray(header) ? header[0] : header;
  if (typeof token !== 'string' || !token.trim()) {
    throw appError('UNAUTHORIZED', '需要已配对电脑的设备凭据');
  }
  const device = deps.devices().authenticate(token.trim());
  if (!device) throw appError('UNAUTHORIZED', '设备凭据无效或已解绑');
  return device;
}

export function registerSmartPreviewRoutes(app: FastifyInstance, deps: SmartPreviewDeps): void {
  const service = new SmartPreviewService(deps);
  const mobile = '/api/smart-issues/:teamId';

  app.get(mobile + '/capabilities', async (request) => {
    const { teamId, actor } = mobileScope(request, deps);
    return service.capabilities(teamId, actor);
  });

  app.post(mobile + '/previews', async (request, reply) => {
    const { teamId, actor } = mobileScope(request, deps);
    const parsed = previewRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw appError(
        'VALIDATION_ERROR',
        '请检查目标电脑、规划智能体、模型、项目、需求与候选范围',
        parsed.error.issues.map((issue) => issue.path.join('.') || 'body'),
      );
    }
    const result = service.create(teamId, actor, parsed.data);
    return reply.status(result.created ? 202 : 200).send(result.receipt);
  });

  app.get(mobile + '/previews/:previewId', async (request) => {
    const { teamId, actor } = mobileScope(request, deps);
    const { previewId } = request.params as { previewId: string };
    return service.getForActor(teamId, actor, previewId);
  });

  app.post(mobile + '/previews/:previewId/cancel', async (request) => {
    const { teamId, actor } = mobileScope(request, deps);
    const { previewId } = request.params as { previewId: string };
    return service.cancel(teamId, actor, previewId);
  });

  // 以下路由只供已配对电脑使用，不属于 Android 公开契约。
  app.post('/api/smart-preview/cloud/claim', async (request) => {
    const device = deviceScope(request, deps);
    const parsed = claimSchema.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '领取参数无效');
    if (parsed.data.protocolVersion > SMART_PREVIEW_PROTOCOL_VERSION) {
      throw appError('CONFLICT', '电脑端预览协议版本高于服务端，请升级服务端', {
        protocolVersion: SMART_PREVIEW_PROTOCOL_VERSION,
      });
    }
    return service.claim(device, parsed.data);
  });

  app.get('/api/smart-preview/cloud/previews/:previewId', async (request) => {
    const device = deviceScope(request, deps);
    const { previewId } = request.params as { previewId: string };
    const teamId = String((request.query as { teamId?: unknown }).teamId ?? '').trim();
    if (!teamId) throw appError('VALIDATION_ERROR', '缺少 teamId');
    return service.observe(device, teamId, previewId);
  });

  app.post('/api/smart-preview/cloud/previews/:previewId/result', async (request) => {
    const device = deviceScope(request, deps);
    const { previewId } = request.params as { previewId: string };
    const parsed = resultSchema.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '结果参数无效');
    return service.result(device, previewId, parsed.data);
  });
}

export type SmartPreviewClaimItem = {
  previewId: string;
  teamId: string;
  actorId: string;
  deviceId: string;
  agentId: string;
  localAgentId: string | null;
  model: string;
  prompt: string;
  project: { id: string | null; name: string };
  newProject: unknown;
  size: string;
  strategy: string;
  candidates: SmartPreviewCandidate[];
  milestones: string[];
  resume: boolean;
  claimId: string;
  leaseExpiresAt: string | null;
  expiresAt: string;
  status: string;
};

export type SmartPreviewDraftInput = {
  teamId: string;
  actorId: string;
  agentId: string;
  model: string;
  prompt: string;
  projectId: string;
  projectName: string;
};

export type SmartPreviewCloudExecutorOptions = {
  baseUrl: string;
  /** 已配对电脑的设备 token；只放请求头，不进入 URL。 */
  deviceToken: string;
  teamId: string;
  /** 稳定领取编号；同一进程重连复用，避免另一个 worker 抢走在途任务。 */
  claimId?: string;
  /** 本机规划执行器；生产接 PatrolService.draftIssues，测试可注入假实现。 */
  draft: (input: SmartPreviewDraftInput, signal: AbortSignal) => Promise<string>;
  /** 云端 agent_id 与本地库不一致时，用 local_agent_id 映射到本机智能体。 */
  resolveAgentId?: (item: SmartPreviewClaimItem) => string;
  /** 云端团队 ID → 本机团队 ID（M6 同步映射）；缺省按同 ID。 */
  resolveTeamId?: (item: SmartPreviewClaimItem) => string;
  /** 云端项目 ID → 本机项目 ID；缺省按同 ID。 */
  resolveProjectId?: (item: SmartPreviewClaimItem) => string | undefined;
  intervalMs?: number;
  observeMs?: number;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  logger?: (message: string) => void;
};

/**
 * 电脑侧预览执行器（服务端与桌面共用）。
 *
 * 与 AND-17/AND-21 的领取模型一致：设备凭据 + team 范围，领取后执行本机规划智能体；
 * 同一 previewId 的终态由云端去重，断线重连可凭同一 claimId 续领（resume）。
 */
export class SmartPreviewCloudExecutor {
  private readonly options: SmartPreviewCloudExecutorOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly claimId: string;
  private readonly intervalMs: number;
  private readonly observeMs: number;
  private readonly requestTimeoutMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;
  private active?: AbortController;
  private readonly results = new Map<
    string,
    { status: 'succeeded'; plan: IssuePlan; milestones: string[] }
  >();

  constructor(options: SmartPreviewCloudExecutorOptions) {
    if (!options.baseUrl.trim()) throw new Error('缺少云端预览地址');
    if (!options.deviceToken.trim()) throw new Error('缺少电脑配对凭证');
    if (!options.teamId.trim()) throw new Error('缺少团队范围');
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
    this.claimId = options.claimId ?? `smart_${randomUUID()}`;
    this.intervalMs = Math.max(500, options.intervalMs ?? 3_000);
    this.observeMs = Math.max(200, options.observeMs ?? 1_000);
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 15_000);
  }

  get status() {
    return { claimId: this.claimId, running: this.running, stopped: this.stopped };
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.syncOnce().catch((error) => this.log(error));
    this.timer = setInterval(() => {
      void this.syncOnce().catch((error) => this.log(error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.active?.abort();
  }

  async syncOnce(): Promise<{ claimed: number; completed: number; failed: number }> {
    if (this.running || this.stopped) return { claimed: 0, completed: 0, failed: 0 };
    this.running = true;
    const summary = { claimed: 0, completed: 0, failed: 0 };
    try {
      const claimed = await this.request<{ items?: SmartPreviewClaimItem[] }>(
        '/api/smart-preview/cloud/claim',
        {
          method: 'POST',
          body: JSON.stringify({
            teamId: this.options.teamId,
            claimId: this.claimId,
            limit: 2,
            protocolVersion: SMART_PREVIEW_PROTOCOL_VERSION,
          }),
        },
      );
      for (const item of claimed.items ?? []) {
        if (this.stopped) break;
        summary.claimed += 1;
        try {
          if (await this.run(item)) summary.completed += 1;
        } catch (error) {
          summary.failed += 1;
          this.log(error);
        }
      }
      return summary;
    } finally {
      this.running = false;
    }
  }

  private async run(item: SmartPreviewClaimItem): Promise<boolean> {
    const cached = this.results.get(item.previewId);
    if (item.resume && cached) {
      await this.postResult(item, cached);
      return true;
    }
    const controller = new AbortController();
    this.active = controller;
    let failed = false;
    const observe = setInterval(() => {
      void this.observe(item)
        .then((state) => {
          if (['cancelled', 'timeout', 'succeeded', 'failed'].includes(state.status)) {
            controller.abort();
          }
        })
        .catch(() => undefined);
    }, this.observeMs);
    observe.unref?.();
    try {
      const agentId = this.options.resolveAgentId?.(item) ?? item.localAgentId ?? item.agentId;
      const teamId = this.options.resolveTeamId?.(item) ?? item.teamId;
      const projectId =
        this.options.resolveProjectId?.(item) ?? item.project.id ?? 'new-project-draft';
      const output = await this.options.draft(
        {
          teamId,
          actorId: item.actorId,
          agentId,
          model: item.model,
          prompt: item.prompt,
          projectId,
          projectName: item.project.name,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return false;
      const plan = validateDraft(parseDraftOutput(output), item.candidates.length, item.size);
      const result = { status: 'succeeded' as const, plan, milestones: item.milestones };
      this.results.set(item.previewId, result);
      await this.postResult(item, result);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      failed = true;
      const code =
        error instanceof Error && 'code' in error ? String(error.code) : 'PREVIEW_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      await this.postResult(item, {
        status: 'failed',
        milestones: [],
        error: { code, message: message.slice(0, 1000) },
      }).catch((cause) => this.log(cause));
      return false;
    } finally {
      clearInterval(observe);
      if (this.active === controller) this.active = undefined;
      if (failed) this.log(new Error(`预览 ${item.previewId} 执行失败`));
    }
  }

  private async observe(item: SmartPreviewClaimItem) {
    return this.request<{ status: string }>(
      `/api/smart-preview/cloud/previews/${encodeURIComponent(item.previewId)}?teamId=${encodeURIComponent(item.teamId)}`,
      { method: 'GET' },
    );
  }

  private async postResult(
    item: SmartPreviewClaimItem,
    result:
      | { status: 'succeeded'; plan: IssuePlan; milestones: string[] }
      | { status: 'failed'; milestones: string[]; error: { code: string; message: string } },
  ) {
    await this.request(
      `/api/smart-preview/cloud/previews/${encodeURIComponent(item.previewId)}/result`,
      {
        method: 'POST',
        body: JSON.stringify({
          teamId: item.teamId,
          claimId: this.claimId,
          ...result,
        }),
      },
    );
  }

  private async request<T = unknown>(
    path: string,
    init: { method: string; body?: string },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
      method: init.method,
      headers: {
        'content-type': 'application/json',
        'x-daex-device-token': this.options.deviceToken,
      },
      body: init.body,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const text = await response.text();
    let body: unknown = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 500) };
      }
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
      const failure = new Error(error?.message ?? `预览云请求失败 (${response.status})`);
      (failure as Error & { code?: string; status?: number }).code = error?.code;
      (failure as Error & { status?: number }).status = response.status;
      throw failure;
    }
    return body as T;
  }

  private log(error: unknown): void {
    this.options.logger?.(
      `智能预览云执行器：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
