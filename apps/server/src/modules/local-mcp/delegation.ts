import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { can, type Permission } from '../teams/roles.ts';
import { resolveRole } from '../authz/policy.ts';
import { canWorkerDelegate, type McpIdentity } from '../mcp-auth/service.ts';
import type { DispatcherService } from '../dispatcher/service.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { AgentConnectionService } from '../agent-connections/service.ts';
import { readAgentConnectionModelCatalog, type ModelCatalogPrice } from '../agent-connections/model-catalog.ts';
import { assertResource, requireTeam, resolveIssue } from './business-tools.ts';
import { parseJson } from '../agents/view.ts';
import { nativeChatProvider, type AgentRecord as NativeAgentRecord } from '../chat/native-sessions.ts';
import { formatRemoteModelDisplay } from '../chat/remote-chat.ts';
import { redactSecrets } from '../../lib/security.ts';
import { BudgetService } from '../usage/budget.ts';
import type { McpDispatchGateDecision } from '../agent-connections/mcp-dispatch-gate.ts';

const id = z.string().trim().min(1).max(128);
const complexity = z.enum(['low', 'medium', 'high']);
type Complexity = z.infer<typeof complexity>;

export const agentModelsInput = z.strictObject({
  teamId: id.optional(),
  agentId: id.optional().describe('智能体 ID'),
  agentName: z.string().trim().min(1).max(80).optional().describe('Daxe 中显示的智能体名称'),
});
export const agentSessionsInput = agentModelsInput.extend({
  query: z.string().trim().min(1).max(120).optional().describe('按标题或工作目录关键词过滤'),
  limit: z.number().int().min(1).max(50).optional().describe('返回条数，默认 10，最大 50'),
  includeArchived: z.boolean().optional().describe('是否包含已归档会话，默认 false'),
});
export const readAgentSessionInput = agentModelsInput.extend({
  sessionRef: z.string().trim().min(1).max(256).optional().describe('会话链接（如 codex://threads/<id>）；提供时可省略 agentId/agentName/sessionId'),
  sessionId: z.string().trim().min(1).max(160).optional().describe('会话 ID'),
  mode: z.enum(['tail', 'handoff']).optional().describe('tail 返回尾部最近消息（默认）；handoff 返回精简交接摘要（最省 Token）'),
  limit: z.number().int().min(1).max(40).optional().describe('最多返回最近几条消息，默认 tail=10，handoff=6'),
  beforeCursor: z.string().min(1).max(4096).optional().describe('向前翻页游标（上一次返回的 historyCursor）'),
  maxCharsPerMessage: z.number().int().min(200).max(8000).optional().describe('单条消息最大字符数，默认 1500'),
});
export const dispatchIssueInput = agentModelsInput.extend({
  id: id.describe('事项 ID 或编号'),
  model: z.string().trim().min(1).max(256).optional().describe('仅在用户明确指定时传入模型 ID'),
  complexity: complexity.optional().describe('易、中、高。省略时从事项推断'),
});
/**
 * 写入类：Worker 接入 Daxe 时登记自己的可用模型。
 * 只影响“派单能选到什么”，不代表这些模型已被实测跑通。
 */
export const registerAgentModelsInput = agentModelsInput.extend({
  models: z.array(z.string().trim().min(1).max(200)).min(1).max(50)
    .describe('可用模型 ID 列表。远程 Worker 填本机实际使用的模型 ID'),
  defaultModel: z.string().trim().min(1).max(200).optional()
    .describe('默认模型；省略时沿用已登记默认值，再退第一条'),
  merge: z.boolean().optional()
    .describe('true（默认）与已登记列表合并去重；false 整体覆盖'),
});

