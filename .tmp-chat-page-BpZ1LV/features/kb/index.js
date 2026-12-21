export { KbPage } from "./KbPage.js";
export { CollectionList, SearchPanel, SourceStatusList, UploadDropzone } from "./components.js";
export { createKbApi } from "./api.js";
export { documentIdFromHash, kbDocumentHref } from "./document-link.js";
export * from "./logic.js";
export * from "./scope.js";
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readCurrentTeam } from "../teams/team-context.js";
import { KbPage } from "./KbPage.js";
import { documentIdFromHash } from "./document-link.js";
/**
 * 挂载知识库页面到任意容器；返回卸载函数。
 *
 * 宿主接线（`main.ts` 的 `#/kb` 路由）由应用层完成，避免本模块依赖路由实现。
 */
export function mountKb(root, options = {}) {
    const reactRoot = createRoot(root);
    reactRoot.render(createElement(KbPage, {
        ...(options.permissions ? { permissions: options.permissions } : {}),
        documentId: documentIdFromHash(typeof location === 'undefined' ? '' : location.hash),
        teamId: readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage),
    }));
    return {
        unmount() {
            reactRoot.unmount();
        },
    };
}
//# sourceMappingURL=index.js.map