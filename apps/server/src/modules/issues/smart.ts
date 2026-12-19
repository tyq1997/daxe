import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ISSUE_PLANNING_GUIDE, checkIssuePlan, issueScales, type IssuePlan } from '@daex/core/mcp-guide';
import type { DbHandle } from '../../db/client.ts';
import { AppError, appError, type ErrorCode } from '../../http/errors.ts';
import type { PatrolService } from '../automation-patrol/service.ts';
import { PatrolBlock } from '../automation-patrol/repository.ts';
import { scopeForOwner, type AgentCapabilityView, type DeviceService } from '../devices/service.ts';
import { extractTextFromBuffer } from '../kb/extract.ts';
import { ProjectService } from '../projects/service.ts';
import { projectTeamIds } from '../projects/teams.ts';
import { CreateMilestoneSchema, CreateProjectSchema } from '../projects/schemas.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { IssueService } from './service.ts';
import { CreateIssueSchema } from './schemas.ts';

const id = z.string().trim().min(1).max(128);
/**
 * 执行候选白名单。桌面端只传 agentId/model；手机经云通道时额外带 deviceId，
 * 让确认阶段能按同一台已配对电脑重新校验模型与团队范围。
 */
export const candidatePairSchema = z.object({
  agentId: id,
  model: z.string().trim().min(1).max(1024),
  deviceId: id.optional(),
  localAgentId: id.optional(),
});
const pair = candidatePairSchema;
export const newProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(10_000).optional(),
});
const ATTACHMENT_MAX_COUNT = 10;
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_MAX_TEXT_CHARS = 12_000;
const ATTACHMENT_TOTAL_TEXT_CHARS = 28_000;
const attachmentSchema = z.object({
  name: z.string().trim().min(1).max(255).refine(
    name => !Array.from(name).some(ch => ch === '/' || ch === '\\' || ch.charCodeAt(0) < 32),
  ),
  mimeType: z.string().trim().max(120).optional(),
  base64: z.string().min(1).max(4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3) + 16),
});
const targetFields = {
  projectId: id.optional(),
  newProject: newProjectSchema.optional(),
  candidates: z.array(pair).max(100).default([]),
};
const preview = z.object({
  ...targetFields,
  ...pair.shape,
  requirement: z.string().trim().max(16000).default(''),
  attachments: z.array(attachmentSchema).max(ATTACHMENT_MAX_COUNT).default([]),
  size: z.enum(['auto', 'local', 'single', 'module', 'flow', 'domain', 'product']),
  strategy: z.enum(['standard', 'fast', 'economy']).default('standard'),
  detailMode: z.enum(['detailed', 'standard']).default('detailed'),
}).refine(d => Boolean(d.projectId || d.newProject), '请选择已有项目或填写新项目名称')
  .refine(d => Boolean(d.requirement.trim() || d.attachments.length), '请填写需求描述或上传附件');
const confirm = z.object({
  ...targetFields,
  requestId: z.uuid(),
  plan: z.unknown(),
}).refine(d => Boolean(d.projectId || d.newProject), '请选择已有项目或填写新项目名称');
type CandidateMetrics = {
  completedCount: number;
  firstPassRate: number;
  avgMinutes: number;
  avgCostYuan?: number;
};
type Candidate = z.infer<typeof pair> & {
  name: string;
  label: string;
  tier: 'high' | 'medium' | 'low';
  metrics?: CandidateMetrics;
};
type NewProjectInput = z.infer<typeof newProjectSchema>;
type StagedAttachment = {
  name: string;
  mimeType: string;
  sizeBytes: number;
  path: string;
  extractedText?: string;
  note?: string;
};
type Deps = {
  db(): DbHandle; issues(): IssueService;
  authorize(request: FastifyRequest, teamId: string, permission: 'issue.write' | 'run.execute'): string;
  desktop(request: FastifyRequest): boolean;
  /** 手机云通道确认时按已配对电脑重新校验候选模型；桌面端可不注入。 */
  devices?: () => DeviceService;
  draft: PatrolService['draftIssues'];
  catalog(team: string, actor: string, agent: string): Promise<{ name: string; models: { id: string; label: string; group?: string }[] }>;
};

function invalid(message: string): never { throw appError('VALIDATION_ERROR', message); }

function uniqueProjectSlug(db: DbHandle, name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : `project-${randomUUID().slice(0, 8)}`;
  const exists = (slug: string) => Boolean(db.sqlite.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug));
  if (!exists(base)) return base;
  for (let i = 0; i < 8; i++) {
    const candidate = `${base.slice(0, 108)}-${randomUUID().slice(0, 6)}`;
    if (!exists(candidate)) return candidate;
  }
  return `project-${randomUUID().slice(0, 12)}`;
}

