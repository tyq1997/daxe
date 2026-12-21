/** Issue 详情面板（列表选中/深链 `?issue=` 打开后的右侧详情）。 */
import { type IssueRow } from './types.ts';
export interface IssueDetailPanelProps {
    issue: IssueRow | null;
    /** 深链目标不在当前行集合时的提示。 */
    notice?: string | null;
    labels?: Array<{
        id: string;
        name: string;
        color: string;
    }>;
    /** 手动运行（M2-10）：点按后用当前 issue 启动一次 run。 */
    onRun?: () => void;
    /** 运行中（禁用按钮）。 */
    running?: boolean;
    onClose: () => void;
}
export declare function IssueDetailPanel({ issue, notice, labels, onRun, running, onClose, }: IssueDetailPanelProps): JSX.Element | null;
