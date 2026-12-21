import { type ViewConfig } from './types.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import { type IssueSource } from './data.ts';
import { createLabelApi, createLabelGroupApi } from '../labels/api.ts';
import { createIssueApi } from './issues-api.ts';
export interface IssueListViewProps {
    /** 数据源；缺省用 1 万条确定性 seed（后端未就绪时也能验收性能）。 */
    source?: IssueSource;
    /** 测试注入；缺省走真实 /api/*。 */
    labelsApi?: ReturnType<typeof createLabelApi>;
    issuesApi?: ReturnType<typeof createIssueApi>;
    /** TAN-11011：测试可注入标签组 API；缺省走真实 /api/label-groups。 */
    groupApi?: ReturnType<typeof createLabelGroupApi>;
    /** 关闭虚拟滚动（jsdom 无布局测量时用）。 */
    virtualize?: boolean;
    /** TAN-11004：团队状态配置（列名、标签、分组顺序）。 */
    states?: readonly WorkflowState[] | null;
    /** 初始 URL 查询串；缺省读 location.search。 */
    initialSearch?: string;
    /** 视图变化时同步 URL；缺省 history.replaceState。 */
    onUrlChange?: (params: URLSearchParams) => void;
    /** 团队入口传入：团队视图保存/筛选到该团队。 */
    teamId?: string | null;
}
export declare function IssueListView({ source, initialSearch, onUrlChange, labelsApi: injectedLabels, issuesApi: injectedIssues, groupApi: injectedGroups, virtualize, teamId, states: statesProp, }: IssueListViewProps): JSX.Element;
export declare function SkeletonRows({ density }: {
    density: ViewConfig['density'];
}): JSX.Element;
