/** 搜索 API 客户端（TAN-9835）。 */
import { createApiClient } from "../../lib/api.js";
export function createSearchApi(client = createApiClient()) {
    return {
        search(query, limit = 30) {
            return client.get('/api/search', {
                query: { q: query, limit },
            });
        },
    };
}
//# sourceMappingURL=api.js.map