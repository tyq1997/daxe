export declare function TeamIssuesPage(): JSX.Element;
export declare function MyIssuesPage(): JSX.Element;
export declare function TeamHomePage(): JSX.Element;
/**
 * 团队分诊队列：仅展示当前团队处于分诊状态的事项。
 * - 按分诊状态分组（待分诊/已接受/已延后/重复/已拒绝）；
 * - 每个事项可执行接受/延后/拒绝/标记重复，接受时可设状态、负责人、优先级；
 * - 每次操作要求填写原因，写入服务端活动与 issue.triage_reason；
 * - 团队未开启分诊或队列为空时展示空态。
 */
export declare function TeamTriagePage(): JSX.Element;
