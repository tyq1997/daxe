/**
 * 自然语言操作闭环（TAN-9857 / M3-6）。
 *
 * 目标：一句话 → 意图 → 多步工具调用（先查再改）→ 结构化结果卡片数据；
 * 失败不中断对话：单步失败会记录原因并给出替代方案，其余步骤照常返回。
 *
 * 设计：规则式意图识别（中文），工具层直接操作 DB（与 REST 同一张表），
 * 自动派单通过注入的 DispatcherService（模式/暂停/立即 tick）。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { resolveTeamReference } from '../teams/reference.ts';
import type { DispatcherService } from '../dispatcher/service.ts';

export interface OrchestratorDeps {
  handle: DbHandle;
  /** 自动派单控制（TAN-9850）；缺省则相关意图返回「未启用」。 */
  dispatcher?: Pick<DispatcherService, 'setAgentMode' | 'setPaused' | 'isPaused' | 'getAgentMode' | 'tick'>;
  /** 启动运行；缺省直接写 runs（queued），便于无 run 服务时也能闭环。 */
  startRun?: (input: { issueId: string; agentId: string }) => { runId: string };
  /**
   * 写入门禁（M3-4 mcp-policy）：返回 confirm 时不执行写入，改为返回确认卡信息。
   * 缺省不拦截（仅单测/离线脚本）；生产由 /api/chat/orchestrate 注入真实策略。
   */
  policy?: (input: {
    tool: string;
    args: Record<string, unknown>;
  }) => { decision: 'allow' | 'confirm'; confirmationId?: string | null; reason?: string | null };
  now?: () => Date;
}

export interface StepResult {
  tool: string;
  ok: boolean;
  /** 变更前/后（仅展示差异字段）。 */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** 失败原因（ok=false）。 */
  error?: string;
  /** 可点击跳转。 */
  link?: string;
  /** policy confirm 时的确认单 id（前端渲染确认卡）。 */
  confirmationId?: string | null;
}

export interface OrchestratorResult {
  intent: IntentName | 'unknown';
  ok: boolean;
  steps: StepResult[];
  message: string;
  /** 失败时的替代方案。 */
  alternatives: string[];
  /** 可撤销（进程内函数，仅内部使用；HTTP 返回时用 undoToken）。 */
  undo: () => boolean;
  /** 可序列化的撤销令牌：POST /api/chat/undo {token}。 */
  undoToken?: string;
}

/** 撤销令牌 → 反向操作（进程内；重启丢失可接受，前端会提示重新操作）。 */
const undoRegistry = new Map<string, () => boolean>();

/** 执行撤销（供 /api/chat/undo 调用）。 */
export function applyUndo(token: string): boolean {
  const action = undoRegistry.get(token);
  if (!action) return false;
  undoRegistry.delete(token);
  return action();
}

export type IntentName =
  | 'issue.prioritize_and_run'
  | 'project.create_with_children'
  | 'project.assign_unassigned'
  | 'agent.enable_auto_pause_others';

export interface UtteranceContext {
  /** 当前 issue（「把当前 issue …」）。 */
  issueId?: string;
  /** 当前项目（「把这个项目的…」）。 */
  projectId?: string;
  /** 调用者（写审计用）。 */
  actor?: string;
  /** 团队（缺省取库里第一个），用于建项目/issue。 */
  teamId?: string;
}

const HIGH_PRIORITY_WORDS = /高优|紧急|urgent|high/i;
const RUN_WORDS = /派给|运行|跑一下|执行/;
const CREATE_PROJECT_WORDS = /新建项目|创建项目|建个项目/;
const BATCH_WORDS = /未指派|都交给|自动处理/;
const AGENT_NAME = /(codex|claude|gemini|yunmao[\w-]*)/i;

function nowIso(now?: () => Date): string {
  return (now?.() ?? new Date()).toISOString();
}

function parseCount(text: string): number {
  const match = /(\d+)\s*个/.exec(text);
  const value = match ? Number.parseInt(match[1]!, 10) : 5;
  return Math.min(20, Math.max(1, value));
}

/** 识别意图（顺序：项目批量 → 新建项目 → 智能体开关 → 优先级+运行）。 */
export function detectIntent(text: string): IntentName | 'unknown' {
  if (BATCH_WORDS.test(text) && /项目/.test(text)) return 'project.assign_unassigned';
  if (CREATE_PROJECT_WORDS.test(text)) return 'project.create_with_children';
  if (/自动处理/.test(text) && /暂停/.test(text)) return 'agent.enable_auto_pause_others';
  if (HIGH_PRIORITY_WORDS.test(text) && RUN_WORDS.test(text)) return 'issue.prioritize_and_run';
  return 'unknown';
}

