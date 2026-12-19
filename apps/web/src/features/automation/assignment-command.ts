import type { AgentOption } from '../issues/assignee-model.ts';
import type { IssueRecord } from '../issues/issues-api.ts';

const command = /^(?:请\s*|帮我\s*)*(?:把|将)\s*(.+?)\s*(?:分配给|指派给|交给|派给|分给)\s*(.+?)[。！!\s]*$/u;
const selectedIssues = /^(?:已选(?:中)?|选中)(?:的)?(?:事项|任务|问题)$/u;
const normalize = (value: string) => value.trim().normalize('NFKC').toLocaleLowerCase();

export function resolveAssignmentCommand(
  input: string, issues: readonly IssueRecord[], agents: readonly AgentOption[], selection: ReadonlySet<string>,
) {
  const match = command.exec(input.trim());
  if (!match?.[1] || !match[2]) {
    return { error: '请输入类似「把 TAN-123、TAN-124 分配给 Codex」的指令，也可以使用「把选中的事项交给 Codex」。' };
  }
  const target = normalize(match[2]);
  const matchingAgents = agents.filter((agent) => [agent.name, agent.id].some((value) => normalize(value) === target));
  if (matchingAgents.length !== 1) {
    return { error: matchingAgents.length ? '找到多个同名智能体，请在右侧选择具体智能体。' : '当前团队里找不到这个智能体，请核对名称。' };
  }
  if (selectedIssues.test(match[1])) return { agent: matchingAgents[0]!, ids: [...selection] };
  const identifiers = new Set(normalize(match[1]).split(/[、,，\s]+/u).filter(Boolean));
  const matched = issues.filter((issue) => identifiers.delete(normalize(issue.identifier)));
  if (identifiers.size) return { error: '当前团队的可指派事项中找不到 ' + [...identifiers].join('、').toUpperCase() + '。' };
  return { agent: matchingAgents[0]!, ids: matched.map((issue) => issue.id) };
}
