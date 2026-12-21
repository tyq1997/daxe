import { createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
/** TAN-11023：计划组合 API，只走同源 /api/initiatives*。 */
export class InitiativesApi {
    client;
    constructor(client = createApiClient({
        onError: () => { },
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    })) {
        this.client = client;
    }
    list(options = {}) {
        return this.client.get('/api/initiatives', {
            query: {
                ...(options.includeArchived ? { includeArchived: '1' } : {}),
                ...(options.parentId ? { parentId: options.parentId } : {}),
                ...(options.teamId ? { teamId: options.teamId } : {}),
            },
        });
    }
    detail(id) {
        return this.client.get(`/api/initiatives/${encodeURIComponent(id)}`);
    }
    create(input) {
        return this.client.post('/api/initiatives', input);
    }
    update(id, input) {
        return this.client.patch(`/api/initiatives/${encodeURIComponent(id)}`, input);
    }
    archive(id, version, archived) {
        return this.client.post(`/api/initiatives/${encodeURIComponent(id)}/archive`, {
            version,
            archived,
        });
    }
}
//# sourceMappingURL=api.js.map