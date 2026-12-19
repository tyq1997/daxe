import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.ts';

export const UserSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  email: z.string().email(),
  avatarUrl: z.string().url().nullable().default(null),
  role: z.enum(['owner', 'admin', 'member', 'guest']).default('member'),
  timezone: z.string().max(64).default('Asia/Shanghai'),
  disabledAt: TimestampSchema.nullable().default(null),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type User = z.infer<typeof UserSchema>;

/** 对外暴露的用户视图：不含 email 等 PII（API 响应层用它）。 */
export const UserPublicSchema = UserSchema.pick({
  id: true,
  name: true,
  avatarUrl: true,
});
export type UserPublic = z.infer<typeof UserPublicSchema>;
