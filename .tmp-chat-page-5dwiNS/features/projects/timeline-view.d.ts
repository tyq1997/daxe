/**
 * TAN-11018：项目时间线视图（原生 DOM，与现有项目列表共用筛选状态）。
 *
 * 只消费现有项目 API：列表日期来自 /api/projects，里程碑与依赖来自 /api/projects/:id。
 * TAN-11019 的里程碑编辑/事项联动尚未稳定，这里只做只读展示。
 */
import type { ProjectDetailDto, ProjectDto } from './api.ts';
import { type ProjectFilters } from './timeline-model.ts';
export interface TimelineOptions {
    api?: Pick<ProjectDtoApi, 'updateProject'>;
    loadDetails?: (projectId: string) => Promise<ProjectDetailDto>;
    onProjectUpdated?: (project: ProjectDto) => void;
}
/** 只声明时间线实际使用的 API 片段，便于测试注入。 */
interface ProjectDtoApi {
    updateProject(id: string, input: {
        version: number;
        startAt?: string | null;
        targetAt?: string | null;
    }): Promise<ProjectDto>;
}
export interface TimelineController {
    apply(projects: readonly ProjectDto[], filters: ProjectFilters): void;
    activate(): void;
    isActive(): boolean;
}
export declare function createTimelineView(host: HTMLElement, options?: TimelineOptions): TimelineController;
export {};
