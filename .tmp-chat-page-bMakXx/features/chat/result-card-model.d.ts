/** ResultCard 纯逻辑（TAN-9857）：变更前后 diff、摘要、可点击链接。 */
import type { OrchestratorResult, StepResult } from './types.ts';
export interface DiffRow {
    field: string;
    before: string;
    after: string;
}
/** 只展示真正变化的字段（before/after 合并键，相同值省略）。 */
export declare function diffRows(step: StepResult): DiffRow[];
export declare function resultSummary(result: OrchestratorResult): string;
/** 可点击跳转（issue/run/项目）。 */
export declare function resultLinks(result: OrchestratorResult): string[];
export declare function canUndo(result: OrchestratorResult): boolean;