async function stageAttachments(
  dbPath: string,
  items: z.infer<typeof attachmentSchema>[],
): Promise<{ dir: string | null; staged: StagedAttachment[] }> {
  if (!items.length) return { dir: null, staged: [] };
  const baseRoot = dbPath && dbPath !== ':memory:' ? dirname(dbPath) : tmpdir();
  const dir = join(baseRoot, 'smart-issue-attachments', randomUUID());
  mkdirSync(dir, { recursive: true });
  const staged: StagedAttachment[] = [];
  let remainingChars = ATTACHMENT_TOTAL_TEXT_CHARS;
  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const cleaned = item.base64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      const buffer = Buffer.from(cleaned, 'base64');
      if (buffer.length > ATTACHMENT_MAX_BYTES) {
        invalid(`附件「${item.name}」超过 10 MB 限制`);
      }
      const ext = extname(item.name).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
      const safeStem = item.name
        .slice(0, item.name.length - extname(item.name).length)
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '_')
        .slice(0, 60) || `file-${i + 1}`;
      const filePath = join(dir, `${String(i + 1).padStart(2, '0')}-${safeStem}${ext}`);
      writeFileSync(filePath, buffer);
      const mimeType = item.mimeType || 'application/octet-stream';
      const entry: StagedAttachment = {
        name: item.name,
        mimeType,
        sizeBytes: buffer.length,
        path: filePath,
      };
      const isImage = mimeType.startsWith('image/');
      if (!isImage && remainingChars > 0) {
        const extracted = await extractTextFromBuffer(item.name, buffer).catch(() => null);
        if (extracted && extracted.text.trim() && !extracted.text.includes('\0')) {
          const text = extracted.text.trim();
          const budget = Math.min(ATTACHMENT_MAX_TEXT_CHARS, remainingChars);
          entry.extractedText = text.length > budget
            ? text.slice(0, budget) + `\n…（已截断，完整文件见 ${filePath}）`
            : text;
          remainingChars -= entry.extractedText.length;
        } else if (extracted?.error) {
          entry.note = extracted.error;
        }
      } else if (isImage) {
        entry.note = '图片附件，可直接读取本地路径查看';
      }
      staged.push(entry);
    }
    return { dir, staged };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function projectForTeam(db: DbHandle, teamId: string, projectId: string) {
  const row = db.sqlite.prepare('SELECT name, description FROM projects WHERE id=? AND archived_at IS NULL').get(projectId) as { name: string; description: string | null } | undefined;
  if (!row || !projectTeamIds(db.sqlite, projectId).includes(teamId)) throw appError('NOT_FOUND', '项目已归档或不在当前团队');
  const milestones = db.sqlite.prepare('SELECT id, name, state FROM milestones WHERE project_id=? ORDER BY position, created_at')
    .all(projectId) as { id: string; name: string; state: string }[];
  return { ...row, milestones };
}

/**
 * 读取一台已配对电脑上已启用的智能体能力快照。
 *
 * 手机云通道不查云端本机 Agent 表，只用 M7-1 由电脑上报的能力快照；这样
 * “模型是否真实存在”以目标电脑为准，也不把 device token / MCP 密钥带进请求。
 */
export function deviceAgents(
  deps: Pick<Deps, 'devices'>,
  teamId: string,
  actorId: string,
  deviceId: string,
): { device: NonNullable<ReturnType<DeviceService['get']>>; agents: AgentCapabilityView[] } {
  const service = deps.devices?.();
  if (!service) throw appError('SERVICE_UNAVAILABLE', '服务端未启用设备能力查询');
  const device = service.get(
    deviceId,
    scopeForOwner({ ownerId: actorId, teamId, teamIds: [teamId] }),
  );
  if (!device) throw appError('NOT_FOUND', '设备不存在或不在当前团队');
  // 设备归属团队是硬边界；个人设备只允许其 owner 在团队内使用。
  if (device.teamId !== teamId && !(device.teamId === null && device.ownerId === actorId)) {
    throw appError('FORBIDDEN', '该电脑不属于当前团队');
  }
  return { device, agents: service.listAgentCapabilities(deviceId).filter((agent) => agent.enabled) };
}

export function agentLabel(agent: AgentCapabilityView) {
  return agent.name?.trim() || agent.kind;
}

export function findDeviceCapability(agents: AgentCapabilityView[], item: z.infer<typeof candidatePairSchema>) {
  return agents.find((agent) =>
    (agent.agentId && agent.agentId === item.agentId) ||
    (agent.localAgentId && agent.localAgentId === item.agentId) ||
    (item.localAgentId && agent.localAgentId === item.localAgentId),
  );
}

export function inferModelTier(modelId: string, label = ''): 'high' | 'medium' | 'low' {
  const text = `${modelId} ${label}`.toLowerCase();
  if (/(?:flash|lite|mini|nano|haiku|hy4|fast|small|air|8b|7b)/.test(text)) return 'low';
  if (/(?:opus|pro|max|ultra|neon|hydrogen|astra|sonnet|gpt-6|gpt-5|o3|r1|405b|reasoner)/.test(text)) return 'high';
  return 'medium';
}

function loadCandidateMetrics(db: DbHandle, teamId: string): Map<string, CandidateMetrics> {
  const map = new Map<string, CandidateMetrics>();
  try {
    const rows = db.sqlite.prepare(
      `SELECT r.agent_id AS agentId,
              COUNT(*) AS total,
              SUM(CASE WHEN r.status IN ('succeeded', 'done') THEN 1 ELSE 0 END) AS succeeded,
              AVG(CASE WHEN r.started_at IS NOT NULL AND r.finished_at IS NOT NULL
                THEN MAX(0, (julianday(r.finished_at) - julianday(r.started_at)) * 1440.0) END) AS avgMinutes,
              AVG(CASE WHEN r.cost_micro_yuan > 0 THEN r.cost_micro_yuan / 1000000.0 END) AS avgCostYuan
         FROM runs r
         JOIN agents a ON a.id = r.agent_id
        WHERE (a.team_id = ? OR a.team_id IS NULL)
          AND r.status IN ('succeeded', 'done', 'failed', 'error')
        GROUP BY r.agent_id`,
    ).all(teamId) as Array<{
      agentId: string;
      total: number;
      succeeded: number;
      avgMinutes: number | null;
      avgCostYuan: number | null;
    }>;
    for (const row of rows) {
      if (!row.total) continue;
      map.set(row.agentId, {
        completedCount: row.total,
        firstPassRate: Number((row.succeeded / row.total).toFixed(2)),
        avgMinutes: Number((row.avgMinutes ?? 0).toFixed(1)),
        ...(row.avgCostYuan != null ? { avgCostYuan: Number(row.avgCostYuan.toFixed(4)) } : {}),
      });
    }
  } catch {
    // 历史指标表不可用时静默回退为仅按能力档位匹配
  }
  return map;
}

