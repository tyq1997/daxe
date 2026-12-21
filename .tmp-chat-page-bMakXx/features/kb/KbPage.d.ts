import { type KbApi } from './api.ts';
import { type KbPermissions } from './scope.ts';
/**
 * 知识库主页面（K3）。
 *
 * 布局：左侧集合（含范围/新建/删除） · 中间上传与文件状态 · 右侧搜索与引用预览。
 * 轮询 `/api/kb/status` 与 `/api/kb/sources` 展示索引进度；失败文件可重试。
 */
export interface KbPageProps {
    api?: KbApi;
    permissions?: KbPermissions;
    /** 轮询间隔（索引进度）；默认 2s。 */
    pollMs?: number;
    /** TAN-11006：团队资源深链，定位并打开指定文档。 */
    documentId?: string | null;
    /** 深链文档的团队上下文，用于服务端集合 ACL 校验。 */
    teamId?: string | null;
}
declare global {
    interface Window {
        /** 宿主注入的权限（无 ACL 服务端时的后端对接点）。 */
        __daexKbPermissions?: KbPermissions;
    }
}
export declare function KbPage({ api: injected, permissions, pollMs, documentId, teamId, }: KbPageProps): JSX.Element;
