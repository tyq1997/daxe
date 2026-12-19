/** 搜索 API 客户端（TAN-9835）。 */
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import type { SearchResponse } from './searchModel.ts';

export interface SearchApi {
  search(query: string, limit?: number): Promise<SearchResponse>;
}

export function createSearchApi(client: ApiClient = createApiClient()): SearchApi {
  return {
    search(query, limit = 30) {
      return client.get<SearchResponse>('/api/search', {
        query: { q: query, limit },
      });
    },
  };
}