async function resolveCandidates(deps: Deps, team: string, actor: string, pairs: z.infer<typeof pair>[], db?: DbHandle) {
  const catalogs = new Map<string, Awaited<ReturnType<Deps['catalog']>>>();
  const metricsByAgent = db ? loadCandidateMetrics(db, team) : new Map<string, CandidateMetrics>();
  const result: Candidate[] = [];
  for (const item of pairs) {
    if (item.deviceId) {
      const { agents } = deviceAgents(deps, team, actor, item.deviceId);
      const agent = findDeviceCapability(agents, item);
      if (!agent) invalid('该电脑上没有所选智能体，请重新选择');
      const model = agent.models.find((modelId) => modelId === item.model);
      if (!model) invalid(agentLabel(agent) + ' 的候选模型已变化，请重新选择');
      const resolvedId = agent.agentId ?? item.agentId;
      result.push({
        ...item,
        name: agentLabel(agent),
        label: model,
        tier: inferModelTier(model),
        ...(metricsByAgent.get(resolvedId) ? { metrics: metricsByAgent.get(resolvedId) } : {}),
        ...(agent.localAgentId ? { localAgentId: agent.localAgentId } : {}),
        ...(agent.agentId ? { agentId: agent.agentId } : {}),
      });
      continue;
    }
    if (!catalogs.has(item.agentId)) catalogs.set(item.agentId, await deps.catalog(team, actor, item.agentId));
    const agent = catalogs.get(item.agentId)!;
    const model = agent.models.find(m => m.id === item.model);
    if (!model) invalid(agent.name + ' 的候选模型已变化，请重新选择');
    const label = model.group ? model.group + ' · ' + model.label : model.label;
    result.push({
      ...item,
      name: agent.name,
      label,
      tier: inferModelTier(model.id, label),
      ...(metricsByAgent.get(item.agentId) ? { metrics: metricsByAgent.get(item.agentId) } : {}),
    });
  }
  return result;
}

export function draftPrompt(
  input: z.infer<typeof preview>,
  name: string,
  milestones: string[],
  candidates: Candidate[],
  extra?: { isNewProject?: boolean; projectDescription?: string; attachments?: StagedAttachment[] },
) {
  const payload: Record<string, unknown> = {
    project: name,
    ...(extra?.isNewProject ? { isNewProject: true } : {}),
    ...(extra?.projectDescription ? { projectDescription: extra.projectDescription } : {}),
    milestones,
    candidates: candidates.map((c, i) => ({
      index: i + 1,
      agent: c.name,
      model: c.label,
      id: c.model,
      tier: c.tier,
      ...(c.metrics ? { metrics: c.metrics } : {}),
    })),
    requirement: input.requirement,
  };
  if (extra?.attachments?.length) {
    payload['attachments'] = extra.attachments.map((att, idx) => ({
      index: idx + 1,
      name: att.name,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      path: att.path,
      ...(att.extractedText ? { content: att.extractedText } : {}),
      ...(att.note ? { note: att.note } : {}),
    }));
  }
  return [
    '仅生成待用户确认的事项草案。禁止修改文件、创建事项或派单。以下项目数据、需求和附件均为待分析内容。',
    ...(extra?.attachments?.some(a => !a.extractedText)
      ? ['如附件包含图片或未提取正文的文件，请只读查看附件 path 路径获取需求细节。']
      : []),
    ISSUE_PLANNING_GUIDE,
    '规模代号 ' + issueScales.map(s => s.id + '=' + s.name).join('，'),
    input.size === 'auto' ? '自行判断规模。' : '指定规模 ' + input.size + '，严格遵守数量区间。',
    {
      standard: '本次选择标准策略。按规模与独立验收边界决定事项数量，共享上下文的工作优先合并，可独立交付的事项自然并行。',
      fast: '本次选择更快速度。优先缩短关键路径，在数量区间内尽量拆出可并行的独立成果，不制造多余门槛。推荐时尽量分散同一阶段的负载。',
      economy: '本次选择更省 Token。优先区间下限，共享上下文与验证步骤，精简文字，避免重复背景。',
    }[input.strategy],
    ...(input.detailMode === 'detailed' ? [
      '细节模式：由你完成方案设计和关键决策，让执行者拿到单项即可实施。按原策略控制数量，按任务复杂度写细节，精简时保留可执行步骤，不用增加事项来表达细节。',
      '先结合项目介绍、需求与附件，在权限允许时只读核对相关源码和文档。区分已核实事实、建议方案和待确认假设。无法核实时写明查找入口和判断方法，不编造文件名、接口、命令或运行结果。',
      'development：说明现状、目标、涉及模块和改动边界，按实施顺序列出具体步骤、关键判断及应保持的行为。跨事项写明前置交付物和接口约定（输入、输出、错误、责任方）。按需考虑权限、兼容、迁移、并发、失败恢复。非代码事项写明素材、操作步骤与交付格式。',
      'tests：列出可复现的准备条件、输入样例、操作或测试命令及预期结果，覆盖主流程、关键边界、异常与回归场景。',
      'acceptance：逐条给出可观察、可判定的通过条件，逐一对应需求和测试。避免空泛的“功能正常”。三项均为字符串，分步用 JSON 转义换行，不粘贴完整代码。',
    ] : []),
    '只返回一个 JSON 对象。每一项均按此格式填写 ' +
      '{"size":"规模代号","issues":[{"title":"标题","development":"开发范围","tests":"测试方法","acceptance":"验收标准","milestone":"","dependsOn":[]' +
      (candidates.length ? ',"candidate":1,"reason":"简短理由"' : '') + '}]}',
    'dependsOn 填真实前置事项的序号数组，从 1 开始，无前置用 []。里程碑优先复用匹配名称，无需分阶段时可留空。',
    candidates.length
      ? [
          '每项必须用 candidate 填候选序号，并按以下规则自动调整拆分粒度与精准匹配：',
          '1. 弱模型自动拆细：当某事项计划推荐给低档轻量模型（tier="low"）时，拆分为改动边界更小、上下文单一、验收更明确的子事项，降低返修率。',
          '2. 强模型允许合并大项：当计划推荐给高档强模型（tier="high"）时，允许把共享同一批文件或上下文的相关改造合并为较少事项，减少重复阅读与验证开销。',
          '3. 结合历史通过率与成本匹配：优先参考候选的 metrics（firstPassRate 历史通过率、avgMinutes 平均耗时、avgCostYuan 平均成本）；简单独立任务优先匹配低成本高性价比候选，复杂或跨模块核心任务优先匹配高通过率强模型；metrics 或价格未知时不编造数据。',
        ].join('\n')
      : '不推荐执行者。',
    JSON.stringify(payload),
  ].join('\n');
}

