/**
 * 结果卡片（TAN-9857）：展示一句话操作的多步结果、变更前后 diff、可点击跳转与撤销。
 * 失败时展示原因 + 替代方案（对话不中断）。
 */
import type { OrchestratorResult } from './types.ts';
export interface ResultCardProps {
    result: OrchestratorResult;
    onUndo?: () => void;
    onNavigate?: (url: string) => void;
}
export declare function ResultCard({ result, onUndo, onNavigate }: ResultCardProps): JSX.Element;
