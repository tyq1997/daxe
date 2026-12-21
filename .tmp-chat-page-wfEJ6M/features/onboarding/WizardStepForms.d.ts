import { type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
/**
 * 向导前 3 步的真实表单（TAN-10041）：
 * - workspace：保存本机默认工作目录（服务端 ~/.daex/workspace.json，run 未指定 repoPath 时使用）；
 * - agent：从预设接入一个 agent（POST /api/agents）；
 * - issue：创建第一个 issue（POST /api/onboarding/issue）。
 *
 * 所有请求走 createApiClient()（自动带 x-daex-token），不裸 fetch；
 * client / adapters 可注入，便于 DOM 测试。
 */
export declare const WORKSPACE_STORAGE_KEY = "daex.workspace";
type ApiClient = ReturnType<typeof createApiClient>;
declare global {
    interface Window {
        daexDesktop?: {
            chooseDirectory?: () => Promise<string | null>;
        };
    }
}
export interface WorkspaceStepProps {
    initial?: string;
    client?: ApiClient;
    onSave?: (path: string) => void;
}
export declare function WorkspaceStep({ initial, client, onSave }: WorkspaceStepProps): ReactElement;
export interface AgentPresetOption {
    key: string;
    name: string;
    command: string;
    args: string[];
    description?: string;
    detectArgs?: string[];
    localCli?: boolean;
}
export interface AgentDetectResult {
    installed: boolean;
    status: string;
    version?: string | null;
    detail?: string | null;
}
export interface AgentStepApi {
    client?: ApiClient;
    listPresets?: () => Promise<AgentPresetOption[]>;
    createAgent?: (preset: AgentPresetOption) => Promise<{
        id: string;
    }>;
    /** 测试注入；缺省调用 POST /api/agents/detect（真实执行 CLI --version）。 */
    detect?: (preset: AgentPresetOption) => Promise<AgentDetectResult>;
}
export declare function AgentStep({ api }: {
    api?: AgentStepApi;
}): ReactElement;
export interface IssueStepApi {
    client?: ApiClient;
    createIssue?: (input: {
        title: string;
        description?: string;
    }) => Promise<{
        identifier: string;
    }>;
}
export declare function IssueStep({ api }: {
    api?: IssueStepApi;
}): ReactElement;
export {};
