import { type ReactElement } from 'react';
import { type IssueTemplatesApi } from './api.ts';
export interface IssueTemplateSettingsProps {
    teamId: string;
    canEdit: boolean;
    /** 工作区模板写入需要 owner；团队模板写入只需 settings.update。 */
    canEditWorkspace?: boolean;
    api?: IssueTemplatesApi;
}
/** TAN-11012：团队设置中的事项模板管理与字段策略。 */
export declare function IssueTemplateSettings({ teamId, canEdit, canEditWorkspace, api, }: IssueTemplateSettingsProps): ReactElement;
