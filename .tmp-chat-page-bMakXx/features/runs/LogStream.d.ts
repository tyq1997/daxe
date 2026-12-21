import { type ReactElement } from 'react';
import { type LogLine, type ToolCallCard } from './runsModel.ts';
export interface LogStreamProps {
    lines: readonly LogLine[];
    tools?: readonly ToolCallCard[];
    autoScroll?: boolean;
}
/** 日志流：级别过滤、自动跟随、复制/下载、工具卡片折叠。 */
export declare function LogStream({ lines, tools, autoScroll }: LogStreamProps): ReactElement;