export function handleUtterance(
  deps: OrchestratorDeps,
  text: string,
  context: UtteranceContext = {},
): OrchestratorResult {
  const intent = detectIntent(text);
  const steps: StepResult[] = [];
  const alternatives: string[] = [];

  const run = (
    step: () => StepResult,
    fallback: string,
    gate?: { tool: string; args: Record<string, unknown> },
  ): void => {
    try {
      if (gate && deps.policy) {
        const verdict = deps.policy(gate);
        if (verdict.decision === 'confirm') {
          steps.push({
            tool: gate.tool,
            ok: false,
            error: `需要确认：${verdict.reason ?? '该写入需人工批准'}`,
            confirmationId: verdict.confirmationId ?? null,
          } as StepResult);
          alternatives.push('在对话坞的确认卡中批准后重试同一句话');
          return;
        }
      }
      steps.push(step());
    } catch (error) {
      steps.push({
        tool: 'unknown',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      alternatives.push(fallback);
    }
  };

  switch (intent) {
    case 'issue.prioritize_and_run': {
      const issueId = context.issueId;
      if (!issueId) {
        return {
          intent,
          ok: false,
          steps: [],
          message: '没有「当前 issue」上下文，无法设置优先级。',
          alternatives: ['先打开一个 issue 详情再试', '或说「新建 issue 标题 xxx」'],
          undo: () => false,
        };
      }
      const agentId = AGENT_NAME.exec(text)?.[1]?.toLowerCase() ?? 'codex';
      run(() => setPriority(deps, issueId, 'high'), '可以直接在列表里把优先级改为高', {
        tool: 'issue.set_priority',
        args: { issueId, priority: 'high' },
      });
      run(() => startRunFor(deps, issueId, agentId), '检查智能体是否在线，或稍后在运行控制台手动启动', {
        tool: 'run.start',
        args: { issueId, agentId },
      });
      return finalize(deps, intent, steps, alternatives, context);
    }

    case 'project.create_with_children': {
      const count = parseCount(text);
      const name = /(?:新建项目|创建项目|建个项目)\s*[「"']?([^」"'\s，,。]+)/.exec(text)?.[1] ?? '新项目';
      let created: { projectId: string; parentIssueId: string } | null = null;
      run(
        () => {
          created = createProjectWithChildren(deps, name, count, {
            ...(context.teamId ? { teamId: context.teamId } : {}),
            ...(context.actor ? { actor: context.actor } : {}),
          });
          return {
            tool: 'project.create_with_children',
            ok: true,
            after: { project: name, children: count, parentIssueId: created.parentIssueId },
            link: `#/projects/${created.projectId}`,
          };
        },
        '项目创建失败时可先在项目页手动建项目，再批量新建 issue',
        { tool: 'project.create_with_children', args: { name, count } },
      );
      return finalize(deps, intent, steps, alternatives, context);
    }

    case 'project.assign_unassigned': {
      const projectId = context.projectId ?? findFirstProjectId(deps);
      const agentId = AGENT_NAME.exec(text)?.[1]?.toLowerCase() ?? 'codex';
      if (!projectId) {
        return {
          intent,
          ok: false,
          steps: [],
          message: '没有可操作的项目。',
          alternatives: ['先创建项目，或说「新建项目 X 并拆 5 个 issue」'],
          undo: () => false,
        };
      }
      run(() => assignProjectUnassigned(deps, projectId, agentId), '可在项目页逐个指派，或检查智能体是否存在', {
        tool: 'project.assign_unassigned',
        args: { projectId, agentId },
      });
      run(
        () => {
          if (!deps.dispatcher) throw new Error('自动派单未启用（DAEX_DISPATCH_LOOP 未开启）');
          deps.dispatcher.setAgentMode(agentId, 'all');
          const tick = deps.dispatcher.tick();
          return { tool: 'dispatcher.enqueue', ok: true, after: { agent: agentId, mode: 'all', ...tick } };
        },
        '开启 DAEX_DISPATCH_LOOP=1 后重试，或在项目页手动指派',
        { tool: 'dispatcher.enable_auto', args: { agentId, projectId } },
      );
      return finalize(deps, intent, steps, alternatives, context);
    }

    case 'agent.enable_auto_pause_others': {
      const agentId = AGENT_NAME.exec(text)?.[1]?.toLowerCase() ?? 'codex';
      const pausedBefore: Array<{ id: string; paused: boolean }> = [];
      run(
        () => {
          if (!deps.dispatcher) throw new Error('自动派单未启用');
          deps.dispatcher.setAgentMode(agentId, 'all');
          const others = deps.handle.sqlite
            .prepare("SELECT id FROM agents WHERE id <> ? AND (seed_source IS NULL OR seed_source <> 'seed')")
            .all(agentId) as Array<{ id: string }>;
          for (const other of others) {
            pausedBefore.push({ id: other.id, paused: deps.dispatcher.isPaused('agent', other.id) });
            deps.dispatcher.setPaused('agent', other.id, true);
          }
          return {
            tool: 'dispatcher.enable_auto_pause_others',
            ok: true,
            before: { paused: pausedBefore },
            after: { agent: agentId, mode: 'all', pausedOthers: others.map((item) => item.id) },
          };
        },
        '可先在智能体页手动开启自动处理并暂停其他智能体',
        { tool: 'dispatcher.enable_auto_pause_others', args: { agentId } },
      );
      const undo = (): boolean => {
        if (!deps.dispatcher || steps[0]?.ok !== true) return false;
        deps.dispatcher.setAgentMode(agentId, 'off');
        for (const entry of pausedBefore) deps.dispatcher.setPaused('agent', entry.id, entry.paused);
        return true;
      };
      return finalize(deps, intent, steps, alternatives, context, undo);
    }

    default:
      return {
        intent: 'unknown',
        ok: false,
        steps: [],
        message: '没听懂这句话，可以换个说法。',
        alternatives: [
          '把当前 issue 设为高优并派给 codex 运行',
          '新建项目「X」并拆 5 个 issue',
          '把这个项目的未指派 issue 都交给 codex 自动处理',
        ],
        undo: () => false,
      };
  }
}

function finalize(
  deps: OrchestratorDeps,
  intent: IntentName,
  steps: StepResult[],
  alternatives: string[],
  context: UtteranceContext,
  undo?: () => boolean,
): OrchestratorResult {
  const ok = steps.length > 0 && steps.every((step) => step.ok);
  const failed = steps.filter((step) => !step.ok);
  const message = ok
    ? `已完成 ${steps.length} 步操作。`
    : `完成 ${steps.length - failed.length}/${steps.length} 步；失败：${failed
        .map((step) => step.error)
        .join('；')}`;

  // 对话审计（失败不影响返回）
  try {
    deps.handle.sqlite
      .prepare(
        `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes, metadata, created_at)
         VALUES (?, 'chat.command', 'user', ?, ?, '[]', ?, ?)`,
      )
      .run(
        `act-${randomUUID()}`,
        context.actor ?? 'user',
        context.issueId ?? null,
        JSON.stringify({ intent, text: message, steps }),
        nowIso(deps.now),
      );
  } catch {
    /* 审计失败不阻断 */
  }

  let undoToken: string | undefined;
  if (undo) {
    undoToken = `undo-${randomUUID()}`;
    undoRegistry.set(undoToken, undo);
  }

  return {
    intent,
    ok,
    steps,
    message,
    alternatives,
    undo: undo ?? (() => false),
    ...(undoToken ? { undoToken } : {}),
  };
}

/** 把 issue 引用（UUID 或 DCL-7 这类 identifier）解析成真实主键。 */
function resolveIssue(
  deps: OrchestratorDeps,
  ref: string,
): { id: string; identifier: string; priority: string; version: number } {
  const row = deps.handle.sqlite
    .prepare(
      'SELECT id, identifier, priority, version FROM issues WHERE id = ? OR identifier = ? LIMIT 1',
    )
    .get(ref, ref) as
    | { id: string; identifier: string; priority: string; version: number }
    | undefined;
  if (!row) throw new Error(`issue 不存在：${ref}`);
  return row;
}

function setPriority(deps: OrchestratorDeps, issueRef: string, priority: string): StepResult {
  // 深链传的是 DCL-7 这类 identifier，写库前必须换成真实 id。
  const row = resolveIssue(deps, issueRef);
  deps.handle.sqlite
    .prepare('UPDATE issues SET priority = ?, version = version + 1, updated_at = ? WHERE id = ?')
    .run(priority, nowIso(deps.now), row.id);
  return {
    tool: 'issue.set_priority',
    ok: true,
    before: { priority: row.priority },
    after: { priority },
    link: `#/issues?issue=${encodeURIComponent(row.identifier)}`,
  };
}

function startRunFor(deps: OrchestratorDeps, issueRef: string, agentId: string): StepResult {
  const issue = resolveIssue(deps, issueRef);
  const issueId = issue.id;
  const agent = deps.handle.sqlite
    .prepare("SELECT id, name FROM agents WHERE (id = ? OR lower(name) = ?) AND (seed_source IS NULL OR seed_source <> 'seed') LIMIT 1")
    .get(agentId, agentId) as { id: string; name: string } | undefined;
  if (!agent) throw new Error(`智能体不存在：${agentId}`);

  if (deps.startRun) {
    const { runId } = deps.startRun({ issueId, agentId: agent.id });
    return { tool: 'run.start', ok: true, after: { runId, agent: agent.id }, link: `#/runs/${runId}` };
  }

  const runId = `run-${randomUUID()}`;
  const now = nowIso(deps.now);
  deps.handle.sqlite
    .prepare(
      `INSERT INTO runs (id, agent_id, issue_id, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', NULL, ?, ?)`,
    )
    .run(runId, agent.id, issueId, now, now);
  return { tool: 'run.start', ok: true, after: { runId, agent: agent.id }, link: `#/runs/${runId}` };
}

function createProjectWithChildren(
  deps: OrchestratorDeps,
  name: string,
  count: number,
  context: { teamId?: string; actor?: string } = {},
): { projectId: string; parentIssueId: string } {
  const now = nowIso(deps.now);
  // 真实库不一定有 team-1：优先上下文/第一个 team，否则给出可读错误。
  const team = context.teamId
    ? { id: resolveTeamReference(deps.handle, context.teamId) }
    : (deps.handle.sqlite
      .prepare('SELECT id FROM teams ORDER BY rowid ASC LIMIT 1')
      .get() as { id: string } | undefined);
  if (!team) throw new Error('库里没有可用的团队，无法创建项目');
  const creatorId = context.actor ?? 'user';
  const projectId = `proj-${randomUUID()}`;
  const slug = `p-${randomUUID().slice(0, 8)}`;
  deps.handle.sqlite
    .prepare(
      `INSERT INTO projects (id, name, slug, state, auto_assign_new_issues, created_at, updated_at, version)
       VALUES (?, ?, ?, 'planned', 1, ?, ?, 1)`,
    )
    .run(projectId, name, slug, now, now);

  const parentIssueId = `issue-${randomUUID()}`;
  deps.handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, created_at, updated_at, version)
       VALUES (?, ?, ?, 'todo', 'medium', 'user', ?, ?, ?, ?, ?, 1)`,
    )
    .run(parentIssueId, `P-${slug}-0`, `${name} 总览`, creatorId, team.id, projectId, now, now);

  for (let index = 1; index <= count; index += 1) {
    deps.handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, parent_id, created_at, updated_at, version)
         VALUES (?, ?, ?, 'todo', 'medium', 'user', ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        `issue-${randomUUID()}`,
        `P-${slug}-${index}`,
        `${name} 子任务 ${index}`,
        creatorId,
        team.id,
        projectId,
        parentIssueId,
        now,
        now,
      );
  }
  return { projectId, parentIssueId };
}

function findFirstProjectId(deps: OrchestratorDeps): string | null {
  const row = deps.handle.sqlite
    .prepare('SELECT id FROM projects ORDER BY created_at ASC LIMIT 1')
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

function assignProjectUnassigned(deps: OrchestratorDeps, projectId: string, agentId: string): StepResult {
  const agent = deps.handle.sqlite
    .prepare("SELECT id, name FROM agents WHERE (id = ? OR lower(name) = ?) AND (seed_source IS NULL OR seed_source <> 'seed') LIMIT 1")
    .get(agentId, agentId) as { id: string; name: string } | undefined;
  if (!agent) throw new Error(`智能体不存在：${agentId}`);

  const project = deps.handle.sqlite
    .prepare('SELECT id, name FROM projects WHERE id = ?')
    .get(projectId) as { id: string; name: string } | undefined;
  if (!project) throw new Error(`项目不存在：${projectId}`);

  // 先查再改：统计未指派数量，再批量指派 + 项目默认智能体
  const unassigned = deps.handle.sqlite
    .prepare(
      `SELECT count(*) AS n FROM issues
       WHERE project_id = ? AND (assignee_id IS NULL OR assignee_id = '') AND archived_at IS NULL`,
    )
    .get(projectId) as { n: number };

  deps.handle.sqlite
    .prepare('UPDATE projects SET default_agent_id = ?, auto_assign_new_issues = 1, updated_at = ? WHERE id = ?')
    .run(agent.id, nowIso(deps.now), projectId);

  deps.handle.sqlite
    .prepare(
      `UPDATE issues SET assignee_type = 'agent', assignee_id = ?, updated_at = ?, version = version + 1
       WHERE project_id = ? AND (assignee_id IS NULL OR assignee_id = '') AND archived_at IS NULL`,
    )
    .run(agent.id, nowIso(deps.now), projectId);

  return {
    tool: 'project.assign_unassigned',
    ok: true,
    before: { unassigned: unassigned.n, defaultAgent: null },
    after: { unassigned: 0, defaultAgent: agent.id },
    link: `#/projects/${projectId}`,
  };
}
