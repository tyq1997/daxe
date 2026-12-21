export interface WizardApi {
    get<T>(path: string, options?: {
        query?: Record<string, unknown>;
    }): Promise<T>;
    post<T>(path: string, body?: unknown): Promise<T>;
}
export interface AgentWizardProps {
    api?: WizardApi;
    /** 默认展开；测试/嵌入可控制。 */
    initialOpen?: boolean;
    onCreated?: (result: unknown) => void;
}
export declare function AgentWizard({ api: apiProp, initialOpen, onCreated }: AgentWizardProps): JSX.Element;