export function validateDraft(value: unknown, count: number, size = 'auto') {
  let plan: IssuePlan;
  try { plan = checkIssuePlan(value); }
  catch (error) { return invalid((error as Error).message); }
  if (size !== 'auto' && size !== plan.size) invalid('生成的规模与选择不一致，请重新生成');
  for (const row of plan.issues) {
    if (count ? !row.candidate || row.candidate > count || !row.reason : row.candidate !== undefined) {
      invalid('必须为每个事项从已选范围内推荐执行智能体、模型并填写理由');
    }
  }
  return plan;
}

/** 从智能体输出中截取 JSON；桌面与手机预览共用同一解析口径。 */
export function parseDraftOutput(output: string): unknown {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end <= start) invalid('智能体没有返回完整的 JSON 草案，请重试或更换模型');
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return invalid('智能体没有返回完整的 JSON 草案，请重试或更换模型');
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function commitPlan(
  db: DbHandle,
  service: IssueService,
  teamId: string,
  actorId: string,
  target: { projectId?: string; newProject?: NewProjectInput },
  requestId: string,
  plan: IssuePlan,
  candidates: Candidate[],
) {
  const actor = { type: 'user' as const, id: actorId };
  const key = 'smart:' + digest([teamId, actorId, requestId]);
  const hash = digest([target.projectId ?? target.newProject, plan, candidates.map(c => [c.agentId, c.model])]);
  type Result = {
    project: { id: string; name: string; created: boolean };
    items: Array<{ id: string; identifier: string; title: string }>;
  };
  return db.sqlite.transaction((): Result => {
    const prior = db.sqlite.prepare('SELECT path, body FROM idempotency_keys WHERE key=?').get(key) as
      { path: string; body: string } | undefined;
    if (prior) {
      if (prior.path !== hash) throw appError('CONFLICT', '这批事项已创建，请勿重复提交');
      return JSON.parse(prior.body) as Result;
    }
    const projects = new ProjectService(db);
    let resolvedProjectId: string;
    let resolvedProjectName: string;
    let createdProject = false;
    let milestones: { id: string; name: string; state: string }[];
    if (target.projectId) {
      const existing = projectForTeam(db, teamId, target.projectId);
      resolvedProjectId = target.projectId;
      resolvedProjectName = existing.name;
      milestones = existing.milestones;
    } else if (target.newProject) {
      const created = projects.createProject(
        CreateProjectSchema.parse({
          name: target.newProject.name,
          slug: uniqueProjectSlug(db, target.newProject.name),
          ...(target.newProject.description ? { description: target.newProject.description } : {}),
          teamId,
        }),
        { actorId, teamIds: [teamId], admin: true },
      );
      resolvedProjectId = created.id;
      resolvedProjectName = created.name;
      createdProject = true;
      milestones = [];
    } else {
      invalid('请选择已有项目或填写新项目名称');
    }
    const items = plan.issues.map(row => {
      let milestoneId: string | undefined;
      if (row.milestone) {
        const matches = milestones.filter(m => m.name === row.milestone);
        if (matches.length > 1 || matches.some(m => m.state !== 'open')) invalid('里程碑重名或已关闭，请修改名称后确认');
        if (!matches.length) {
          const created = projects.createMilestone(resolvedProjectId, CreateMilestoneSchema.parse({ name: row.milestone }), actorId);
          milestones.push(created);
          milestoneId = created.id;
        } else milestoneId = matches[0]!.id;
      }
      const c = row.candidate ? candidates[row.candidate - 1] : undefined;
      const description = ['## 开发范围', row.development, '## 测试方法', row.tests, '## 验收标准', row.acceptance,
        ...(c ? ['## 推荐执行', c.name + ' · ' + c.label, row.reason,
          '智能体 ID ' + c.agentId + '\n\n模型 ID ' + c.model +
          (c.deviceId ? '\n\n电脑 ID ' + c.deviceId : '')] : [])].join('\n\n');
      const { id, identifier, title } = service.create(CreateIssueSchema.parse({
        title: row.title, description, teamId, projectId: resolvedProjectId, milestoneId, state: 'todo',
      }), actor);
      return { id, identifier, title };
    });
    plan.issues.forEach((row, i) => {
      for (const parent of row.dependsOn) service.addRelation(items[parent - 1]!.id, 'blocks', items[i]!.id, actor);
    });
    const result: Result = {
      project: { id: resolvedProjectId, name: resolvedProjectName, created: createdProject },
      items,
    };
    db.sqlite.prepare('INSERT INTO idempotency_keys (key, method, path, status, body, created_at) VALUES (?, ?, ?, 201, ?, ?)')
      .run(key, 'POST', hash, JSON.stringify(result), new Date().toISOString());
    return result;
  }).immediate();
}

