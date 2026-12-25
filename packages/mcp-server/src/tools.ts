import { z } from 'zod';
import { DaexApiError, type DaexClient } from './client.ts';
import { kbTools } from './kb.ts';
import { studioTools } from './studio.ts';

// 工具入参异常统一返回中文 Zod 提示（MCP 面向智能体与用户，不暴露英文默认文案）。
z.config(z.locales.zhCN());

export interface ToolContext {
  client: DaexClient;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** 校验失败返回结构化错误（可读中文）。 */
  parse: (input: unknown) => unknown;
  handler: (input: unknown, ctx: ToolContext) => Promise<unknown>;
}

const Id = z.string().trim().min(1).max(128);
const State = z.enum(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled']);
const Priority = z.enum(['none', 'low', 'medium', 'high', 'urgent']);

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

/** 所有工具的入参 Zod schema（既做校验，也生成 JSON Schema 说明）。 */
const schemas = {
  list_issues: z
    .object({
      teamId: Id.optional(),
      state: State.optional(),
      assigneeId: Id.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(512).optional(),
    })
    .strict(),
  get_issue: z.object({ id: Id }).strict(),
  create_issue: z
    .object({
      teamId: Id,
      title: z.string().trim().min(1).max(500),
      description: z.string().max(100_000).optional(),
      state: State.optional(),
      priority: Priority.optional(),
      assigneeType: z.enum(['user', 'agent']).nullable().optional(),
      assigneeId: Id.nullable().optional(),
      projectId: Id.nullable().optional(),
      milestoneId: Id.nullable().optional(),
      labelIds: z.array(Id).max(50).optional(),
    })
    .strict(),
  update_issue: z
    .object({
      id: Id,
      version: z.number().int().min(1),
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).nullable().optional(),
      state: State.optional(),
      priority: Priority.optional(),
      projectId: Id.nullable().optional(),
      milestoneId: Id.nullable().optional(),
    })
    .strict(),
  set_state: z.object({ id: Id, state: State, version: z.number().int().min(1) }).strict(),
  set_priority: z.object({ id: Id, priority: Priority, version: z.number().int().min(1) }).strict(),
  add_labels: z.object({ id: Id, labelIds: z.array(Id).max(50) }).strict(),
  assign_issue_to_agent: z
    .object({ id: Id, agentId: Id.nullable(), version: z.number().int().min(1) })
    .strict(),
  assign_project_to_agent: z
    .object({ id: Id, agentId: Id.nullable(), version: z.number().int().min(1) })
    .strict(),
  set_project_auto_assign: z
    .object({ id: Id, enabled: z.boolean(), version: z.number().int().min(1) })
    .strict(),
  list_agents: z.object({ enabled: z.boolean().optional() }).strict(),
  get_agent_status: z.object({ id: Id }).strict(),
  set_agent_auto_mode: z.object({ id: Id, enabled: z.boolean() }).strict(),
  start_run: z
    .object({ issueId: Id, agentId: Id, prompt: z.string().max(20_000).optional(), timeoutMs: z.number().int().min(1_000).max(3_600_000).optional() })
    .strict(),
  get_run: z.object({ id: Id }).strict(),
  cancel_run: z.object({ id: Id }).strict(),
  search: z.object({ query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(100).optional() }).strict(),
  add_comment: z
    .object({ issueId: Id, body: z.string().trim().min(1).max(20_000), authorId: Id.optional() })
    .strict(),
  list_projects: z.object({}).strict(),
} as const;

function tool<T>(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  schema: z.ZodType<T>,
  handler: (input: T, ctx: ToolContext) => Promise<unknown>,
): McpTool {
  return {
    name,
    description,
    inputSchema: objectSchema(properties, required),
    parse: (input) => schema.parse(input),
    handler: (input, ctx) => handler(schema.parse(input), ctx),
  };
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });

