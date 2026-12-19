/** ResultCard 纯逻辑（TAN-9857）：变更前后 diff、摘要、可点击链接。 */
import type { OrchestratorResult, StepResult } from './types.ts';

export interface DiffRow {
  field: string;
  before: string;
  after: string;
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 只展示真正变化的字段（before/after 合并键，相同值省略）。 */
export function diffRows(step: StepResult): DiffRow[] {
  const before = step.before ?? {};
  const after = step.after ?? {};
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys
    .map((field) => ({
      field,
      before: formatValue(before[field]),
      after: formatValue(after[field]),
    }))
    .filter((row) => row.before !== row.after);
}

export function resultSummary(result: OrchestratorResult): string {
  const done = result.steps.filter((step) => step.ok).length;
  return result.ok ? `已完成 ${done} 步` : `完成 ${done}/${result.steps.length} 步`;
}

/** 可点击跳转（issue/run/项目）。 */
export function resultLinks(result: OrchestratorResult): string[] {
  return result.steps.map((step) => step.link).filter((link): link is string => Boolean(link));
}

export function canUndo(result: OrchestratorResult): boolean {
  if (!result.steps.some((step) => step.ok)) return false;
  if (result.undoToken) return true;
  return result.undo ? result.undo() !== false : false;
}