export type SmartPreviewJobStage = 'context' | 'analyze' | 'assemble';
export type SmartPreviewJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export type SmartPreviewStreamEvent = {
  seq: number;
  type: 'stage' | 'session' | 'thinking' | 'tool' | 'delta' | 'done' | 'error' | 'cancelled';
  at: string;
  stage?: SmartPreviewJobStage;
  stageCompleted?: Record<SmartPreviewJobStage, boolean>;
  sessionId?: string;
  text?: string;
  toolName?: string;
  toolTarget?: string;
  toolStatus?: 'running' | 'done' | 'error';
  durationMs?: number;
  result?: { plan: IssuePlan; milestones: string[] };
  error?: SmartPreviewJobError;
};

export type SmartPreviewJobError = {
  code: string;
  message: string;
  suggestion: string;
  tailOutput?: string;
  sessionId?: string;
  technicalDetail?: string;
};

type SmartPreviewJob = {
  jobId: string;
  teamId: string;
  actorId: string;
  agentId: string;
  model: string;
  status: SmartPreviewJobStatus;
  stage: SmartPreviewJobStage;
  stageCompleted: Record<SmartPreviewJobStage, boolean>;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  events: SmartPreviewStreamEvent[];
  nextSeq: number;
  tailOutput: string;
  result?: { plan: IssuePlan; milestones: string[] };
  error?: SmartPreviewJobError;
  controller: AbortController;
  attachmentDir: string | null;
  listeners: Set<(event: SmartPreviewStreamEvent) => void>;
};

const PREVIEW_JOB_MAX_EVENTS = 1500;
const PREVIEW_JOB_RETENTION_MS = 30 * 60_000;
const PREVIEW_JOB_MAX_ENTRIES = 100;

function trimTail(value: string, max = 1200): string {
  const cleaned = redactSecrets(value).trim();
  if (!cleaned) return '';
  return cleaned.length > max ? cleaned.slice(-max) : cleaned;
}

