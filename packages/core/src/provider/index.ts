import { z } from 'zod';
import { IdSchema, TimestampSchema } from '../domain/common.ts';

export const ProviderKindSchema = z.enum(['openai', 'anthropic', 'openai_compatible', 'local']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(120),
  kind: ProviderKindSchema,
  baseUrl: z.string().url(),
  /** 是否走公司网关；true 时客户端/worker 不直连厂商。 */
  viaGateway: z.boolean().default(true),
  enabled: z.boolean().default(true),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Provider = z.infer<typeof ProviderSchema>;

export const ModelSchema = z.object({
  id: IdSchema,
  providerId: IdSchema,
  modelKey: z.string().min(1).max(128),
  displayName: z.string().min(1).max(120),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsStreaming: z.boolean().default(true),
  supportsTools: z.boolean().default(false),
  /** 价格：整数微元 / 百万 token，避免浮点误差。 */
  inputMicroYuanPerMTok: z.number().int().min(0),
  outputMicroYuanPerMTok: z.number().int().min(0),
  enabled: z.boolean().default(true),
});
export type Model = z.infer<typeof ModelSchema>;

/**
 * API Key 只存引用与元数据，绝不存明文。
 * `vaultRef` 指向密钥保险库中的条目；`hint` 仅保留末四位供人辨认。
 */
export const ApiKeySchema = z.object({
  id: IdSchema,
  providerId: IdSchema,
  label: z.string().min(1).max(120),
  vaultRef: z.string().min(1).max(256),
  hint: z
    .string()
    .regex(/^\*{2,}[A-Za-z0-9]{2,8}$/, 'hint 必须形如 ****abcd')
    .optional(),
  enabled: z.boolean().default(true),
  createdAt: TimestampSchema,
  lastUsedAt: TimestampSchema.nullable().default(null),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const ApiKeyInputSchema = z.object({
  providerId: IdSchema,
  label: z.string().min(1).max(120),
  /** 明文只在写入时出现，服务端立即写入保险库并丢弃。 */
  secret: z.string().min(8).max(4096),
});
export type ApiKeyInput = z.infer<typeof ApiKeyInputSchema>;
