/**
 * TAN-11029：派单载荷（任务简报）。
 *
 * 下发给执行者的必须是「目标 + 上下文 + 验收条件」三件事，而不是只有标题和描述。
 *
 * 边界（不许造假）：
 * - 目标：来自事项编号与标题，真实存在；
 * - 上下文：团队/项目/标签/父项/阻塞关系/指派来源，全部来自库里的真实关联；
 * - 验收条件：issues 表**没有**独立验收条件字段，服务端读不到结构化验收条件，
 *   因此这里显式返回 supported=false 并说明原因，绝不从描述里猜测、也不编造条目。
 *   执行者应以描述中的验收说明为准，并在回报里写清覆盖与未覆盖的部分。
 */

export interface TaskBriefInput {
  issue: {
    id: string;
    identifier: string;
    title: string;
    description: string | null;
    state: string;
    priority: string;
  };
  team: { id: string; name: string; key: string } | null;
  project: { id: string; name: string } | null;
  labels: Array<{ id: string; name: string }>;
  parent: { identifier: string; title: string } | null;
  blockedBy: Array<{ identifier: string; title: string; state: string; done: boolean }>;
  assignment: { source: string; explicit: boolean };
  scheduleGoal?: string;
}

export interface TaskAcceptance {
  /** 恒为 false：当前数据模型没有结构化验收条件字段。 */
  supported: false;
  criteria: string[];
  /** 不可用原因；执行者与前端据此提示，而不是显示空列表。 */
  reason: string;
  /** 唯一可用的验收信息来源。 */
  source: 'description';
}

export interface TaskBrief {
  goal: { identifier: string; title: string; summary: string };
  context: {
    team: { id: string; name: string; key: string } | null;
    project: { id: string; name: string } | null;
    labels: Array<{ id: string; name: string }>;
    description: string | null;
    state: string;
    priority: string;
    parent: { identifier: string; title: string } | null;
    blockedBy: Array<{ identifier: string; title: string; state: string; done: boolean }>;
    assignment: { source: string; explicit: boolean };
    scheduleGoal?: string;
  };
  acceptance: TaskAcceptance;
  /** 可直接作为模型输入/CLI stdin 的完整简报。 */
  promptText: string;
}

export const ACCEPTANCE_UNSUPPORTED_REASON =
  '事项模型没有独立的验收条件字段，服务端无法读取结构化验收条件；请以「描述」中的验收说明为准，并在回报中说明已覆盖与未覆盖的部分。';

export function renderTaskBrief(input: TaskBriefInput): TaskBrief {
  const { issue } = input;
  const acceptance: TaskAcceptance = {
    supported: false,
    criteria: [],
    reason: ACCEPTANCE_UNSUPPORTED_REASON,
    source: 'description',
  };
  const goal = {
    identifier: issue.identifier,
    title: issue.title,
    summary: `${issue.identifier} ${issue.title}`,
  };
  const context = {
    team: input.team,
    project: input.project,
    labels: input.labels,
    description: issue.description,
    state: issue.state,
    priority: issue.priority,
    parent: input.parent,
    blockedBy: input.blockedBy,
    assignment: input.assignment,
    ...(input.scheduleGoal ? { scheduleGoal: input.scheduleGoal } : {}),
  };

  return { goal, context, acceptance, promptText: renderPrompt(goal, context, acceptance) };
}

function renderPrompt(
  goal: TaskBrief['goal'],
  context: TaskBrief['context'],
  acceptance: TaskAcceptance,
): string {
  const lines: string[] = [
    `# ${goal.summary}`,
    '',
    '## 目标',
    `完成 ${goal.summary}。`,
    ...(context.scheduleGoal ? [`调度目标：${context.scheduleGoal}`] : []),
    '',
    '## 上下文',
  ];
  lines.push(
    `- 团队：${context.team ? `${context.team.name}（${context.team.key}）` : '未归属团队'}`,
  );
  lines.push(`- 项目：${context.project ? context.project.name : '未归属项目'}`);
  lines.push(`- 状态：${context.state} · 优先级：${context.priority}`);
  lines.push(
    `- 标签：${context.labels.length > 0 ? context.labels.map((label) => label.name).join('、') : '无'}`,
  );
  if (context.parent) lines.push(`- 父事项：${context.parent.identifier} ${context.parent.title}`);
  lines.push(
    `- 阻塞：${
      context.blockedBy.length > 0
        ? context.blockedBy
            .map(
              (item) =>
                `${item.identifier} ${item.title}（${item.done ? '已完成' : `未完成：${item.state}`}）`,
            )
            .join('、')
        : '无'
    }`,
  );
  lines.push(
    `- 派单来源：${context.assignment.source}${context.assignment.explicit ? '（显式指派）' : '（自动匹配）'}`,
  );
  lines.push(
    '',
    '### 描述',
    context.description?.trim() ? context.description.trim() : '（事项没有描述）',
  );
  lines.push('', '## 验收条件');
  lines.push(`暂不支持：${acceptance.reason}`);
  return lines.join('\n');
}
