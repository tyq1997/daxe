import type { AgentStatusItem } from '../../hooks/use-agent-status.ts';
import { type LiveStatus, type RunLike } from './logic.ts';
import type { AgentRecord } from './types.ts';
/** 状态灯 + 文案（卡片/抽屉共用）。 */
export declare function StatusBadge({ status }: {
    status: LiveStatus;
}): JSX.Element;
/** 卡片上的状态摘要：状态灯、并发占用、队列、当前 issue、心跳。 */
export declare function AgentStatusSummary({ agent, status, now, }: {
    agent: AgentRecord;
    status: AgentStatusItem | undefined;
    now?: number;
}): JSX.Element;
/** 详情抽屉：健康度、最近运行统计、启停、紧急停止、日志入口。 */
export declare function AgentDetail({ agent, status, runs, onClose, onToggleEnabled, onStop, onOpenLogs, }: {
    agent: AgentRecord;
    status: AgentStatusItem | undefined;
    runs: RunLike[];
    onClose(): void;
    onToggleEnabled(enabled: boolean): void;
    onStop(): void;
    onOpenLogs(runId: string): void;
}): JSX.Element;
