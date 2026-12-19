/** TAN-11008：事项选择器的纯筛选逻辑（与 React 解耦，便于单测）。 */
import type { IssueRow } from './types.ts';

export interface IssueOption {
  id: string;
  identifier: string;
  title: string;
  version?: number;
  teamId?: string;
  archivedAt?: string | null;
}

export function issueToOption(row: IssueRow): IssueOption {
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    version: row.version,
    teamId: row.teamId,
    archivedAt: row.archivedAt ?? null,
  };
}

/** 编号/标题模糊匹配；排除当前事项与已选项；归档项默认显示但不可选。 */
export function filterIssueOptions(
  options: readonly IssueOption[],
  query: string,
  excludeIds: readonly string[] = [],
  includeArchived = true,
): IssueOption[] {
  const term = query.trim().toLowerCase();
  const excluded = new Set(excludeIds);
  return options
    .filter((option) => !excluded.has(option.id))
    .filter((option) => includeArchived || !option.archivedAt)
    .filter(
      (option) =>
        !term ||
        option.identifier.toLowerCase().includes(term) ||
        option.title.toLowerCase().includes(term),
    )
    .sort((a, b) => {
      const aExact = a.identifier.toLowerCase() === term ? 0 : 1;
      const bExact = b.identifier.toLowerCase() === term ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aPrefix = a.identifier.toLowerCase().startsWith(term) ? 0 : 1;
      const bPrefix = b.identifier.toLowerCase().startsWith(term) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return a.identifier.localeCompare(b.identifier);
    });
}
