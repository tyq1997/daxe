/**
 * 标签与优先级的前端共享类型（与 apps/server/src/modules/labels/schemas.ts 对齐）。
 */

export type IssuePriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';

export interface LabelRecord {
  id: string;
  name: string;
  color: string;
  description: string | null;
  teamId: string | null;
  issueCount: number;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** TAN-11011：服务端始终返回；本地 fallback/seed 数据可缺省。 */
  groupId?: string | null;
  groupName?: string | null;
  isExclusive?: boolean;
  source?: 'global' | 'team' | 'inherited' | 'unknown';
}

export interface LabelGroupRecord {
  id: string;
  name: string;
  teamId: string | null;
  position: number;
  isExclusive: boolean;
  isActive: boolean;
  replacesGroupId: string | null;
  labelCount: number;
  source: 'global' | 'team' | 'inherited';
  createdAt: string;
  updatedAt: string;
  version: number;
  deactivation?: { groupId: string; targetGroupId: string; moved: number };
}

export interface LabelListResponse {
  items: LabelRecord[];
}

export interface LabelGroupListResponse {
  items: LabelGroupRecord[];
}

export interface CreateLabelGroupPayload {
  name: string;
  teamId?: string;
  position?: number;
  isExclusive?: boolean;
}

export interface CreateLabelPayload {
  name: string;
  color?: string;
  description?: string;
  teamId?: string;
}

export interface MergeLabelResult {
  sourceId: string;
  targetId: string;
  moved: number;
}

/** 标签色板：与 ui-kit 语义色一致，避免页面各自写 #hex。 */
export const LABEL_PALETTE = [
  '#EB5757',
  '#F2994A',
  '#F2C94C',
  '#27AE60',
  '#5E6AD2',
  '#9B51E0',
  '#6B6B72',
] as const;

export const DEFAULT_LABEL_COLOR = LABEL_PALETTE[6];

/** 多选 popover 的本地状态（纯函数，便于单测）。 */
export interface LabelSelectionState {
  selected: string[];
  query: string;
}

export const EMPTY_SELECTION: LabelSelectionState = { selected: [], query: '' };

/** 切换某个标签的选中状态（保持选择顺序，便于回显）。 */
export function toggleLabel(state: LabelSelectionState, labelId: string): LabelSelectionState {
  const selected = state.selected.includes(labelId)
    ? state.selected.filter((id) => id !== labelId)
    : [...state.selected, labelId];
  return { ...state, selected };
}

/** 按名称/描述过滤（空查询返回全部）。 */
export function filterLabels(labels: LabelRecord[], query: string): LabelRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return labels;
  return labels.filter(
    (label) =>
      label.name.toLowerCase().includes(needle) ||
      (label.description ?? '').toLowerCase().includes(needle),
  );
}

/** 提交前的 payload：去重 + 过滤掉已删除的标签（避免 400）。 */
export function toLabelIds(state: LabelSelectionState, labels: LabelRecord[]): string[] {
  const existing = new Set(labels.map((label) => label.id));
  return [...new Set(state.selected)].filter((id) => existing.has(id));
}

/**
 * TAN-11011：互斥组内选中新标签会替换同组旧标签，其他组保持原样。
 * 前端即时反馈；服务端仍会做同样的校验，避免绕过 UI 的写入。
 */
export function toggleLabelForGroups(
  state: LabelSelectionState,
  labelId: string,
  labels: LabelRecord[],
): LabelSelectionState {
  const target = labels.find((label) => label.id === labelId);
  let selected = state.selected.includes(labelId)
    ? state.selected.filter((id) => id !== labelId)
    : [...state.selected, labelId];
  if (target?.groupId && target.isExclusive && selected.includes(labelId)) {
    const inGroup = new Set(
      labels
        .filter((label) => label.groupId === target.groupId && label.isExclusive)
        .map((label) => label.id),
    );
    selected = selected.filter((id) => id === labelId || !inGroup.has(id));
  }
  return { ...state, selected };
}

/**
 * 合并「团队/共享可选标签」与「事项当前标签」。
 *
 * 当前标签即使已不在团队有效列表（历史标签、停用组、跨团队遗留）仍要能按名字读出，
 * 因此这里以当前关联为准补进选择器，但不重复覆盖已加载的有效标签来源信息。
 */
export function mergeIssueLabels(
  effective: readonly LabelRecord[],
  attached: readonly LabelRecord[],
): LabelRecord[] {
  const byId = new Map<string, LabelRecord>();
  for (const label of effective) byId.set(label.id, label);
  for (const label of attached) {
    const current = byId.get(label.id);
    byId.set(label.id, {
      ...label,
      ...(current ? { source: current.source, groupId: current.groupId, isExclusive: current.isExclusive } : {}),
    });
  }
  return [...byId.values()];
}

/** 停用/归档标签组中的标签仍可读，但在选择器里标注，避免把历史项误当成新选项。 */
export function archivedLabelIdsOf(
  labels: readonly LabelRecord[],
  groups: readonly LabelGroupRecord[],
): string[] {
  const archivedGroups = new Set(groups.filter((group) => !group.isActive).map((group) => group.id));
  if (archivedGroups.size === 0) return [];
  return labels.filter((label) => label.groupId && archivedGroups.has(label.groupId)).map((label) => label.id);
}

/** 按组归类标签：组按 position 排序，未分组放在最后。 */
export function groupLabelsForPicker(
  labels: LabelRecord[],
  groups: LabelGroupRecord[],
): Array<{ group: LabelGroupRecord | null; labels: LabelRecord[] }> {
  const grouped = new Map<string, LabelRecord[]>();
  const ungrouped: LabelRecord[] = [];
  for (const label of labels) {
    if (!label.groupId) {
      ungrouped.push(label);
      continue;
    }
    const bucket = grouped.get(label.groupId) ?? [];
    bucket.push(label);
    grouped.set(label.groupId, bucket);
  }
  const sections: Array<{ group: LabelGroupRecord | null; labels: LabelRecord[] }> = [...groups]
    .filter((group) => group.isActive)
    .sort((a, b) => a.position - b.position)
    .map((group) => ({ group, labels: grouped.get(group.id) ?? [] }))
    .filter((section) => section.labels.length > 0);
  if (ungrouped.length > 0) sections.push({ group: null, labels: ungrouped });
  return sections;
}
