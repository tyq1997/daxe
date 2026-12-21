import { type AgentFormValues } from './logic.ts';
import type { LabelRecord } from '../labels/types.ts';
import type { TeamOption } from '../teams/team-context.ts';
import type { AgentPresetView } from './types.ts';
/**
 * 新建 / 编辑 / 克隆表单。
 *
 * 字段与 `POST/PATCH /api/agents` 对齐：adapterType、命令、参数、env、cwd、默认模型、并发上限；
 * 「自动处理模式」由服务端 `modelRef`（默认模型路由）承载，选择预设后自动带出命令与参数。
 */
export declare function AgentForm({ initial, presets, mode, teams, labels, agentId, onCancel, onSubmit, }: {
    initial?: AgentFormValues;
    presets: AgentPresetView[];
    mode: 'create' | 'edit' | 'clone';
    teams?: TeamOption[];
    labels?: LabelRecord[];
    /** TAN-11024：编辑态用于读取真实能力状态与测试/重连/断开。 */
    agentId?: string;
    onCancel(): void;
    onSubmit(payload: Record<string, unknown>): Promise<void> | void;
}): JSX.Element;