export const tools: McpTool[] = [
  tool('list_issues', '列出 issue（可按团队/状态/负责人过滤）', {
    teamId: str('团队 id'),
    state: str('状态'),
    assigneeId: str('负责人 id'),
    limit: num('返回条数，1-100'),
    cursor: str('分页游标'),
  }, [], schemas.list_issues, (input, { client }) => client.request('/api/issues', { query: input })),
  tool('get_issue', '按 id 读取 issue 详情', { id: str('issue id') }, ['id'], schemas.get_issue, (input, { client }) =>
    client.request(`/api/issues/${encodeURIComponent(input.id)}`)),
  tool('create_issue', '创建 issue（返回含 identifier/version）', {
    teamId: str('团队 id'),
    title: str('标题'),
    description: str('描述'),
    state: str('状态'),
    priority: str('优先级'),
    assigneeType: str('user | agent'),
    assigneeId: str('负责人 id'),
    projectId: str('项目 id'),
    milestoneId: str('里程碑 id'),
    labelIds: { type: 'array', items: { type: 'string' }, description: '标签 id 列表' },
  }, ['teamId', 'title'], schemas.create_issue, (input, { client }) =>
    client.request('/api/issues', { method: 'POST', body: input, idempotent: true })),
  tool('update_issue', '更新 issue（需 version 乐观锁）', {
    id: str('issue id'),
    version: num('当前版本号'),
    title: str('标题'),
    description: str('描述'),
    state: str('状态'),
    priority: str('优先级'),
    projectId: str('项目 id'),
    milestoneId: str('里程碑 id'),
  }, ['id', 'version'], schemas.update_issue, (input, { client }) => {
    const { id, ...body } = input;
    return client.request(`/api/issues/${encodeURIComponent(id)}`, { method: 'PATCH', body });
  }),
  tool('set_state', '只改 issue 状态', { id: str('issue id'), state: str('目标状态'), version: num('当前版本号') },
    ['id', 'state', 'version'], schemas.set_state, (input, { client }) =>
      client.request(`/api/issues/${encodeURIComponent(input.id)}`, {
        method: 'PATCH', body: { version: input.version, state: input.state },
      })),
  tool('set_priority', '只改 issue 优先级', { id: str('issue id'), priority: str('优先级'), version: num('当前版本号') },
    ['id', 'priority', 'version'], schemas.set_priority, (input, { client }) =>
      client.request(`/api/issues/${encodeURIComponent(input.id)}`, {
        method: 'PATCH', body: { version: input.version, priority: input.priority },
      })),
  tool('add_labels', '整组设置 issue 标签（覆盖语义）', {
    id: str('issue id'),
    labelIds: { type: 'array', items: { type: 'string' } },
  }, ['id', 'labelIds'], schemas.add_labels, (input, { client }) =>
    client.request(`/api/issues/${encodeURIComponent(input.id)}/labels`, {
      method: 'PUT', body: { labelIds: input.labelIds }, idempotent: true,
    })),
  tool('assign_issue_to_agent', '把 issue 指派给 agent（agentId=null 取消指派）', {
    id: str('issue id'), agentId: str('agent id 或 null'), version: num('当前版本号'),
  }, ['id', 'agentId', 'version'], schemas.assign_issue_to_agent, (input, { client }) =>
    client.request(`/api/issues/${encodeURIComponent(input.id)}`, {
      method: 'PATCH',
      body: { version: input.version, assigneeType: input.agentId ? 'agent' : null, assigneeId: input.agentId },
    })),
  tool('assign_project_to_agent', '设置项目默认 agent', {
    id: str('project id'), agentId: str('agent id 或 null'), version: num('当前版本号'),
  }, ['id', 'agentId', 'version'], schemas.assign_project_to_agent, (input, { client }) =>
    client.request(`/api/projects/${encodeURIComponent(input.id)}`, {
      method: 'PATCH', body: { version: input.version, defaultAgentId: input.agentId },
    })),
  tool('set_project_auto_assign', '开关项目「新 issue 自动指派」', {
    id: str('project id'), enabled: bool('是否开启'), version: num('当前版本号'),
  }, ['id', 'enabled', 'version'], schemas.set_project_auto_assign, (input, { client }) =>
    client.request(`/api/projects/${encodeURIComponent(input.id)}`, {
      method: 'PATCH', body: { version: input.version, autoAssignNewIssues: input.enabled },
    })),
  tool('list_agents', '列出已注册 agent', { enabled: bool('只看启用/停用') }, [], schemas.list_agents, (input, { client }) =>
    client.request('/api/agents', { query: input })),
  tool('get_agent_status', '读取单个 agent 的实时状态（运行/心跳/队列）', { id: str('agent id') }, ['id'], schemas.get_agent_status, async (input, { client }) => {
    const status = await client.request<{ items?: Array<Record<string, unknown>> }>('/api/agents/status');
    const found = (status.items ?? []).find((entry) => entry['agentId'] === input.id);
    if (!found) throw new Error(`agent 不存在：${input.id}`);
    return found;
  }),
  tool('set_agent_auto_mode', '开关 agent 自动接单（等价 enabled 开关）', {
    id: str('agent id'), enabled: bool('是否启用'),
  }, ['id', 'enabled'], schemas.set_agent_auto_mode, (input, { client }) =>
    client.request(`/api/agents/${encodeURIComponent(input.id)}/enabled`, {
      method: 'POST', body: { enabled: input.enabled }, idempotent: true,
    })),
  tool('start_run', '为 issue 启动一次运行（异步）', {
    issueId: str('issue id'), agentId: str('agent id'), prompt: str('附加 prompt'), timeoutMs: num('超时毫秒'),
  }, ['issueId', 'agentId'], schemas.start_run, (input, { client }) => {
    const { issueId, ...body } = input;
    return client.request(`/api/issues/${encodeURIComponent(issueId)}/run`, {
      method: 'POST', body, idempotent: true,
    });
  }),
  tool('get_run', '读取运行状态/日志/产物', { id: str('run id') }, ['id'], schemas.get_run, (input, { client }) =>
    client.request(`/api/runs/${encodeURIComponent(input.id)}`)),
  tool('cancel_run', '取消运行', { id: str('run id') }, ['id'], schemas.cancel_run, (input, { client }) =>
    client.request(`/api/runs/${encodeURIComponent(input.id)}/cancel`, { method: 'POST', idempotent: true })),
  tool('search', '按关键字搜索 issue（标题/编号，最多 100 条）', {
    query: str('关键字'), limit: num('最多返回条数'),
  }, ['query'], schemas.search, async (input, { client }) => {
    const page = await client.request<{ items?: Array<Record<string, unknown>> }>('/api/issues', {
      query: { limit: 100 },
    });
    const needle = input.query.toLowerCase();
    const items = (page.items ?? []).filter((issue) =>
      `${String(issue['identifier'] ?? '')} ${String(issue['title'] ?? '')}`.toLowerCase().includes(needle),
    );
    return { items: items.slice(0, input.limit ?? 20), scanned: page.items?.length ?? 0 };
  }),
  tool('add_comment', '在 issue 下新增评论', {
    issueId: str('issue id'), body: str('评论内容'), authorId: str('作者 id'),
  }, ['issueId', 'body'], schemas.add_comment, (input, { client }) =>
    client.request(`/api/issues/${encodeURIComponent(input.issueId)}/comments`, {
      method: 'POST', body: { body: input.body, authorType: 'agent', ...(input.authorId ? { authorId: input.authorId } : {}) }, idempotent: true,
    })),
  tool('list_projects', '列出项目（含进度/里程碑数）', {}, [], schemas.list_projects, (_input, { client }) =>
    client.request('/api/projects')),
  ...kbTools,
  ...studioTools,
];

export interface ToolErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

/** 工具错误 → MCP 结构化错误内容（可读，不带堆栈）。 */
export function toToolError(error: unknown): ToolErrorPayload {
  if (error instanceof DaexApiError) {
    return { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  }
  if (error instanceof z.ZodError) {
    return {
      code: 'INVALID_ARGUMENT',
      message: error.issues
        .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; '),
      details: error.issues,
    };
  }
  return { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) };
}