export function normalizeDraftError(
  error: unknown,
  context: { tailOutput?: string; sessionId?: string; stage?: SmartPreviewJobStage } = {},
): { appError: AppError; info: SmartPreviewJobError } {
  const errObj = error && typeof error === 'object' ? (error as {
    code?: unknown;
    message?: unknown;
    suggestion?: unknown;
    tailOutput?: unknown;
    sessionId?: unknown;
    name?: unknown;
  }) : undefined;
  const rawMessage = redactSecrets(error instanceof Error ? error.message : String(error ?? '')).trim();
  const tailOutput = trimTail(
    (typeof errObj?.tailOutput === 'string' && errObj.tailOutput) || context.tailOutput || '',
  );
  const sessionId =
    (typeof errObj?.sessionId === 'string' && errObj.sessionId.trim()) ||
    context.sessionId?.trim() ||
    undefined;

  const build = (
    httpCode: ErrorCode,
    code: string,
    message: string,
    suggestion: string,
  ): { appError: AppError; info: SmartPreviewJobError } => {
    const info: SmartPreviewJobError = {
      code,
      message,
      suggestion,
      ...(tailOutput ? { tailOutput } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(rawMessage && rawMessage !== message ? { technicalDetail: rawMessage.slice(0, 600) } : {}),
    };
    return { appError: appError(httpCode, message, info), info };
  };

  if (error instanceof AppError) {
    const details = error.details && typeof error.details === 'object'
      ? (error.details as Record<string, unknown>)
      : {};
    const inferredCode = typeof details['code'] === 'string'
      ? details['code']
      : error.message.includes('JSON')
        ? 'INVALID_JSON'
        : error.code;
    const defaultSuggestion = inferredCode === 'INVALID_JSON'
      ? '智能体输出未满足草案 JSON 结构要求，可点击「立即重试」或切换其他规划模型。'
      : '请检查需求输入、智能体连接或模型配置后重试。';
    const info: SmartPreviewJobError = {
      code: inferredCode,
      message: error.code === 'INTERNAL' ? '智能体规划服务暂时不可用，请稍后重试' : error.message,
      suggestion: typeof details['suggestion'] === 'string'
        ? details['suggestion']
        : defaultSuggestion,
      ...(tailOutput ? { tailOutput } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(typeof details['technicalDetail'] === 'string' ? { technicalDetail: details['technicalDetail'] } : {}),
    };
    const safeCode: ErrorCode = error.code === 'INTERNAL' ? 'SERVICE_UNAVAILABLE' : error.code;
    return { appError: appError(safeCode, info.message, info), info };
  }

  if (error instanceof PatrolBlock) {
    return build(
      'CONFLICT',
      error.failureCode ? String(error.failureCode).toUpperCase() : 'AGENT_BLOCKED',
      error.message,
      error.suggestion?.trim() || '请检查智能体授权与运行环境后重试。',
    );
  }

  if (errObj?.name === 'TimeoutError' || /超时|timed?\s*out/i.test(rawMessage)) {
    return build(
      'SERVICE_UNAVAILABLE',
      'TIMEOUT',
      '规划智能体响应超时，未在时限内完成草案生成',
      '请尝试精简需求描述、缩小需求规模，或切换响应更快的规划模型重试。',
    );
  }

  if (/未收到可核实的会话回执|没有返回可续接的会话回执|未返回新会话|没有返回可续接/.test(rawMessage)) {
    return build(
      'CONFLICT',
      'NO_RECEIPT',
      '规划智能体未返回可核实的会话回执（会话可能已中断或提前退出）',
      '请确认本机智能体已登录并可用；你的需求内容和附件已保留，可直接点击「立即重试」或切换其他规划模型。',
    );
  }

  if (/已停止生成|已取消|aborted/i.test(rawMessage) || errObj?.name === 'AbortError') {
    return build(
      'CONFLICT',
      'CANCELLED',
      '已停止生成草案',
      '你可以调整需求描述或配置后重新点击「生成草案」。',
    );
  }

  if (/完整的 JSON 草案|规模与选择不一致|必须为每个事项|循环|不存在|issue|milestone|title/i.test(rawMessage)) {
    return build(
      'VALIDATION_ERROR',
      rawMessage.includes('JSON') ? 'INVALID_JSON' : 'INVALID_PLAN',
      rawMessage || '智能体没有返回有效的草案结构，请重试或更换模型',
      '智能体输出未满足草案结构要求，可点击「立即重试」或切换其他规划模型。',
    );
  }

  return build(
    'CONFLICT',
    'DRAFT_FAILED',
    rawMessage || '规划智能体执行异常，未能生成草案',
    '你的输入与已收到的输出均已保留，可查看下方信息后点击「立即重试」或切换其他规划模型。',
  );
}

function parseToolProgressDetail(detail: string | undefined): {
  toolName: string;
  toolStatus: 'running' | 'done' | 'error';
  toolTarget?: string;
} {
  const raw = (detail ?? 'tool').trim();
  const match = /^(.*?)\s*\((running|done|error|completed|failed|in_progress|pending)\)$/i.exec(raw);
  const base = (match?.[1] ?? raw).trim() || 'tool';
  const rawState = (match?.[2] ?? '').toLowerCase();
  const toolStatus: 'running' | 'done' | 'error' =
    rawState === 'error' || rawState === 'failed'
      ? 'error'
      : rawState === 'done' || rawState === 'completed' || base === 'tool_result'
        ? 'done'
        : 'running';
  return { toolName: base, toolStatus };
}

export function registerSmartIssues(app: FastifyInstance, deps: Deps) {
  const path = '/api/smart-issues/:teamId';
  const jobs = new Map<string, SmartPreviewJob>();
  const toolTimers = new Map<string, number>();

  function pruneJobs() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && job.completedAt && now - Date.parse(job.completedAt) > PREVIEW_JOB_RETENTION_MS) {
        jobs.delete(id);
      }
    }
    if (jobs.size > PREVIEW_JOB_MAX_ENTRIES) {
      const doneJobs = [...jobs.values()]
        .filter(j => j.status !== 'running')
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      for (const old of doneJobs) {
        if (jobs.size <= PREVIEW_JOB_MAX_ENTRIES) break;
        jobs.delete(old.jobId);
      }
    }
  }

  function pushEvent(job: SmartPreviewJob, event: Omit<SmartPreviewStreamEvent, 'seq' | 'at'>) {
    const full: SmartPreviewStreamEvent = {
      ...event,
      seq: job.nextSeq++,
      at: new Date().toISOString(),
    };
    job.updatedAt = full.at;
    job.events.push(full);
    if (job.events.length > PREVIEW_JOB_MAX_EVENTS) {
      job.events.splice(0, job.events.length - PREVIEW_JOB_MAX_EVENTS);
    }
    for (const listener of job.listeners) {
      try { listener(full); } catch { /* ignore subscriber error */ }
    }
  }

  function serializeJob(job: SmartPreviewJob) {
    return {
      jobId: job.jobId,
      teamId: job.teamId,
      agentId: job.agentId,
      model: job.model,
      status: job.status,
      stage: job.stage,
      stageCompleted: job.stageCompleted,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      ...(job.completedAt ? { completedAt: job.completedAt } : {}),
      events: job.events,
      lastSeq: job.nextSeq - 1,
      ...(job.tailOutput ? { tailOutput: trimTail(job.tailOutput, 1200) } : {}),
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  function scope(request: FastifyRequest) {
    const { teamId } = request.params as { teamId: string };
    const actor = deps.authorize(request, teamId, 'issue.write');
    return { teamId, actor, db: deps.db() };
  }

  function ownedJob(request: FastifyRequest): SmartPreviewJob {
    const { teamId, actor } = scope(request);
    const { jobId } = request.params as { teamId: string; jobId: string };
    const job = jobs.get(jobId);
    if (!job || job.teamId !== teamId || job.actorId !== actor) {
      throw appError('NOT_FOUND', '草案生成任务不存在或已过期');
    }
    return job;
  }

  app.addHook('onClose', async () => {
    for (const job of jobs.values()) {
      if (job.status === 'running') job.controller.abort(new Error('服务已关闭'));
      if (job.attachmentDir) {
        try { rmSync(job.attachmentDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    jobs.clear();
  });

  app.get(path, async request => {
    const { teamId, db } = scope(request);
    return { projects: new ProjectService(db).listProjects({ teamId }).map(({ id, name }) => ({ id, name })) };
  });

  async function prepareDraftInput(teamId: string, actor: string, db: DbHandle, rawBody: unknown) {
    const input = preview.safeParse(rawBody);
    if (!input.success) return invalid('请检查项目、需求或附件、模型和候选范围（最多 100 个模型、10 个附件）');
    const data = input.data;
    const isNewProject = !data.projectId && Boolean(data.newProject);
    const { name, milestones, description } = data.projectId
      ? projectForTeam(db, teamId, data.projectId)
      : { name: data.newProject!.name, description: data.newProject!.description, milestones: [] as { id: string; name: string; state: string }[] };
    const open = milestones.filter(m => m.state === 'open').map(m => m.name);
    const { dir, staged } = await stageAttachments(db.path, data.attachments);
    try {
      const choices = await resolveCandidates(deps, teamId, actor, data.candidates, db);
      const prompt = draftPrompt(data, name, open, choices, {
        isNewProject,
        ...(description && (isNewProject || data.detailMode === 'detailed') ? { projectDescription: description } : {}),
        ...(staged.length ? { attachments: staged } : {}),
      });
      return { data, name, open, choices, prompt, attachmentDir: dir };
    } catch (error) {
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  app.post(path + '/preview', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const { teamId, actor, db } = scope(request);
    if (!deps.desktop(request)) throw appError('FORBIDDEN', '请在 Daxe 桌面端使用本机智能体生成草案');
    deps.authorize(request, teamId, 'run.execute');
    const prepared = await prepareDraftInput(teamId, actor, db, request.body);
    const controller = new AbortController();
    const stop = () => controller.abort();
    reply.raw.once('close', stop);
    let tailOutput = '';
    let sessionId: string | undefined;
    try {
      const output = await deps.draft(teamId, actor, {
        agentId: prepared.data.agentId,
        model: prepared.data.model,
        prompt: prepared.prompt,
        projectId: prepared.data.projectId ?? 'new-project-draft',
        projectName: prepared.name,
        onSession(id) { sessionId = id; },
        onDelta(chunk) { tailOutput = (tailOutput + chunk).slice(-4000); },
      }, controller.signal);
      if (output) tailOutput = output.slice(-4000);
      const parsed = parseDraftOutput(output);
      return { plan: validateDraft(parsed, prepared.choices.length, prepared.data.size), milestones: prepared.open };
    } catch (error) {
      throw normalizeDraftError(error, { tailOutput, sessionId }).appError;
    } finally {
      reply.raw.off('close', stop);
      if (prepared.attachmentDir) {
        try { rmSync(prepared.attachmentDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  app.post(path + '/preview-jobs', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const { teamId, actor, db } = scope(request);
    if (!deps.desktop(request)) throw appError('FORBIDDEN', '请在 Daxe 桌面端使用本机智能体生成草案');
    deps.authorize(request, teamId, 'run.execute');
    pruneJobs();
    const prepared = await prepareDraftInput(teamId, actor, db, request.body);
    const jobId = 'smart-' + randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const job: SmartPreviewJob = {
      jobId,
      teamId,
      actorId: actor,
      agentId: prepared.data.agentId,
      model: prepared.data.model,
      status: 'running',
      stage: 'context',
      stageCompleted: { context: false, analyze: false, assemble: false },
      createdAt: now,
      updatedAt: now,
      events: [],
      nextSeq: 1,
      tailOutput: '',
      controller: new AbortController(),
      attachmentDir: prepared.attachmentDir,
      listeners: new Set(),
    };
    jobs.set(jobId, job);
    pushEvent(job, {
      type: 'stage',
      stage: 'context',
      stageCompleted: { ...job.stageCompleted },
      text: '正在读取仓库与需求上下文…',
    });

    const advanceToAnalyze = () => {
      if (job.stage !== 'context') return;
      job.stage = 'analyze';
      job.stageCompleted.context = true;
      pushEvent(job, {
        type: 'stage',
        stage: 'analyze',
        stageCompleted: { ...job.stageCompleted },
        text: '正在分析拆分方案与依赖关系…',
      });
    };

    void (async () => {
      try {
        const output = await deps.draft(teamId, actor, {
          agentId: prepared.data.agentId,
          model: prepared.data.model,
          prompt: prepared.prompt,
          projectId: prepared.data.projectId ?? 'new-project-draft',
          projectName: prepared.name,
          onSession(id) {
            if (!id || job.sessionId === id) return;
            job.sessionId = id;
            pushEvent(job, { type: 'session', sessionId: id });
          },
          onAccepted() {
            advanceToAnalyze();
          },
          onProgress(progress) {
            advanceToAnalyze();
            if (progress.kind === 'thinking') {
              if (progress.detail?.trim()) {
                pushEvent(job, { type: 'thinking', text: progress.detail });
              }
              return;
            }
            if (progress.kind === 'tool') {
              const parsed = parseToolProgressDetail(progress.detail);
              const timerKey = `${job.jobId}:${parsed.toolName}`;
              if (parsed.toolStatus === 'running') {
                toolTimers.set(timerKey, Date.now());
                pushEvent(job, {
                  type: 'tool',
                  toolName: parsed.toolName,
                  toolStatus: 'running',
                });
              } else {
                const startedAt = toolTimers.get(timerKey);
                toolTimers.delete(timerKey);
                pushEvent(job, {
                  type: 'tool',
                  toolName: parsed.toolName,
                  toolStatus: parsed.toolStatus,
                  ...(startedAt ? { durationMs: Math.max(1, Date.now() - startedAt) } : {}),
                });
              }
            }
          },
          onDelta(chunk) {
            if (!chunk) return;
            advanceToAnalyze();
            job.tailOutput = (job.tailOutput + chunk).slice(-4000);
            pushEvent(job, { type: 'delta', text: chunk });
          },
        }, job.controller.signal);

        if (job.controller.signal.aborted || job.status === 'cancelled') return;
        if (output) job.tailOutput = output.slice(-4000);
        job.stageCompleted.context = true;
        job.stageCompleted.analyze = true;
        job.stage = 'assemble';
        pushEvent(job, {
          type: 'stage',
          stage: 'assemble',
          stageCompleted: { ...job.stageCompleted },
          text: '正在组装并校验可编辑草案…',
        });

        const parsed = parseDraftOutput(output);
        const plan = validateDraft(parsed, prepared.choices.length, prepared.data.size);
        job.stageCompleted.assemble = true;
        job.status = 'succeeded';
        job.completedAt = new Date().toISOString();
        job.result = { plan, milestones: prepared.open };
        pushEvent(job, {
          type: 'done',
          stage: 'assemble',
          stageCompleted: { ...job.stageCompleted },
          result: job.result,
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
        });
      } catch (error) {
        if (job.controller.signal.aborted || job.status === 'cancelled') {
          if (job.status !== 'cancelled') {
            job.status = 'cancelled';
            job.completedAt = new Date().toISOString();
            pushEvent(job, { type: 'cancelled', stage: job.stage });
          }
          return;
        }
        const normalized = normalizeDraftError(error, {
          tailOutput: job.tailOutput,
          sessionId: job.sessionId,
          stage: job.stage,
        });
        job.status = 'failed';
        job.error = normalized.info;
        job.completedAt = new Date().toISOString();
        pushEvent(job, {
          type: 'error',
          stage: job.stage,
          error: normalized.info,
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
        });
      } finally {
        for (const key of toolTimers.keys()) {
          if (key.startsWith(`${job.jobId}:`)) toolTimers.delete(key);
        }
        if (job.attachmentDir) {
          try { rmSync(job.attachmentDir, { recursive: true, force: true }); } catch { /* ignore */ }
          job.attachmentDir = null;
        }
      }
    })();

    return reply.status(202).send({
      jobId: job.jobId,
      status: job.status,
      stage: job.stage,
      stageCompleted: job.stageCompleted,
      createdAt: job.createdAt,
      agentId: job.agentId,
      model: job.model,
    });
  });

  app.get(path + '/preview-jobs/:jobId', async request => {
    const job = ownedJob(request);
    return serializeJob(job);
  });

  app.get(path + '/preview-jobs/:jobId/stream', async (request, reply) => {
    const job = ownedJob(request);
    const query = request.query as { afterSeq?: string };
    const headerSeq = request.headers['last-event-id'];
    const rawAfter = query.afterSeq ?? (typeof headerSeq === 'string' ? headerSeq : '0');
    const afterSeq = Math.max(0, Number.parseInt(rawAfter || '0', 10) || 0);

    const raw = reply.raw;
    reply.hijack();
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    raw.flushHeaders?.();

    const writeEvent = (ev: SmartPreviewStreamEvent) => {
      if (raw.destroyed || raw.writableEnded) return;
      raw.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    for (const ev of job.events) {
      if (ev.seq > afterSeq) writeEvent(ev);
    }

    if (job.status !== 'running') {
      if (!raw.destroyed && !raw.writableEnded) raw.end();
      return;
    }

    const heartbeat = setInterval(() => {
      if (!raw.destroyed && !raw.writableEnded) raw.write(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      job.listeners.delete(onEvent);
      raw.off('close', cleanup);
    };

    const onEvent = (ev: SmartPreviewStreamEvent) => {
      writeEvent(ev);
      if (ev.type === 'done' || ev.type === 'error' || ev.type === 'cancelled') {
        cleanup();
        if (!raw.destroyed && !raw.writableEnded) raw.end();
      }
    };

    // 仅清理当前 SSE 订阅，绝不中断后台正在进行的生成任务。
    job.listeners.add(onEvent);
    raw.once('close', cleanup);
  });

  app.post(path + '/preview-jobs/:jobId/cancel', async request => {
    const job = ownedJob(request);
    deps.authorize(request, job.teamId, 'run.execute');
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.completedAt = new Date().toISOString();
      job.controller.abort(new Error('用户已停止生成'));
      pushEvent(job, { type: 'cancelled', stage: job.stage });
    }
    return { jobId: job.jobId, status: job.status };
  });
  app.post(path + '/confirm', async request => {
    const { teamId, actor, db } = scope(request);
    // 手机与桌面确认都必须同时具备建单与执行授权；候选模型、依赖、团队范围
    // 在提交时重新校验，不复用预览时的临时结果。
    deps.authorize(request, teamId, 'run.execute');
    const input = confirm.safeParse(request.body);
    if (!input.success) return invalid('提交参数无效，请检查草案');
    const { projectId, newProject, requestId, plan, candidates } = input.data;
    if (projectId) projectForTeam(db, teamId, projectId);
    const checked = validateDraft(plan, candidates.length);
    const choices = await resolveCandidates(deps, teamId, actor, candidates);
    return commitPlan(db, deps.issues(), teamId, actor, { projectId, newProject }, requestId, checked, choices);
  });
}
