import { eq, sql } from 'drizzle-orm';
import { pathToFileURL } from 'node:url';
import { closeDatabase, openDatabase, type DbHandle } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import {
  activities,
  agents,
  chatMessages,
  chats,
  comments,
  issueLabels,
  issueRelations,
  issueCounters,
  issues,
  labels,
  priorities,
  projectAgents,
  projects,
  providers,
  runEvents,
  runs,
  teams,
  workflowStates,
} from '../db/schema.ts';

const TEAM_ID = 'team-daex';
const PROJECT_ID = 'project-m0';
// TAN-10996：演示数据只创建一个明确标注的 Demo Agent（显式开发入口），
// 不再写入 Orchestrator / Builder / Reviewer 三个系统预置实例。
// 系统种子 id 仅由旧库迁移识别并退役，不在正常产品流程中重建。
const AGENT_DEMO = 'agent-demo';

const WORKFLOW_STATES = [
  {
    id: 'state-backlog',
    key: 'backlog',
    name: 'Backlog',
    category: 'backlog',
    position: 0,
    color: '#8A8F98',
  },
  {
    id: 'state-todo',
    key: 'todo',
    name: 'Todo',
    category: 'unstarted',
    position: 1,
    color: '#6B6B72',
  },
  {
    id: 'state-in-progress',
    key: 'in_progress',
    name: 'In Progress',
    category: 'started',
    position: 2,
    color: '#F2C94C',
  },
  {
    id: 'state-in-review',
    key: 'in_review',
    name: 'In Review',
    category: 'started',
    position: 3,
    color: '#5E6AD2',
  },
  {
    id: 'state-done',
    key: 'done',
    name: 'Done',
    category: 'completed',
    position: 4,
    color: '#27AE60',
  },
  {
    id: 'state-canceled',
    key: 'canceled',
    name: 'Canceled',
    category: 'canceled',
    position: 5,
    color: '#EB5757',
  },
] as const;

const PRIORITIES = [
  { id: 'priority-low', key: 'low', name: 'Low', position: 0, color: '#8A8F98' },
  { id: 'priority-medium', key: 'medium', name: 'Medium', position: 1, color: '#F2C94C' },
  { id: 'priority-high', key: 'high', name: 'High', position: 2, color: '#F2994A' },
  { id: 'priority-urgent', key: 'urgent', name: 'Urgent', position: 3, color: '#EB5757' },
] as const;

const LABELS = [
  { id: 'label-bug', name: 'bug', color: '#EB5757', description: '缺陷' },
  { id: 'label-feature', name: 'feature', color: '#5E6AD2', description: '新功能' },
  { id: 'label-docs', name: 'docs', color: '#27AE60', description: '文档' },
  { id: 'label-infra', name: 'infra', color: '#F2994A', description: '基础设施' },
] as const;

