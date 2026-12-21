import type { ProjectResourceDto } from './api.ts';
/** TAN-11017：项目概览清单/资源的展示与校验规则，纯函数便于单测。 */
export declare function resourceSourceLabel(resource: Pick<ProjectResourceDto, 'source'>): string;
export declare function resourceLinkStatusLabel(resource: Pick<ProjectResourceDto, 'linkStatus'>): string;
/** 只把 http/https 交给 href，阻断 javascript:/data: 之类的注入。 */
export declare function safeResourceHref(url: string | null): string | null;
/** 表单侧 URL 预检；返回 null 表示合法，否则返回可直接展示的错误文案。 */
export declare function validateExternalUrl(raw: string): string | null;
/** 把服务端错误码/文案收敛成协作者能看懂的提示。 */
export declare function assetErrorMessage(error: unknown): string;
