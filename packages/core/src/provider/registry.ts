import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** 模型能力标签（全项目统一）。 */
export const CAPABILITIES = ['stream', 'tools', 'vision', 'json', 'embedding'] as const;
export const AUTH_STYLES = ['bearer', 'header', 'query', 'none'] as const;

export const capabilitySchema = z.enum(CAPABILITIES);
export const authStyleSchema = z.enum(AUTH_STYLES);

export const priceSchema = z.object({
  /** 美元 / 百万输入 token */
  inputPerMTok: z.number().nonnegative(),
  /** 美元 / 百万输出 token */
  outputPerMTok: z.number().nonnegative(),
  /** 图片类按次计价（可选） */
  imagePerCall: z.number().nonnegative().optional(),
});

export const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  price: priceSchema,
  capabilities: z.array(capabilitySchema).min(1),
});

export const providerSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'provider id 只能是小写字母/数字/中划线'),
    name: z.string().min(1),
    /** custom 允许留空，由使用方启动时注入。 */
    baseUrl: z.union([z.string().url(), z.literal('')]),
    authStyle: authStyleSchema,
    authHeader: z.string().min(1).optional(),
    docsUrl: z.string().url(),
    models: z.array(modelSchema).min(1),
    rateLimit: z
      .object({
        rpm: z.number().int().positive().optional(),
        tpm: z.number().int().positive().optional(),
      })
      .optional(),
    custom: z.boolean().optional(),
  })
  .superRefine((provider, ctx) => {
    if (provider.authStyle === 'header' && !provider.authHeader?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['authHeader'],
        message: 'authStyle=header 时 authHeader 必填',
      });
    }
  });

export const catalogSchema = z.object({
  version: z.number().int().positive(),
  updatedAt: z.string().min(1),
  providers: z.array(providerSchema).min(1),
});

export type ModelCapability = (typeof CAPABILITIES)[number];
export type AuthStyle = (typeof AUTH_STYLES)[number];
export type ModelPrice = z.infer<typeof priceSchema>;
export type ProviderModel = z.infer<typeof modelSchema>;
export type ProviderDefinition = z.infer<typeof providerSchema>;
export type ProviderCatalog = z.infer<typeof catalogSchema>;

export interface LoadRegistryOptions {
  /** 替换内置 catalog（测试用）。 */
  catalog?: unknown;
  /** 远程覆盖：同 id 覆盖内置，未知 id 追加。 */
  remote?: unknown;
  /** 本地自定义 provider（数组或 {providers: []}），最后合并。 */
  custom?: unknown;
}

function assertUniqueProviderIds(providers: ProviderDefinition[], label: string): void {
  const seen = new Set<string>();
  for (const provider of providers) {
    if (seen.has(provider.id)) {
      throw new Error(`${label} 存在重复 provider id：${provider.id}`);
    }
    seen.add(provider.id);
  }
}

function normalizeProviders(input: unknown, label: string): ProviderDefinition[] {
  if (input === undefined || input === null) return [];
  const asArray = Array.isArray(input) ? input : (input as { providers?: unknown }).providers;
  const parsed = z.array(providerSchema).min(1).safeParse(asArray);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || label}: ${issue.message}`)
      .join('; ');
    throw new Error(`${label} 校验失败：${detail}`);
  }
  assertUniqueProviderIds(parsed.data, label);
  return parsed.data;
}

/** 合并时做 id 去重：后面的覆盖前面的，并保证模型 id 在 provider 内唯一。 */
function mergeProviders(base: ProviderDefinition[], overlays: ProviderDefinition[]): ProviderDefinition[] {
  const byId = new Map(base.map((provider) => [provider.id, provider]));
  for (const provider of overlays) {
    byId.set(provider.id, provider);
  }
  const merged = [...byId.values()];

  for (const provider of merged) {
    const seen = new Set<string>();
    for (const model of provider.models) {
      const key = model.id.toLowerCase();
      if (seen.has(key)) {
        throw new Error(`provider ${provider.id} 存在重复模型 id：${model.id}`);
      }
      seen.add(key);
    }
  }
  return merged;
}

function readBuiltinCatalog(): ProviderCatalog {
  const candidates = [
    new URL('./catalog.json', import.meta.url),
    new URL('../../src/provider/catalog.json', import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      const raw = JSON.parse(readFileSync(fileURLToPath(candidate), 'utf8'));
      const parsed = catalogSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`内置 catalog 校验失败：${parsed.error.issues[0]?.message ?? 'unknown'}`);
      }
      assertUniqueProviderIds(parsed.data.providers, '内置 catalog');
      return parsed.data;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('内置 catalog')) throw error;
      // 尝试下一个路径（src / dist 布局差异）
    }
  }
  throw new Error('找不到 provider catalog.json（src/provider 或 dist/provider）');
}

/** 数据驱动的 Provider 注册表：新增厂商只需要新增配置，不改代码。 */
export class ProviderRegistry {
  private readonly providers: Map<string, ProviderDefinition>;

  constructor(providers: ProviderDefinition[]) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
  }

  list(): ProviderDefinition[] {
    return [...this.providers.values()];
  }

  get(id: string): ProviderDefinition | undefined {
    return this.providers.get(id);
  }

  models(providerId: string): ProviderModel[] {
    return this.providers.get(providerId)?.models ?? [];
  }

  findModel(providerId: string, modelId: string): ProviderModel | undefined {
    return this.models(providerId).find((model) => model.id === modelId);
  }

  /** 能力反查：某能力下有哪些 (provider, model)。 */
  withCapability(capability: ModelCapability): Array<{ provider: ProviderDefinition; model: ProviderModel }> {
    const matched: Array<{ provider: ProviderDefinition; model: ProviderModel }> = [];
    for (const provider of this.providers.values()) {
      for (const model of provider.models) {
        if (model.capabilities.includes(capability)) matched.push({ provider, model });
      }
    }
    return matched;
  }
}

export function loadProviderRegistry(options: LoadRegistryOptions = {}): ProviderRegistry {
  const builtin = options.catalog
    ? catalogSchema.parse(options.catalog)
    : readBuiltinCatalog();
  assertUniqueProviderIds(builtin.providers, 'catalog');

  const remote = normalizeProviders(options.remote, 'remote catalog');
  const custom = normalizeProviders(options.custom, 'custom providers');
  const merged = mergeProviders(builtin.providers, [...remote, ...custom]);

  return new ProviderRegistry(merged);
}