const DEMO_ISSUES = [
  {
    id: 'issue-1',
    identifier: 'DCL-1',
    title: '初始化 monorepo 与一键校验',
    state: 'done',
    priority: 'high',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-2',
    identifier: 'DCL-2',
    title: '领域模型与共享 Zod Schema',
    state: 'done',
    priority: 'high',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-3',
    identifier: 'DCL-3',
    title: 'SQLite 数据层与迁移',
    state: 'in_progress',
    priority: 'urgent',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-4',
    identifier: 'DCL-4',
    title: '应用外壳与设计系统',
    state: 'in_review',
    priority: 'high',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-5',
    identifier: 'DCL-5',
    title: '任务编排最小闭环',
    state: 'todo',
    priority: 'medium',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-6',
    identifier: 'DCL-6',
    title: 'AgentAdapter 与 MCP 接入',
    state: 'backlog',
    priority: 'medium',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
  {
    id: 'issue-7',
    identifier: 'DCL-7',
    title: '打包发布与自动更新',
    state: 'backlog',
    priority: 'low',
    assigneeType: null,
    assigneeId: null,
  },
  {
    id: 'issue-8',
    identifier: 'DCL-8',
    title: '过期需求：旧版导航',
    state: 'canceled',
    priority: 'low',
    assigneeType: 'agent',
    assigneeId: AGENT_DEMO,
  },
] as const;

/** 幂等种子：已存在的行不覆盖；可在空库或已有库上重复执行。 */
export function seedDatabase(handle: DbHandle): void {
  const { db } = handle;

  db.insert(teams)
    .values({ id: TEAM_ID, name: 'daxe', key: 'DCL', icon: 'DX' })
    .onConflictDoNothing()
    .run();

  // TAN-10996：唯一的演示 Agent，由显式 seed 入口创建；不是系统预置实例。
  db.insert(agents)
    .values({
      id: AGENT_DEMO,
      name: 'Demo Agent',
      description: '演示数据专用智能体（显式 seed 创建）',
      status: 'offline',
      capabilities: JSON.stringify([{ key: 'demo', name: 'Demo' }]),
      maxConcurrentRuns: 1,
    })
    .onConflictDoNothing()
    .run();

  db.insert(priorities)
    .values(PRIORITIES.map((priority) => ({ ...priority })))
    .onConflictDoNothing()
    .run();

  db.insert(workflowStates)
    .values(
      WORKFLOW_STATES.map((state) => ({
        ...state,
        teamId: TEAM_ID,
        isDefault: state.key === 'backlog',
      })),
    )
    .onConflictDoNothing()
    .run();

  db.insert(projects)
    .values({
      id: PROJECT_ID,
      name: 'daxe M0 工程基线',
      slug: 'daex-m0',
      description: 'monorepo、数据层、外壳与文档',
      state: 'in_progress',
      defaultAgentId: AGENT_DEMO,
      autoAssignNewIssues: true,
      leadId: 'user-owner',
      startAt: '2026-11-20T00:00:00.000Z',
      targetAt: '2026-12-15T00:00:00.000Z',
    })
    .onConflictDoNothing()
    .run();

  db.insert(projectAgents)
    .values([
      { projectId: PROJECT_ID, agentId: AGENT_DEMO, role: 'lead' },
      { projectId: PROJECT_ID, agentId: AGENT_DEMO, role: 'member' },
      { projectId: PROJECT_ID, agentId: AGENT_DEMO, role: 'reviewer' },
    ])
    .onConflictDoNothing()
    .run();

  db.insert(labels)
    .values(LABELS.map((label) => ({ ...label, teamId: TEAM_ID })))
    .onConflictDoNothing()
    .run();

  db.insert(issues)
    .values(
      DEMO_ISSUES.map((issue) => ({
        ...issue,
        description: `${issue.title} 的示例描述。`,
        creatorType: 'user',
        creatorId: 'user-owner',
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        estimate: 2,
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z',
      })),
    )
    .onConflictDoNothing()
    .run();

  db.insert(issueLabels)
    .values([
      { issueId: 'issue-1', labelId: 'label-infra' },
      { issueId: 'issue-2', labelId: 'label-feature' },
      { issueId: 'issue-3', labelId: 'label-infra' },
      { issueId: 'issue-4', labelId: 'label-feature' },
      { issueId: 'issue-6', labelId: 'label-feature' },
      { issueId: 'issue-7', labelId: 'label-docs' },
    ])
    .onConflictDoNothing()
    .run();

  db.insert(issueRelations)
    .values({
      id: 'relation-1',
      type: 'blocks',
      issueId: 'issue-3',
      relatedIssueId: 'issue-5',
      createdByType: 'agent',
      createdById: AGENT_DEMO,
    })
    .onConflictDoNothing()
    .run();

  db.insert(comments)
    .values({
      id: 'comment-1',
      issueId: 'issue-3',
      authorType: 'agent',
      authorId: AGENT_DEMO,
      body: '迁移脚本已就绪，等待验证。',
    })
    .onConflictDoNothing()
    .run();

  db.insert(activities)
    .values({
      id: 'activity-1',
      kind: 'issue.state_changed',
      actorType: 'agent',
      actorId: AGENT_DEMO,
      issueId: 'issue-3',
      changes: JSON.stringify([{ field: 'state', from: 'todo', to: 'in_progress' }]),
      metadata: JSON.stringify({ source: 'seed' }),
    })
    .onConflictDoNothing()
    .run();

  db.insert(providers)
    .values({
      id: 'provider-default',
      name: 'daxe Gateway',
      kind: 'openai_compatible',
      baseUrl: 'https://api.example.invalid/v1',
      viaGateway: true,
      enabled: true,
    })
    .onConflictDoNothing()
    .run();

  db.insert(runs)
    .values({
      id: 'run-1',
      agentId: AGENT_DEMO,
      issueId: 'issue-3',
      status: 'succeeded',
      startedAt: '2026-11-20T00:00:00.000Z',
      finishedAt: '2026-11-20T00:05:00.000Z',
      inputTokens: 1200,
      outputTokens: 800,
      costMicroYuan: 3000,
    })
    .onConflictDoNothing()
    .run();

  db.insert(runEvents)
    .values({
      id: 'run-event-1',
      runId: 'run-1',
      seq: 0,
      type: 'run.started',
      payload: '{}',
    })
    .onConflictDoNothing()
    .run();

  db.insert(chats)
    .values({
      id: 'chat-1',
      title: '示例对话',
      issueId: 'issue-3',
      agentId: AGENT_DEMO,
    })
    .onConflictDoNothing()
    .run();

  db.insert(chatMessages)
    .values({
      id: 'chat-message-1',
      chatId: 'chat-1',
      role: 'assistant',
      content: '你好，我是 daxe 示例助手。',
    })
    .onConflictDoNothing()
    .run();

  // 种子已占用 DCL-1..DCL-8，新 issue 必须从 DCL-9 起，避免 identifier 唯一冲突。
  db.insert(issueCounters).values({ teamId: TEAM_ID, nextValue: 9 }).onConflictDoNothing().run();
  db.update(issueCounters)
    .set({ nextValue: sql`max(next_value, 9)` })
    .where(eq(issueCounters.teamId, TEAM_ID))
    .run();
}

export function countSeed(handle: DbHandle): {
  issues: number;
  states: number;
  priorities: number;
} {
  const count = (table: string): number => {
    const row = handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  };
  return {
    issues: count('issues'),
    states: count('workflow_states'),
    priorities: count('priorities'),
  };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const handle = openDatabase();
  try {
    migrateDatabase(handle);
    seedDatabase(handle);
    const counts = countSeed(handle);
    console.log(
      `[db] seed 完成：${handle.path}（issues=${counts.issues}, states=${counts.states}, priorities=${counts.priorities}）`,
    );
  } finally {
    closeDatabase(handle);
  }
}
