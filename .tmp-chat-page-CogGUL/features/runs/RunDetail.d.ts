import type { ReactElement } from 'react';
import type { RunView } from './api.ts';
import { type LogLine, type ToolCallCard } from './runsModel.ts';
export interface RunDetailProps {
    run: RunView;
    lines: readonly LogLine[];
    tools?: readonly ToolCallCard[];
    busy?: boolean;
    onCancel?: (runId: string) => void;
    onRetry?: (runId: string) => void;
}
/** 运行详情：汇总（状态/耗时/token/费用/退出码）、取消/重试、日志与产物。 */
export declare function RunDetail({ run, lines, tools, busy, onCancel, onRetry }: RunDetailProps): ReactElement;
