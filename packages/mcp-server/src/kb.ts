import { z } from 'zod';
import type { DaexClient } from './client.ts';

export interface KbTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  parse: (input: unknown) => unknown;
  handler: (input: unknown, ctx: { client: DaexClient }) => Promise<unknown>;
}

const Collection = z.string().trim().min(1).max(120);
const schemas = {
  search_kb: z
    .object({
      query: z.string().trim().min(1).max(500),
      collection: Collection,
      limit: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  get_doc: z.object({ id: z.string().trim().min(1).max(128) }).strict(),
  list_collections: z.object({}).strict(),
} as const;

const teamHeaders = (): Record<string, string> =>
  process.env['DAEX_TEAM_ID'] ? { 'x-daex-team-id': process.env['DAEX_TEAM_ID'] } : {};

/** M9-4 知识工具：直接复用 /api/kb/*；ACL 由 server 按 x-daex-team-id 校验。 */
export const kbTools: KbTool[] = [
  {
    name: 'search_kb',
    description: '混合检索知识库（BM25+向量），返回分块与文件引用',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        collection: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query', 'collection'],
      additionalProperties: false,
    },
    parse: (input) => schemas.search_kb.parse(input),
    handler: async (input, { client }) => {
      const parsed = schemas.search_kb.parse(input);
      return client.request('/api/kb/search', {
        query: { collection: parsed.collection, q: parsed.query, ...(parsed.limit ? { limit: parsed.limit } : {}) },
        headers: teamHeaders(),
      });
    },
  },
  {
    name: 'get_doc',
    description: '读取知识库文档正文与来源',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    parse: (input) => schemas.get_doc.parse(input),
    handler: async (input, { client }) => {
      const parsed = schemas.get_doc.parse(input);
      return client.request(`/api/kb/documents/${encodeURIComponent(parsed.id)}`, { headers: teamHeaders() });
    },
  },
  {
    name: 'list_collections',
    description: '列出当前团队可读的知识库集合',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    parse: (input) => schemas.list_collections.parse(input),
    handler: async (_input, { client }) => client.request('/api/kb/collections', { headers: teamHeaders() }),
  },
];
