import { Id, Settings } from './contracts.ts';
import { instructionFor } from './execution.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError, AppError } from '../../http/errors.ts';
import { TeamError } from '../teams/service.ts';
import { redactSecrets } from '../../lib/security.ts';
import type { TunnelRegistry } from '../devices/tunnel.ts';
import type { IssueDeliveryService } from '../issues/delivery.ts';
import type { IssueService } from '../issues/service.ts';
import { QuestionAnswer } from '../chat/remote-questions.ts';
import type { PatrolService } from './service.ts';

const id = z.string().trim().min(1).max(200);
const note = z.string().trim().min(1).max(8000);
// The mobile form cannot set filesystem paths, lease owners, credentials or elevated permissions.
const mobileSettings = Settings.pick({ enabled: true, intervalMinutes: true, milestoneIds: true, instructions: true }).extend({
  projects: z.array(Id).min(1).max(1000),
  issueIds: z.array(Id).min(1).max(1000).nullable(),
  capacity: z.object({ automatic: z.literal(false) }).strict(),
  dispatch: z.object({ agentId: Id, model: Id.optional(), permission: z.literal('workspace-write') }).strict(),
  executor: z.object({
    agentIds: z.array(Id).min(1).max(1000),
    agents: z.array(z.object({ agentId: Id, model: Id.optional(), permission: z.literal('auto') }).strict()).min(1).max(1000),
  }).strict(),
  issueRoutes: z.array(z.object({ issueId: Id, agentId: Id, model: Id }).strict()).max(1000),
}).strict();
const command = z.discriminatedUnion('op', [
  z.object({ op: z.literal('patrol-options'), offset: z.number().int().min(0).default(0) }).strict(),
  z.object({ op: z.literal('create-patrol'), requestId: z.uuid(), name: z.string().trim().max(80), settings: mobileSettings }).strict(),
  z.object({ op: z.literal('queue'), patrolId: id.optional(), offset: z.number().int().min(0).optional() }).strict(),
  z.object({ op: z.literal('inspect'), issueId: id, patrolId: id.optional() }).strict(),
  z.object({ op: z.literal('state'), patrolId: id, enabled: z.boolean() }).strict(),
  z.object({ op: z.literal('resolve'), patrolId: id, issueId: id, text: note, at: id }).strict(),
  z.object({ op: z.literal('answer'), patrolId: id, issueId: id, answer: QuestionAnswer }).strict(),
  z.object({ op: z.literal('instruction'), patrolId: id, issueId: id, key: id, text: note }).strict(),
  z.object({ op: z.literal('comment'), issueId: id, text: note }).strict(),
]);
type Permission = 'team.read' | 'issue.write' | 'settings.update';
function permission(op: z.infer<typeof command>['op']): Permission {
  return op === 'queue' || op === 'inspect' ? 'team.read' : op === 'comment' ? 'issue.write' : 'settings.update';
}

export function registerMobileExecution(app: FastifyInstance, db: () => DbHandle, tunnel: TunnelRegistry,
  authorize: (request: FastifyRequest, team: string, permission: Permission) => string) {
  app.post('/api/automation/mobile-execution', async (request, reply) => {
    const parsed = z.object({ deviceId: id, teamId: id, command }).strict().safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '无效的工作台请求');
    const { deviceId, teamId, command: action } = parsed.data;
    const actor = authorize(request, teamId, permission(action.op));
    if (!db().sqlite.prepare(`SELECT 1 FROM devices WHERE id=? AND owner_id=? AND team_id=?
        AND revoked_at IS NULL AND status!='revoked'`).get(deviceId, actor, teamId))
      throw appError('FORBIDDEN', '请使用当前团队中自己配对的电脑');
    reply.header('cache-control', 'no-store');
    return requestExecution(tunnel, deviceId, teamId, action);
  });
}

export function requestExecution(tunnel: TunnelRegistry, deviceId: string, teamId: string, action: unknown) {
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const stop = tunnel.onMessage((host, msg) => {
        if (host !== deviceId || msg['type'] !== 'execution.result' || msg['requestId'] !== requestId) return;
        cleanup();
        if (typeof msg['error'] === 'string') reject(appError('CONFLICT', msg['error'].slice(0, 300)));
        else resolve(msg['result']);
      });
      const timer = setTimeout(() => {
        cleanup();
        reject(appError('SERVICE_UNAVAILABLE', '电脑未回执，请刷新确认状态并检查桌面版本'));
      }, 12_000);
      function cleanup() { clearTimeout(timer); stop(); }
      if (!tunnel.send(deviceId, { type: 'execution.request', requestId, teamId, action })) {
        cleanup();
        reject(appError('DEVICE_OFFLINE', '配对电脑离线，请打开 Daxe 桌面版'));
      }
    });
}

