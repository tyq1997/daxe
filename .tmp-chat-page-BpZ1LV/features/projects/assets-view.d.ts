import type { KbDocumentOptionDto, ProjectChecklistItemDto, ProjectResourceDto, ProjectsApi } from './api.ts';
/**
 * TAN-11017：项目概览里的「待办清单」与「资源」两块。
 * - 清单项是概览里的轻量条目，不是正式事项；勾选/重排/标题编辑都会落库，刷新后一致。
 * - 资源区分知识库已有文档与外部链接，展示来源和链接状态；移除只删关联，不删源文档。
 * - 所有写操作完成后重新拉取列表，服务端 version 冲突会转成可读提示并自动刷新。
 */
export interface ProjectAssetsInitial {
    checklist?: ProjectChecklistItemDto[];
    resources?: ProjectResourceDto[];
    kbOptions?: KbDocumentOptionDto[];
    canWrite?: boolean;
}
export declare function renderProjectAssets(host: HTMLElement, projectId: string, api: ProjectsApi, initial?: ProjectAssetsInitial): void;
