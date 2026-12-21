/** 智能体管理页纯逻辑（TAN-9849 / TAN-11024）：状态映射、运行统计、表单校验、排序。 */
import { type AgentPlatformId } from '@daex/core/agent-platforms';
import { type AgyEffort, type AgyMode } from '@daex/core/antigravity-cli';
import type { AgentHealth, AgentRecord } from './types.ts';
export type LiveStatus = 'offline' | 'idle' | 'working' | 'error' | 'paused';
export declare const STATUS_LABEL: Record<LiveStatus, string>;
export declare const STATUS_COLOR: Record<LiveStatus, string>;
/** 注册表健康度 → 卡片上的小标签（与实时状态分开：健康度表示 CLI/凭据是否可用）。 */
export declare const HEALTH_LABEL: Record<AgentHealth, string>;
export declare function statusLabel(status: LiveStatus | undefined): string;
/** 毫秒 → `1h 02m` / `3m 12s` / `8s`；非法/负数返回 `—`。 */
export declare function formatDuration(ms: number | null | undefined): string;
/** 心跳：多久之前（`12s 前` / `3m 前` / `2h 前`）；缺省 `—`。 */
export declare function formatHeartbeat(iso: string | null | undefined, now?: number): string;
export interface RunLike {
    id: string;
    status: string;
    startedAt?: string | null;
    finishedAt?: string | null;
}
/** 最近运行统计：成功率（成功/已结束）、平均耗时（已结束 run）。 */
export declare function computeRunStats(runs: RunLike[]): {
    total: number;
    succeeded: number;
    successRate: number;
    avgDurationMs: number | null;
};
export declare function sortAgents<T extends {
    name: string;
}>(agents: T[], statusOf: (agent: T) => LiveStatus): T[];
export interface AgentFormValues {
    name: string;
    description: string;
    /** TAN-11024：平台选择器的值；'' 表示编辑中的旧类型（保留原 adapterType）。 */
    platformId: AgentPlatformId | '';
    adapterType: string;
    teamId?: string;
    command: string;
    args: string;
    env: string;
    cwd: string;
    models: string;
    maxConcurrentRuns: string;
    modelRef: string;
    /** 自动处理模式（四态，与 dispatcher 同源）。 */
    autoProcessMode: 'off' | 'assigned' | 'labeled' | 'all';
    autoProcessLabels: string;
    /** TAN-11033：扣子可选配置（platformId=coze 时才提交）。 */
    cozeBotId: string;
    cozeApiBase: string;
    cozeMode: 'stream' | 'async';
    cozePollIntervalMs: string;
    cozeEnableMcp: boolean;
    cozeEnableHoncho: boolean;
    cozeEnableScheduler: boolean;
    /** TAN-11035：反重力（agy）可选配置；其它平台忽略这些字段。 */
    agyMode: AgyMode;
    agySandbox: boolean;
    agySkipPermissions: boolean;
    agyTimeoutSeconds: string;
    agyAddDirs: string;
}
export declare const EMPTY_FORM: AgentFormValues;
/** 反重力：表单值 → 真实 argv（与适配器同一份构造器，避免两套参数漂移）。 */
export declare function buildAgyArgsFromForm(values: AgentFormValues): string[];
/** 反重力执行模式的中文说明（含 headless 下的权限限制）。 */
export declare const AGY_MODE_LABEL: Record<AgyMode, string>;
export declare const AGY_EFFORT_VALUES: readonly AgyEffort[];
/** 表单校验：返回字段 → 可读错误；空对象表示通过。 */
export declare function validateAgentForm(values: AgentFormValues): Record<string, string>;
/** 表单值 → 创建/更新 payload（args 按空白/换行拆分，env 按行解析）。 */
export declare function toAgentPayload(values: AgentFormValues): Record<string, unknown>;
/** agent → 表单回填（编辑/克隆）。 */
export declare function fromAgent(agent: AgentRecord): AgentFormValues;
/** 自动处理模式 → 中文标签（与 dispatcher 四态一致）。 */
export declare const AUTO_PROCESS_MODE_LABEL: Record<'off' | 'assigned' | 'labeled' | 'all', string>;