interface LocalServices {
  db: DbHandle;
  patrol: PatrolService;
  delivery: IssueDeliveryService;
  issues: IssueService;
  actorId?: string;
  authorize: (permission: Permission) => void;
}

const clean = (s: unknown, max = 4000) => typeof s === 'string' ? redactSecrets(s.slice(0, max)) : '';
export async function desktopExecution(team: string, raw: unknown, deps: LocalServices) {
  const { patrol, delivery, issues, db } = deps;
  const actorId = deps.actorId?.trim() || 'local-user';
  const action = command.parse(raw);
  deps.authorize(permission(action.op));
  if (action.op === 'patrol-options') {
    const rows = patrol.scopeIssues(team, { projects: null, milestoneIds: null });
    const page = { total: rows.length, items: rows.slice(action.offset, action.offset + 200)
      .map(({ issueId, projectId, milestoneId, identifier, title, state }) =>
        ({ issueId, projectId, milestoneId, identifier, title: clean(title, 500), state })) };
    if (action.offset) return page;
    const agents = db.sqlite.prepare(`SELECT id,name,available_models AS models,model_ref AS model FROM agents
      WHERE enabled=1 AND (team_id=? OR (team_id IS NULL AND (owner_user_id IS NULL OR owner_user_id IN ('local-user', ?)))
      OR EXISTS (SELECT 1 FROM agent_team_memberships m WHERE m.agent_id=agents.id AND m.team_id=?))
      ORDER BY name,id`).all(team, actorId, team) as Array<{id: string; name: string; models: string; model: string | null}>;
    return { ...page, projects: patrol.projects(team).map(({ id, name }) => ({ id, name })),
      milestones: patrol.milestones(team).map(({ id, name, projectId }) => ({ id, name, projectId })),
      agents: agents.map(({ id, name, models, model }) => {
        let registered: unknown;
        try { registered = JSON.parse(models); } catch { registered = []; }
        return { id, name, models: [...new Set([model, ...(Array.isArray(registered) ? registered : [])]
          .filter((m): m is string => typeof m === 'string' && Boolean(m.trim())))] };
      }) };
  }
  if (action.op === 'create-patrol') {
    const { requestId, name } = action;
    const settings = Settings.parse(action.settings);
    await patrol.checkNewPatrolRepositoryOptions(team, actorId, settings, requestId);
    const created = patrol.createPatrol(team, actorId, { requestId, name, settings });
    if (!created) throw appError('CONFLICT', '未收到轮巡创建回执');
    if (created.settings.enabled) void patrol.tick(created.id).catch(() => undefined);
    return { id: created.id, enabled: created.settings.enabled };
  }
  const pid = 'patrolId' in action ? action.patrolId : undefined;
  const config = pid ? patrol.config(pid) : null;
  if (pid && (!config || config.id !== pid || config.teamId !== team ||
    !patrol.configuredPatrols(false).some(p => p.id === pid && p.teamId === team)))
    throw appError('NOT_FOUND', '轮巡已归档或不存在');
  if (action.op === 'state') {
    const result = patrol.setEnabled(action.patrolId, actorId, action.enabled);
    return { enabled: result.settings.enabled, changed: result.changed };
  }
  const scope = config && new Set(patrol.scopeIssues(config.id, config.settings).map(i => i.issueId));
  if ('issueId' in action && scope && !scope.has(action.issueId)) throw appError('FORBIDDEN', '事项不在轮巡范围');
  const configured = patrol.configuredPatrols(false).filter(p => p.teamId === team);
  const tasks = config ? patrol.tasksForPatrol(config.id) : patrol.tasks(team)
    .filter(t => !t.patrolId || configured.some(p => p.id === t.patrolId));
  const byIssue = new Map(tasks.map(t => [t.issueId, t]));
  if (action.op === 'queue') {
    const rows = db.sqlite.prepare(`SELECT i.id AS issueId,i.identifier,i.title,i.state,i.project_id AS projectId,
        p.name AS projectName,a.name AS assigned FROM issues i LEFT JOIN projects p ON p.id=i.project_id
        LEFT JOIN agents a ON a.id=i.assignee_id AND i.assignee_type='agent'
        WHERE i.team_id=? AND i.archived_at IS NULL AND p.archived_at IS NULL ORDER BY i.updated_at DESC,i.id`)
      .all(team) as Array<{ issueId:string; state:string; assigned?:string }>;
    const filtered = rows.filter(r => !scope || scope.has(r.issueId));
    const offset = action.offset ?? 0;
    const loads = new Map<string, { name: string; used: number; limit: number | null }>();
    if (!offset) for (const p of config ? [config] : configured) {
      const settings = patrol.config(p.id)?.settings;
      if (!settings?.executor || !settings.dispatch) continue;
      for (const row of patrol.capacityViews(p.id)) {
        loads.set(row.agentId, { name: row.agentName, used: row.used, limit: row.effectiveLimit });
      }
    }
    return { loads: [...loads.values()], enabled: config?.settings.enabled, total: filtered.length, items: filtered.slice(offset, offset + 150).map(r => {
      const task = byIssue.get(r.issueId);
      const view = task && patrol.taskView(task);
      return { ...r, phase: view?.phase ?? r.state, agentName: view?.agentName || r.assigned,
        patrolId: config?.id ?? task?.patrolId, model: view?.model, queued: view?.queued,
        blocked: Boolean(view?.blocker) };
    }) };
  }
  const issue = db.sqlite.prepare(`SELECT identifier,title,state,description FROM issues
    WHERE team_id=? AND id=? AND archived_at IS NULL`).get(team, action.issueId) as
    { identifier:string; title:string; state:string; description:string } | undefined;
  if (!issue) throw appError('NOT_FOUND', '事项不存在或已归档');
  if (action.op === 'comment') {
    const comment = issues.addComment(action.issueId, action.text);
    return { recorded: true, id: comment.id };
  }
  const task = byIssue.get(action.issueId);
  const view = task && patrol.taskView(task);
  const instruction = instructionFor(db, action.issueId, view?.sessionId);
  if (action.op === 'instruction') {
    if (!instruction || instruction.key !== action.key || !await instruction.send(action.text))
      throw appError('CONFLICT', '原回合已变化或不支持插话，请刷新执行动态');
    return { inserted: true };
  }
  if (action.op === 'answer') {
    if (!view?.remoteQuestion) throw appError('CONFLICT', '问题已变化，请刷新');
    patrol.answerQuestion(action.patrolId, action.issueId, action.answer);
    return { submitted: true };
  }
  if (action.op === 'resolve') {
    if (task?.phase !== 'blocked' || task.blocker?.at !== action.at || view?.queued || view?.remoteQuestion)
      throw appError('CONFLICT', '阻塞已变化或正在处理，请刷新');
    patrol.queueResolution(action.patrolId, action.issueId, { text: action.text, images: [], names: [] });
    return { queued: true };
  }
  const issueId = action.issueId;
  const timelineId = pid || task?.patrolId;
  const timeline = timelineId
    ? patrol.issueTimeline(timelineId, issueId, 80).events
    : db.sqlite.prepare(`SELECT created_at AS createdAt,action,detail FROM automation_patrol_log
        WHERE team_id=? AND issue_id=? ORDER BY created_at DESC LIMIT 80`).all(team, issueId).reverse() as
        Array<{ createdAt: string; action: string; detail: string }>;
  const logs = db.sqlite.prepare(`SELECT e.type,e.created_at AS at,e.payload FROM run_events e
      WHERE e.run_id=(SELECT id FROM runs WHERE issue_id=? ORDER BY created_at DESC LIMIT 1)
      ORDER BY e.seq DESC LIMIT 100`).all(issueId) as {type:string;at:string;payload:string}[];
  const comments = db.sqlite.prepare('SELECT body FROM comments WHERE issue_id=? ORDER BY created_at DESC LIMIT 20')
    .all(issueId) as {body:string}[];
  const [diff, report, replies] = await Promise.all([
    delivery.diff(issueId, { maxBytes: 100000 }).catch(() => null),
    delivery.delivery(issueId).catch(() => null),
    task ? Promise.race([patrol.workbenchReplies(task).catch(() => []),
      new Promise<[]>(resolve => setTimeout(() => resolve([]), 3500).unref())]) : [],
  ]);
  return { ...issue, instructionKey: instruction?.key, description: clean(issue.description, 16000), phase: view?.phase ?? issue.state,
    agentName: view?.agentName, model: view?.model, queued: view?.queued,
    blocker: view?.blocker && { ...view.blocker, at: task?.blocker?.at }, question: view?.remoteQuestion, receipt: view?.resolutionReceipt,
    replies: replies.map(r => r.at + '  ' + clean(r.text, 3000)),
    comments: comments.map(c => clean(c.body, 2000)),
    timeline: timeline.map(e => e.createdAt + ' ' + e.action + ' ' + clean(e.detail, 1200)),
    logs: logs.reverse().map(e => {
      let p;
      try { p = JSON.parse(e.payload); } catch { p = null; }
      return e.at + ' ' + e.type + ' ' + clean(p?.text ?? p?.message ?? p?.output ?? p?.content ?? p?.delta, 1500);
    }),
    diff: clean(diff?.diff, 100000), truncated: diff?.truncated,
    delivery: report ? { branch: report.branch, head: report.headSha, files: report.files.items.slice(0, 100),
      merged: report.merge.merged, tests: clean(JSON.stringify(report.testReport), 8000) } : null };
}

export function executionError(error: unknown) {
  if (error instanceof AppError || error instanceof TeamError) return clean(error.message, 300);
  return '桌面执行失败，请检查权限、轮巡状态和桌面版本';
}
