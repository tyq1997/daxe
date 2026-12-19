import { z } from 'zod';

/** 通用标识：Daex 不强制 UUID（允许 TAN-123、agent-01 这类可读 id）。 */
export const IdSchema = z.string().min(1).max(128);
export type Id = z.infer<typeof IdSchema>;

/** ISO-8601 时间戳（含时区），DB 与 API 统一用它，避免本地时区歧义。 */
export const TimestampSchema = z.string().datetime({ offset: true });
export type Timestamp = z.infer<typeof TimestampSchema>;

export const SlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug 只能是小写字母、数字与连字符');
export type Slug = z.infer<typeof SlugSchema>;

/** 多行富文本：先用纯文本 + 长度约束，Markdown 渲染在展示层做。 */
export const RichTextSchema = z.string().max(100_000);

export const PaginationSchema = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type Pagination = z.infer<typeof PaginationSchema>;

export const PageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});
export type PageInfo = z.infer<typeof PageInfoSchema>;
