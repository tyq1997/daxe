/** Shift+Click 范围选择：返回 anchor..target 之间的 id（含两端，顺序跟随当前列表）。 */
export function selectRange(ids: string[], anchorId: string | null, targetId: string): string[] {
  if (!anchorId) return [targetId];
  const from = ids.indexOf(anchorId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0) return [targetId];
  return ids.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** 点击选择：普通点击单选；Shift 点击在 anchor 基础上扩展。 */
export function toggleSelection(
  selected: string[],
  ids: string[],
  anchorId: string | null,
  targetId: string,
  shift: boolean,
): { selected: string[]; anchorId: string } {
  if (shift) return { selected: selectRange(ids, anchorId, targetId), anchorId: anchorId ?? targetId };
  if (selected.includes(targetId)) {
    return { selected: selected.filter((id) => id !== targetId), anchorId: targetId };
  }
  return { selected: [...selected, targetId], anchorId: targetId };
}
