import type { ApiClient } from '../../lib/api.ts';
import { type IssueOption } from './issue-picker-model.ts';
export type { IssueOption } from './issue-picker-model.ts';
export { filterIssueOptions } from './issue-picker-model.ts';
export interface IssuePickerProps {
    client: ApiClient;
    teamId?: string;
    excludeIds?: readonly string[];
    selectedId?: string | null;
    onSelect: (issue: IssueOption) => void;
    placeholder?: string;
    testIdPrefix?: string;
    /** 归档项仍展示（置灰）以便追溯；设为 false 可完全隐藏。 */
    includeArchived?: boolean;
}
export declare function IssuePicker({ client, teamId, excludeIds, selectedId, onSelect, placeholder, testIdPrefix, includeArchived, }: IssuePickerProps): JSX.Element;
