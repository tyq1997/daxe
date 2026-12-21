import { InitiativesApi } from './api.ts';
/** 计划组合列表：所有数据来自 /api/initiatives 与真实项目 API。 */
export declare function mountInitiatives(host: HTMLElement, api?: InitiativesApi): Promise<void>;
/** 计划详情：组合进度、关联项目、子计划与归档操作。 */
export declare function mountInitiativeDetail(host: HTMLElement, id: string, api?: InitiativesApi): Promise<void>;
