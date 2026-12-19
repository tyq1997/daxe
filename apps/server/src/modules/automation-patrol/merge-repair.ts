/**
 * 合并返修额度：同一个 dev 基线（base）内的失败次数连续累计；dev 基线前进后
 * （别的任务又合入了新东西），上一轮失败不再算到新冲突上，避免「之前修测试失败
 * 用完了 2 次 → 新出现的合并冲突一进来就直接判成返修耗尽」。
 */
export type MergeRepairProgress = { base: string; attempts: number };

export function mergeRepairAttempts(
  previous: MergeRepairProgress | undefined,
  base: string,
): number {
  if (!previous) return 0;
  return previous.base === base ? previous.attempts : 0;
}
