import type { IssueTemplate, IssueTemplateApplication, IssueTemplateValues, TeamTemplatePolicy, TemplateCustomField, TemplateWarning } from '@daex/core/issue-templates';
import { type ApiClient } from '../../lib/api.ts';
export interface IssueTemplateView extends IssueTemplate {
    source: 'team' | 'workspace' | 'inherited';
}
export interface IssueTemplateMutationResult {
    template: IssueTemplateView;
    warnings: TemplateWarning[];
}
export interface CreateIssueTemplatePayload {
    name: string;
    description?: string | null;
    teamId?: string | null;
    values?: IssueTemplateValues;
    customFields?: TemplateCustomField[];
    isActive?: boolean;
    isDefault?: boolean;
}
export interface UpdateIssueTemplatePayload {
    version: number;
    name?: string;
    description?: string | null;
    values?: IssueTemplateValues;
    customFields?: TemplateCustomField[];
    isActive?: boolean;
    isDefault?: boolean;
}
export interface CopyIssueTemplatePayload {
    name: string;
    teamId?: string | null;
    description?: string | null;
}
export interface ApplyIssueTemplatePayload {
    teamId: string;
    projectContext?: Partial<IssueTemplateValues> & {
        teamId?: string;
    };
    current?: Partial<IssueTemplateValues> & {
        teamId?: string;
    };
    editedFields?: string[];
}
export interface IssueTemplatesApi {
    list(teamId: string | null, includeInactive?: boolean): Promise<IssueTemplateView[]>;
    getDefault(teamId: string): Promise<IssueTemplateView | null>;
    create(payload: CreateIssueTemplatePayload, contextTeamId?: string): Promise<IssueTemplateMutationResult>;
    update(id: string, payload: UpdateIssueTemplatePayload, teamId?: string | null): Promise<IssueTemplateMutationResult>;
    copy(id: string, payload: CopyIssueTemplatePayload, teamId?: string | null): Promise<IssueTemplateMutationResult>;
    deactivate(id: string, version: number, teamId?: string | null): Promise<IssueTemplateMutationResult>;
    setDefault(id: string, version: number, teamId?: string | null): Promise<IssueTemplateMutationResult>;
    apply(id: string, payload: ApplyIssueTemplatePayload): Promise<IssueTemplateApplication>;
    policy(teamId: string): Promise<TeamTemplatePolicy>;
    updatePolicy(teamId: string, policy: TeamTemplatePolicy): Promise<TeamTemplatePolicy>;
    archiveField(teamId: string, key: string, payload: {
        replacedBy?: string;
        reason?: string;
    }): Promise<TeamTemplatePolicy>;
    restoreField(teamId: string, key: string): Promise<TeamTemplatePolicy>;
}
export interface IssueTemplatesApiOptions {
    client?: ApiClient;
    teamHeaders?: (teamId?: string | null) => Record<string, string>;
}
/** TAN-11012：事项模板 API；云端 JWT 需带 x-daex-team，桌面静态令牌由客户端自动注入。 */
export declare function createIssueTemplatesApi(options?: IssueTemplatesApiOptions): IssueTemplatesApi;
