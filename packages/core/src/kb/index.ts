import { z } from 'zod';
import { IdSchema, TimestampSchema } from '../domain/common.ts';

/** 知识库源文件状态。`unsupported` 与 `failed` 分开：前者是格式暂不支持，后者是解析出错。 */
export const KbSourceStatusSchema = z.enum([
  'pending',
  'indexing',
  'indexed',
  'failed',
  'unsupported',
  'deleted',
]);
export type KbSourceStatus = z.infer<typeof KbSourceStatusSchema>;

export const KbCollectionSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type KbCollection = z.infer<typeof KbCollectionSchema>;

export const KbSourceSchema = z.object({
  id: IdSchema,
  collectionId: IdSchema,
  path: z.string().min(1).max(2000),
  kind: z.string().min(1).max(32),
  sizeBytes: z.number().int().min(0),
  contentHash: z.string().max(64),
  status: KbSourceStatusSchema,
  error: z.string().max(2000).nullable().default(null),
  indexedAt: TimestampSchema.nullable().default(null),
});
export type KbSource = z.infer<typeof KbSourceSchema>;

export const KbChunkSchema = z.object({
  id: IdSchema,
  documentId: IdSchema,
  ordinal: z.number().int().min(0),
  text: z.string(),
  charCount: z.number().int().min(0),
});
export type KbChunk = z.infer<typeof KbChunkSchema>;

/** 分块参数：按字符窗口 + 段落优先，overlap 用来避免答案被切在边界。 */
export const ChunkOptionsSchema = z.object({
  maxChars: z.number().int().min(100).max(8000).default(800),
  overlapChars: z.number().int().min(0).max(2000).default(80),
});
export type ChunkOptions = z.infer<typeof ChunkOptionsSchema>;

/** 搜索命中：返回分块文本与所属文档，便于上层直接拼上下文。 */
export const KbSearchHitSchema = z.object({
  documentId: IdSchema,
  chunkId: IdSchema,
  title: z.string(),
  body: z.string(),
  rank: z.number(),
});
export type KbSearchHit = z.infer<typeof KbSearchHitSchema>;

export const KbSearchResultSchema = z.object({
  query: z.string(),
  hits: z.array(KbSearchHitSchema),
  total: z.number().int().min(0),
});
export type KbSearchResult = z.infer<typeof KbSearchResultSchema>;
export * from './embedding.ts';
