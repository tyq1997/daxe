import { type IssueTemplateValues } from '@daex/core/issue-templates';
import { type IssueTemplatesApi } from './api.ts';
export type IssueTemplateProjectContext = Partial<IssueTemplateValues> & {
    teamId?: string;
};
export interface IssueTemplateControllerOptions {
    overlay: HTMLElement;
    form: HTMLFormElement;
    api?: IssueTemplatesApi;
    projectContext?: IssueTemplateProjectContext;
    onMessage?: (message: string) => void;
}
export type IssueTemplateSubmission = {
    ok: true;
    description: string;
} | {
    ok: false;
    error: string;
};
/**
 * TAN-11012：创建弹窗的模板选择器。
 * 模板 API 不可用时保持普通建单流程；选择模板后由服务端应用结果统一写回表单，
 * 用户已编辑字段、项目上下文与团队字段策略都在服务端合并，避免前端重复实现口径。
 */
export declare class IssueTemplateController {
    private readonly overlay;
    private readonly form;
    private readonly api;
    private readonly projectContext;
    private readonly onMessage;
    private readonly editedFields;
    private templates;
    private application;
    private customFields;
    private teamId;
    private selectedId;
    private select;
    private customHost;
    private messageHost;
    private initialized;
    constructor(options: IssueTemplateControllerOptions);
    initialize(teamId: string): Promise<void>;
    setTeam(teamId: string): Promise<void>;
    private injectControls;
    private load;
    private readonly trackEdit;
    private currentValues;
    private readControl;
    private writeControl;
    private applyTemplate;
    private renderCustomFields;
    private showMessages;
    /** 提交前再次按当前表单值校验；返回追加自定义表单后的描述，或明确错误。 */
    prepareSubmission(): Promise<IssueTemplateSubmission>;
}
export declare function createIssueTemplateController(options: IssueTemplateControllerOptions): IssueTemplateController;
