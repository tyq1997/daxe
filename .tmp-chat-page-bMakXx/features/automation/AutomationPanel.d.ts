import { type ReactElement } from 'react';
/** 与后端 /api/dispatch/* 对应。 */
export interface DispatchJob {
    issueId: string;
    agentId: string;
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped';
    attempts: number;
    leaseUntil: string | null;
    nextAttemptAt: string | null;
    runId: string | null;
    lastError: string | null;
    updatedAt: string;
}
export interface DispatchAudit {
    id: string;
    issueId: string | null;
    agentId: string | null;
    action: string;
    detail: string | null;
    createdAt: string;
}
export interface AutomationSnapshot {
    queue: DispatchJob[];
    recent: DispatchJob[];
    audit: DispatchAudit[];
    paused: {
        global: boolean;
        agents: string[];
        projects: string[];
    };
    loopEnabled?: boolean;
}
/** 拉取自动化面板数据（队列/最近/审计）。 */
export declare function loadSnapshot(): Promise<AutomationSnapshot>;
/** 暂停/恢复：scope=global|agent|project。 */
export declare function setPaused(scope: 'global' | 'agent' | 'project', paused: boolean, refId?: string): Promise<boolean>;
/** 手动触发一轮调度（运维/调试用）。 */
export declare function triggerTick(): Promise<boolean>;
/** 自动处理模式设置。 */
export declare function setAgentMode(agentId: string, mode: 'off' | 'assigned' | 'labeled' | 'all', labelIds?: string[]): Promise<boolean>;
export interface AutomationPanelProps {
    snapshot?: AutomationSnapshot;
    onPause?: (paused: boolean) => void;
    onTick?: () => void;
}
/** 自动化面板：全局暂停开关、队列、最近派单、审计。 */
export declare function AutomationPanel({ snapshot, onPause, onTick }?: AutomationPanelProps): ReactElement;
/** TAN-11027：按团队/项目配置调度 Agent、频率、暂停、立即运行与同步历史。 */
export declare function SchedulePanel(): ReactElement;
