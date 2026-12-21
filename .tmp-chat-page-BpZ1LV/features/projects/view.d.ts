import { type ProjectLike } from './progress.ts';
import { type TimelineOptions } from './timeline-view.ts';
import { ProjectsApi, type ProjectDetailDto, type ProjectIssueDto } from './api.ts';
/** TAN-11016：把后端中文错误映射成操作提示，覆盖自引用/重复/循环/越权。 */
export declare function projectDependencyError(message: string): string;
export interface ProjectsListOptions {
    /** TAN-11018 返修：正常入口传入项目客户端，时间线日期保存才能走真实 API。 */
    api?: ProjectsApi;
    timeline?: TimelineOptions;
    /** TAN-11015：兼容旧签名（第三个参数为回调），归档切换由调用方接管。 */
    onArchivedChange?: (archived: boolean) => void;
    archived?: boolean;
}
/** Linear 风格项目表格：保留现有项目路由与数据，只替换列表视图。 */
export declare function renderProjectsList(container: HTMLElement, projects: readonly ProjectLike[], optionsInput?: ProjectsListOptions | ((archived: boolean) => void), legacyArchived?: boolean): void;
/** Linear 风格项目详情：概览 / 动态 / 问题；复用现有项目与里程碑数据。 */
export declare function renderProjectDetail(container: HTMLElement, project: ProjectDetailDto, groups: Array<{
    id: string;
    name: string;
    issues: ProjectIssueDto[];
}>, onChanged?: () => void): void;
