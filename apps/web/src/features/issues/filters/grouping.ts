import { PRIORITY_LABEL, type GroupBy, type IssueRow } from '../types.ts';
import { stateLabel, stateRank } from '../../workflow-states/model.ts';
import type { WorkflowState } from '../../workflow-states/types.ts';

export interface IssueGroup {
  key: string;
  label: string;
  items: IssueRow[];
}

const NO_VALUE = '__none__';

/**
 * 分组。返回顺序稳定：状态按工作流顺序、优先级按紧急度、其它按字母；
 * `none` 与空值统一归到「无 X」组并排最后，避免空组跳来跳去。
 */
export function groupIssues(
  issues: readonly IssueRow[],
  groupBy: GroupBy,
  states?: readonly WorkflowState[] | null,
): IssueGroup[] {
  if (groupBy === 'none') {
    return issues.length === 0 ? [] : [{ key: 'all', label: '全部事项', items: [...issues] }];
  }

  const buckets = new Map<string, IssueRow[]>();

  const push = (key: string, issue: IssueRow) => {
    const list = buckets.get(key);
    if (list) list.push(issue);
    else buckets.set(key, [issue]);
  };

  for (const issue of issues) {
    switch (groupBy) {
      case 'status':
        push(issue.state, issue);
        break;
      case 'priority':
        push(issue.priority, issue);
        break;
      case 'assignee':
        push(issue.assignee?.id ?? NO_VALUE, issue);
        break;
      case 'label':
        if (!issue.labelIds || issue.labelIds.length === 0) push(NO_VALUE, issue);
        else for (const label of issue.labelIds) push(label, issue);
        break;
      case 'project':
        push(issue.projectId ?? NO_VALUE, issue);
        break;
    }
  }

  const groups: IssueGroup[] = [...buckets.entries()].map(([key, items]) => ({
    key,
    label: labelFor(groupBy, key, states),
    items,
  }));

  groups.sort((a, b) => compareKeys(groupBy, a.key, b.key, states));
  return groups;
}

function labelFor(groupBy: GroupBy, key: string, states?: readonly WorkflowState[] | null): string {
  if (key === NO_VALUE) {
    return groupBy === 'assignee' ? '未指派' : groupBy === 'label' ? '无标签' : '无项目';
  }
  switch (groupBy) {
    case 'status':
      return stateLabel(key, states);
    case 'priority':
      return PRIORITY_LABEL[key as keyof typeof PRIORITY_LABEL] ?? key;
    case 'assignee':
      return `负责人 ${key}`;
    case 'label':
      return `标签 ${key}`;
    case 'project':
      return `项目 ${key}`;
    default:
      return key;
  }
}

const PRIORITY_RANK = ['urgent', 'high', 'medium', 'low', 'none'];

function compareKeys(
  groupBy: GroupBy,
  a: string,
  b: string,
  states?: readonly WorkflowState[] | null,
): number {
  // 空值组恒排最后
  if (a === NO_VALUE && b !== NO_VALUE) return 1;
  if (b === NO_VALUE && a !== NO_VALUE) return -1;

  if (groupBy === 'status') {
    const rank = stateRank(states);
    return rank.indexOf(a) - rank.indexOf(b);
  }
  if (groupBy === 'priority') {
    return PRIORITY_RANK.indexOf(a) - PRIORITY_RANK.indexOf(b);
  }
  return a.localeCompare(b);
}

/**
 * 把分组结果摊平成虚拟列表的行序列。
 * 头行（组标题）与数据行混排，虚拟滚动只需要一个一维行数组。
 */
export type FlatRow =
  | { kind: 'group'; key: string; label: string; count: number }
  | { kind: 'issue'; key: string; issue: IssueRow; groupKey: string };

export function flattenGroups(groups: readonly IssueGroup[]): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const group of groups) {
    rows.push({ kind: 'group', key: `g:${group.key}`, label: group.label, count: group.items.length });
    for (const issue of group.items) {
      rows.push({ kind: 'issue', key: `i:${group.key}:${issue.id}`, issue, groupKey: group.key });
    }
  }
  return rows;
}