import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { type IssueRow } from './types.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
/** 与其余页面共用的登录态客户端：团队接口只认 Bearer，静态 token 仅作桌面门禁。 */
export declare function createIssueDetailClient(): ApiClient;
export interface IssueDetailProps {
    issue: IssueRow;
    /** 手动运行（M2-10）：点按后用当前 issue 启动一次 run，并跳到运行控制台。 */
    onRun?(): void;
    running?: boolean;
    onClose(): void;
    /** 保存成功后回调，列表用返回值就地更新。 */
    onSaved?(next: Partial<IssueRow>): void;
    api?: ReturnType<typeof createApiClient>;
    /** TAN-11004：团队在用状态；状态下拉只暴露启用项。 */
    states?: readonly WorkflowState[] | null;
}
export declare function IssueDetail({ issue, onRun, running, onClose, onSaved, api, states }: IssueDetailProps): JSX.Element;