export function parseSessionRef(ref: string): { adapterType: string; sessionId: string } | null {
  const trimmed = ref.trim();
  const patterns: Array<[RegExp, string]> = [
    [/^codex:\/\/(?:threads?|sessions?)\/([^/?#\s]+)$/i, 'codex'],
    [/^dsh:\/\/(?:sessions?|threads?)\/([^/?#\s]+)$/i, 'dsh'],
    [/^workbuddy:\/\/(?:sessions?|threads?)\/([^/?#\s]+)$/i, 'workbuddy'],
    [/^(?:antigravity:\/\/conversations?|conversation:\/\/)\/??([^/?#\s]+)$/i, 'antigravity'],
  ];
  for (const [pattern, adapterType] of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) return { adapterType, sessionId: decodeURIComponent(match[1]) };
  }
  return null;
}

function clipMessageContent(content: string, maxChars: number): { content: string; truncated: boolean; originalLength: number } {
  const clean = redactSecrets(content);
  if (clean.length <= maxChars) return { content: clean, truncated: false, originalLength: clean.length };
  return {
    content: `${clean.slice(0, maxChars)}\n…[已截断，原长 ${clean.length} 字符]`,
    truncated: true,
    originalLength: clean.length,
  };
}

interface Model {
  id: string;
  label: string;
  price: ModelCatalogPrice | null;
  free: boolean;
}

const quality: Record<Complexity, number> = { low: 0, medium: 1, high: 2 };
const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
function knownTier(model: Model): number | undefined {
  const label = model.id + ' ' + model.label;
  if (/astra|opus|\bpro\b|deepseek[- ]v4[.-]1[- ]pro/i.test(label)) return quality.high;
  if (/\bsol\b|sonnet|(?:deepseek|hy4).*flash/i.test(label)) return quality.medium;
  if (/luna|haiku|mini|flash/i.test(label)) return quality.low;
}

function knownCost(model: Model): number | undefined {
  if (model.free) return 0;
  const price = model.price;
  return price?.inputPerMTok != null && price.outputPerMTok != null
    ? price.inputPerMTok * 3 + price.outputPerMTok : undefined;
}

export function selectExecutionModel(models: Model[], defaultModel: string | null, difficulty: Complexity) {
  const suitable = models.filter(model => (knownTier(model) ?? -1) >= quality[difficulty]);
  const priced = suitable.filter(model => knownCost(model) !== undefined);
  if (priced.length) {
    return priced.sort((a, b) => knownCost(a)! - knownCost(b)!)[0];
  }
  return suitable.sort((a, b) => knownTier(a)! - knownTier(b)!
      || Number(b.id === defaultModel) - Number(a.id === defaultModel))[0]
    ?? models.find(model => model.id === defaultModel)
    ?? models[0];
}

export class McpDelegation {
  private readonly execution: PatrolExecution;
  private readonly env: NodeJS.ProcessEnv;

  private readonly db: DbHandle;
  private readonly dispatcher: DispatcherService;
  private readonly budget: BudgetService;
  private readonly capabilityGate?: (issueId: string, agentId: string) => McpDispatchGateDecision;
  constructor(
    db: DbHandle,
    dispatcher: DispatcherService,
    env: NodeJS.ProcessEnv,
    options: { capabilityGate?: (issueId: string, agentId: string) => McpDispatchGateDecision } = {},
  ) {
    this.db = db;
    this.dispatcher = dispatcher;
    this.budget = new BudgetService(db);
    this.execution = new PatrolExecution(db, env);
    this.env = env;
    this.capabilityGate = options.capabilityGate;
  }

  private nativeAgentRecord(agentId: string): NativeAgentRecord | undefined {
    return this.db.sqlite.prepare(
      `SELECT id, platform_id AS platformId, adapter_type AS adapterType, adapter_config AS adapterConfig, args, command, cwd,
              device_id AS deviceId, scope, health, last_heartbeat_at AS lastHeartbeatAt,
              team_id AS teamId, env, enabled, model_ref AS modelRef FROM agents WHERE id = ?`,
    ).get(agentId) as NativeAgentRecord | undefined;
  }

  async sessions(identity: McpIdentity, input: z.infer<typeof agentSessionsInput>) {
    const teamId = requireTeam(this.db, identity, input);
    const agent = this.agent(identity, teamId, input);
    const record = this.nativeAgentRecord(agent.id);
    const provider = record ? nativeChatProvider(this.db, record, this.env) : null;
    if (!provider) {
      return { agentId: agent.id, agentName: agent.name, adapterType: agent.adapterType, total: 0, items: [] };
    }
    const raw = await provider.list(false, undefined, Boolean(input.includeArchived));
    const prefs = new Map<string, { archivedAt: string | null; deletedAt: string | null; customTitle: string | null }>();
    try {
      const rows = this.db.sqlite.prepare(
        'SELECT session_id AS sessionId, archived_at AS archivedAt, deleted_at AS deletedAt, custom_title AS customTitle FROM native_chat_preferences WHERE agent_id = ?',
      ).all(agent.id) as Array<{ sessionId: string; archivedAt: string | null; deletedAt: string | null; customTitle: string | null }>;
      for (const row of rows) prefs.set(row.sessionId, row);
    } catch {
      // 表尚未初始化时忽略
    }
    const keyword = input.query ? normalize(input.query) : '';
    const filtered = raw
      .filter((session) => {
        const pref = prefs.get(session.id);
        if (pref?.deletedAt) return false;
        if (!input.includeArchived && pref?.archivedAt) return false;
        if (!keyword) return true;
        const title = pref?.customTitle ?? session.title ?? '';
        return normalize(title).includes(keyword) || normalize(session.cwd ?? '').includes(keyword) || normalize(session.id).includes(keyword);
      })
      .map((session) => {
        const pref = prefs.get(session.id);
        return {
          id: session.id,
          title: redactSecrets(pref?.customTitle || session.title || session.id).slice(0, 160),
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          busy: Boolean(session.busy),
          archived: Boolean(pref?.archivedAt),
        };
      });
    const limit = input.limit ?? 10;
    return {
      agentId: agent.id,
      agentName: agent.name,
      adapterType: agent.adapterType,
      total: filtered.length,
      items: filtered.slice(0, limit),
    };
  }

  async readSession(identity: McpIdentity, input: z.infer<typeof readAgentSessionInput>) {
    const teamId = requireTeam(this.db, identity, input);
    const parsedRef = input.sessionRef ? parseSessionRef(input.sessionRef) : null;
    if (input.sessionRef && !parsedRef) {
      throw appError('VALIDATION_ERROR', '无法识别会话链接格式，支持 codex://threads/<id>、dsh://sessions/<id> 等格式');
    }
    const sessionId = input.sessionId ?? parsedRef?.sessionId;
    if (!sessionId) {
      throw appError('VALIDATION_ERROR', '请提供 sessionId 或有效的 sessionRef');
    }

    let candidates: Array<{ id: string; name: string; adapterType: string }>;
    if (input.agentId || input.agentName) {
      const resolved = this.agent(identity, teamId, input);
      candidates = [{ id: resolved.id, name: resolved.name, adapterType: resolved.adapterType }];
    } else if (parsedRef) {
      candidates = this.enabledAgents(identity, teamId).filter((row) => row.adapterType === parsedRef.adapterType);
      if (!candidates.length) {
        throw appError('NOT_FOUND', `当前团队没有已启用的 ${parsedRef.adapterType} 智能体`);
      }
      for (const candidate of candidates) {
        assertResource(this.db, identity, { teamId }, 'agent', candidate.id, 'read');
      }
    } else {
      throw appError('VALIDATION_ERROR', '请提供 agentId / agentName，或提供带平台的 sessionRef');
    }

    let matched: { agent: { id: string; name: string; adapterType: string }; snapshot: Awaited<ReturnType<NonNullable<ReturnType<typeof nativeChatProvider>>['read']>> } | null = null;
    let lastError: unknown;
    for (const candidate of candidates) {
      const record = this.nativeAgentRecord(candidate.id);
      const provider = record ? nativeChatProvider(this.db, record, this.env) : null;
      if (!provider) continue;
      try {
        const snapshot = await provider.read(sessionId, input.beforeCursor);
        matched = { agent: candidate, snapshot };
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!matched) {
      if (lastError) throw lastError;
      throw appError('NOT_FOUND', '目标智能体不支持会话读取或未找到该会话');
    }

    const mode = input.mode ?? 'tail';
    const limit = input.limit ?? (mode === 'handoff' ? 6 : 10);
    const maxChars = input.maxCharsPerMessage ?? 1500;
    const allMessages = matched.snapshot.messages.filter((msg) => msg.role === 'user' || msg.role === 'assistant');

    let selected = allMessages.slice(-limit);
    if (mode === 'handoff' && allMessages.length > limit) {
      let lastUserIdx = -1;
      for (let i = allMessages.length - 1; i >= 0; i--) {
        if (allMessages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        const fromLastUser = allMessages.slice(lastUserIdx);
        selected = fromLastUser.length >= limit ? fromLastUser.slice(-limit) : allMessages.slice(-limit);
      }
    }

    let truncatedCount = 0;
    const messages = selected.map((msg) => {
      const clipped = clipMessageContent(msg.content ?? '', maxChars);
      if (clipped.truncated) truncatedCount += 1;
      return {
        id: msg.id,
        role: msg.role,
        content: clipped.content,
        createdAt: msg.createdAt,
        status: msg.status,
        truncated: clipped.truncated,
        originalLength: clipped.originalLength,
      };
    });

    return {
      agentId: matched.agent.id,
      agentName: matched.agent.name,
      adapterType: matched.agent.adapterType,
      mode,
      session: {
        id: matched.snapshot.session.id,
        title: redactSecrets(matched.snapshot.session.title || matched.snapshot.session.id).slice(0, 160),
        cwd: matched.snapshot.session.cwd,
        updatedAt: matched.snapshot.session.updatedAt,
        busy: Boolean(matched.snapshot.busy),
      },
      totalMessagesInPage: allMessages.length,
      returnedMessages: messages.length,
      truncatedCount,
      historyCursor: matched.snapshot.historyCursor ?? null,
      ...(matched.snapshot.historyWarning ? { historyWarning: matched.snapshot.historyWarning } : {}),
      messages,
    };
  }

  private enabledAgents(identity: McpIdentity, teamId: string) {
    const rows = this.db.sqlite.prepare(`SELECT a.id, a.name, a.adapter_type AS adapterType FROM agents a
      WHERE a.enabled=1 AND a.seed_source IS NULL AND
      (a.team_id=? OR EXISTS (SELECT 1 FROM agent_team_memberships m WHERE m.agent_id=a.id AND m.team_id=?))
      ORDER BY a.name, a.id`).all(teamId, teamId) as { id: string; name: string; adapterType: string }[];
    return rows.filter(row => canWorkerDelegate(identity) || !identity.executorIds?.length || identity.executorIds.includes(row.id));
  }

  listAgents(identity: McpIdentity, input: { teamId?: string }) {
    return { items: this.enabledAgents(identity, requireTeam(this.db, identity, input)).slice(0, 100) };
  }

  private agent(identity: McpIdentity, teamId: string, input: z.infer<typeof agentModelsInput>) {
    if (Boolean(input.agentId) === Boolean(input.agentName)) {
      throw appError('VALIDATION_ERROR', '请提供智能体名称或 ID，两者选一');
    }
    const matches = this.enabledAgents(identity, teamId)
      .filter(row => input.agentId ? row.id === input.agentId : normalize(row.name) === normalize(input.agentName!));
    if (matches.length > 1) throw appError('CONFLICT', '团队中有同名智能体，请确认智能体 ID', { candidates: matches });
    const match = matches[0];
    if (!match) throw appError('NOT_FOUND', '该团队没有匹配且已启用的智能体');
    assertResource(this.db, identity, { teamId }, 'agent', match.id, 'read');
    const agent = this.execution.agent(match.id);
    if (!agent?.enabled) throw appError('NOT_FOUND', '找不到已启用的目标智能体');
    return agent;
  }

  async models(identity: McpIdentity, input: z.infer<typeof agentModelsInput>) {
    const teamId = requireTeam(this.db, identity, input);
    const agent = this.agent(identity, teamId, input);
    const connections = new AgentConnectionService(this.db).list(agent.id);
    const evidence = connections.flatMap(row => readAgentConnectionModelCatalog(this.db, row).models);
    const settings = agent.scope === 'local' || agent.adapterType === 'workbuddy' || agent.adapterType === 'external'
      ? await this.execution.models(agent).catch(() => null) : null;
    const fixed = ['custom', 'superagent', 'acp'].includes(agent.adapterType);
    const config = this.db.sqlite.prepare('SELECT available_models AS models FROM agents WHERE id=?')
      .get(agent.id) as { models: string } | undefined;
    const configuredIds = parseJson<unknown>(config?.models ?? '', []);
    const configured = [agent.modelRef, ...(Array.isArray(configuredIds) ? configuredIds : [])]
      .filter((model): model is string => typeof model === 'string' && Boolean(model.trim()))
      .map(model => ({ id: model.trim(), label: model.trim() }));
    const knownModels = ['external', 'workbuddy'].includes(agent.adapterType) ? evidence
      .filter(row => row.capabilityState === 'configured' || row.capabilityState === 'ready')
      .map(row => ({ id: row.configuredAlias ?? row.modelId, label: row.configuredAlias ?? row.modelId })) : [];
    const live = settings?.models ?? [];
    // TAN-11128：桥接型 Agent（external / workbuddy）本机没有可枚举的 CLI 模型，
    // 其可用目录只能来自管理侧登记（model_ref / available_models）与连接回读证据。
    // 旧逻辑在有 live 时整段丢弃 configured，导致 external 永远拿不到已登记的模型。
    const candidates = live.length && !['workbuddy', 'external'].includes(agent.adapterType) &&
      !(live.length === 1 && live[0]?.id === agent.modelRef && live[0].label === agent.modelRef)
      ? live : [...configured, ...knownModels, ...live];
    const selectable = fixed ? candidates.filter(model => model.id === agent.modelRef) : candidates;
    const models = [...new Map(selectable.map(model => [model.id, model])).values()].map(model => {
      const observed = evidence.find(row => row.modelId === model.id || row.configuredAlias === model.id);
      const display = formatRemoteModelDisplay(model.id, model.label);
      return {
        id: model.id, label: display.label,
        ...(display.group ? { group: display.group } : {}),
        price: observed?.price ?? null,
        free: (agent.adapterType === 'workbuddy' || agent.adapterType === 'external') && model.id === 'hy4flash-free',
      };
    });
    return { agentId: agent.id, agentName: agent.name, models,
      defaultModel: settings?.currentModel ?? settings?.defaultModel ?? agent.modelRef };
  }

  /**
   * TAN-11128：让外部 Worker 登记自己的可用模型（远程 Worker 没有本机 CLI 可枚举）。
   *
   * 只写管理侧已存在的 agents.model_ref / available_models，不伪造实测证据：
   * 模型是否“跑通过”仍以连接回读（run.model.confirmed）为准，这里只声明“可选”。
   * 越权边界：未持有 issue:dispatch 的 Worker 只能登记自己。
   */
  registerModels(identity: McpIdentity, input: z.infer<typeof registerAgentModelsInput>) {
    const teamId = requireTeam(this.db, identity, input);
    if (!input.agentId && !input.agentName) {
      throw appError('VALIDATION_ERROR', '请提供 agentId 或 agentName');
    }
    if (input.agentId && input.agentName) {
      throw appError('VALIDATION_ERROR', '请提供智能体名称或 ID，两者选一');
    }
    const agent = this.agent(identity, teamId, input);
    if (identity.kind === 'agent' && agent.id !== identity.id && !canWorkerDelegate(identity)) {
      throw appError('FORBIDDEN', 'Worker 只能登记自己的可用模型');
    }
    const models = [...new Set(input.models.map(model => model.trim()).filter(Boolean))];
    if (models.length === 0) throw appError('VALIDATION_ERROR', 'models 不能为空');
    const previous = this.db.sqlite.prepare('SELECT available_models AS models FROM agents WHERE id=?')
      .get(agent.id) as { models: string } | undefined;
    const before = parseJson<unknown>(previous?.models ?? '', []);
    const beforeList = Array.isArray(before)
      ? before.filter((item): item is string => typeof item === 'string') : [];
    const next = input.merge === false ? models : [...new Set([...beforeList, ...models])];
    const defaultModel = input.defaultModel?.trim() || agent.modelRef || next[0] || null;
    this.db.sqlite.prepare('UPDATE agents SET available_models=?, model_ref=? WHERE id=?')
      .run(JSON.stringify(next), defaultModel, agent.id);
    return {
      agentId: agent.id,
      agentName: agent.name,
      models: next,
      defaultModel,
      merged: input.merge !== false,
      added: next.filter(model => !beforeList.includes(model)),
    };
  }

  authorizeDispatch(identity: McpIdentity, input: z.infer<typeof dispatchIssueInput>) {
    const teamId = requireTeam(this.db, identity, input);
    const issue = resolveIssue(this.db, input.id, teamId);
    assertResource(this.db, identity, { teamId }, 'issue', issue.id, 'write', teamId);
    const userId = identity.actingUserId ?? (identity.kind === 'user' ? identity.id : undefined);
    const permission: Permission = 'run.execute';
    if (userId && !can(resolveRole(this.db, teamId, userId), permission)) {
      throw appError('FORBIDDEN', '没有启动运行的团队权限');
    }
    if (identity.kind === 'agent' && !userId && !identity.scopes.includes('issue:dispatch')) {
      throw appError('FORBIDDEN', 'Worker 需要单独授权事项派单');
    }
    const agent = this.agent(identity, teamId, input);
    if (agent.id === identity.id) throw appError('VALIDATION_ERROR', '派单目标需为另一个智能体');
    return { issue, teamId, agent };
  }

  async dispatch(identity: McpIdentity, input: z.infer<typeof dispatchIssueInput>) {
    const { issue, teamId, agent } = this.authorizeDispatch(identity, input);
    // M03：MCP 派单与手动/自动派单共用能力判断；可恢复故障暂缓，不先建 run。
    const gate = this.capabilityGate?.(issue.id, agent.id);
    if (gate && !gate.allowed) {
      throw appError('CONFLICT', gate.message, {
        reason: `mcp_${gate.reason}`,
        status: gate.status,
        requiredTools: gate.requiredTools,
        missingTools: gate.missingTools,
        attempts: gate.attempts,
        maxAttempts: gate.maxAttempts,
        nextRetryAt: gate.nextRetryAt,
        nextStep: gate.nextStep,
      });
    }
    const catalog = await this.models(identity, { teamId, agentId: agent.id });
    const row = this.db.sqlite.prepare('SELECT priority, length(description) AS size FROM issues WHERE id=?')
      .get(issue.id) as { priority: string; size: number | null } | undefined;
    const difficulty = input.complexity ?? (row?.priority === 'urgent' || row?.priority === 'high' || (row?.size ?? 0) > 2500
      ? 'high' : row?.priority === 'low' ? 'low' : 'medium');
    const requested = input.model;
    const matchingLabels = requested ? catalog.models.filter(model => normalize(model.label) === normalize(requested)) : [];
    const model = requested
      ? catalog.models.find(model => model.id === requested) ?? (matchingLabels.length === 1 ? matchingLabels[0] : undefined)
      : selectExecutionModel(catalog.models, catalog.defaultModel, difficulty);
    if (!model && matchingLabels.length > 1) {
      throw appError('CONFLICT', '模型名称对应多个选项，请提供模型 ID', { models: matchingLabels.map(model => model.id) });
    }
    if (!model) throw appError('VALIDATION_ERROR', input.model
      ? '所选模型不在目标智能体的可用目录中' : '目标智能体未报告可用模型，请先配置模型');
    const current = this.authorizeDispatch(identity, input);
    if (current.agent.id !== agent.id) throw appError('CONFLICT', '智能体名称的归属已变化，请重新选择');
    // TAN-11200：项目/团队/智能体任一预算达到 100% 时拒绝新派单，并自动生成解锁审批单。
    const budgetDecision = this.budget.checkDispatch(
      {
        teamId,
        ...(issue.projectId ? { projectId: issue.projectId } : {}),
        agentId: agent.id,
        source: 'dispatch_issue_to_agent',
      },
      { type: identity.kind, id: identity.id },
    );
    if (!budgetDecision.allowed) {
      throw appError('BUDGET_EXCEEDED', budgetDecision.message, {
        blockedBy: budgetDecision.blockedBy.map((entry) => ({
          scope: entry.scope,
          scopeId: entry.scopeId,
          spentMicroUsd: entry.spentMicroUsd,
          limitMicroUsd: entry.limitMicroUsd,
          ratio: entry.ratio,
        })),
      });
    }
    // TAN-11128：把选型来源一起下发，执行端据此判断能不能换模型。
    const selection = input.model ? 'user' as const : 'automatic' as const;
    const receipt = this.dispatcher.deliverToAgent(issue.id, agent.id, 'assignee', undefined, model.id, selection);
    if (!receipt) throw appError('CONFLICT', '事项当前不可派发，请检查现有运行、负责人、阻塞和智能体状态');
    return { ...receipt, agentName: agent.name, model: model.id, complexity: difficulty, selection };
  }
}
