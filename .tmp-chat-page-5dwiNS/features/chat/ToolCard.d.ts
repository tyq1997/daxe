import type { ReactElement } from 'react';
import type { ToolPayload } from './chatStore.ts';
export interface ToolCardProps {
    tool: ToolPayload;
}
/** 工具调用卡片：名称 + 参数 + 结果/错误，默认折叠长内容。 */
export declare function ToolCard({ tool }: ToolCardProps): ReactElement;
