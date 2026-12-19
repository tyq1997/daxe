import type { FastifyInstance, FastifyReply } from 'fastify';
import { loadProviderRegistry, type ProviderDefinition } from '@daex/core';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { SecretVault, SecretVaultError } from '../secrets/vault.ts';
import { probeProvider, type ProbeResult } from './probe.ts';
import { ProviderSettingsStore, type ProviderSettings } from './settingsStore.ts';

/**
 * `/api/providers`：设置页的唯一数据源。
 *
 * - provider 元数据来自 `@daex/core` 注册表（与 TAN-9860 同源，避免漂移）；
 * - 密钥来自 M4-2 保险库，只返回 masked/last4；
 * - 默认标记、模型、备注与最近测试结果落在 provider_settings；
 * - 测试连接由服务端代理，浏览器不直连厂商（避免 CORS 与密钥跨域）。
 */

const GROUP_BY_PROVIDER: Record<string, '国际' | '国内' | '聚合' | '自定义'> = {
  openai: '国际',
  anthropic: '国际',
  google: '国际',
  deepseek: '国内',
  dashscope: '国内',
  zhipu: '国内',
  moonshot: '国内',
  minimax: '国内',
  coze: '国内',
  openrouter: '聚合',
  siliconflow: '聚合',
  custom: '自定义',
};

export interface ProviderKeyView {
  id: string;
  label: string;
  masked: string;
  last4: string;
  updatedAt: string;
}

export interface ProviderView {
  id: string;
  name: string;
  group: string;
  baseUrl: string;
  authStyle: string;
  authHeader?: string;
  docsUrl: string;
  defaultModel: string;
  models: Array<{ id: string; name: string }>;
  key: ProviderKeyView | null;
  settings: ProviderSettings;
}

export interface ProviderRoutesDeps {
  /** 懒初始化：只有访问 /api/providers 时才建库/读主密钥。 */
  db: () => DbHandle;
  /** 注入 vault 供单测替换。 */
  vault?: () => SecretVault;
  probe?: typeof probeProvider;
}

const TestBodySchema = z
  .object({
    key: z.string().min(1).max(4096).optional(),
    keyId: z.string().uuid().optional(),
    baseUrl: z.string().max(2048).optional(),
    model: z.string().max(200).optional(),
    timeoutMs: z.number().int().min(500).max(30_000).optional(),
  })
  .strict();

const PatchBodySchema = z
  .object({
    model: z.string().max(200).optional(),
    baseUrl: z.string().max(2048).optional(),
    note: z.string().max(200).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

function emptySettings(provider: string): ProviderSettings {
  return {
    provider,
    baseUrl: '',
    model: '',
    note: '',
    isDefault: false,
    status: 'untested',
    latencyMs: null,
    testedModel: null,
    errorMessage: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function toView(
  provider: ProviderDefinition,
  key: ProviderKeyView | null,
  settings: ProviderSettings | undefined,
): ProviderView {
  return {
    id: provider.id,
    name: provider.name,
    group: GROUP_BY_PROVIDER[provider.id] ?? '自定义',
    baseUrl: provider.baseUrl,
    authStyle: provider.authStyle,
    ...(provider.authHeader ? { authHeader: provider.authHeader } : {}),
    docsUrl: provider.docsUrl,
    defaultModel: provider.models[0]?.id ?? '',
    models: provider.models.map((model) => ({ id: model.id, name: model.name })),
    key,
    settings: settings ?? emptySettings(provider.id),
  };
}

export function registerProviderRoutes(app: FastifyInstance, deps: ProviderRoutesDeps): void {
  // 懒加载：registry 读 catalog.json，避免 import 期就依赖 core 构建产物。
  let cached: ReturnType<typeof loadProviderRegistry> | undefined;
  const registry = () => (cached ??= loadProviderRegistry());
  const probe = deps.probe ?? probeProvider;

  const settingsStore = () => new ProviderSettingsStore(deps.db());
  const vault = () => (deps.vault ? deps.vault() : new SecretVault(deps.db()));

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
        },
      });
    }
    if (error instanceof SecretVaultError) {
      return reply
        .status(404)
        .send({ error: { code: 'key_missing', message: '该 provider 还没有保存 Key' } });
    }
    throw error;
  };

  app.get('/api/providers', async () => {
    const store = settingsStore();
    const list = vault().list();
    const settings = new Map(store.list().map((item) => [item.provider, item]));
    return {
      items: registry().list().map((provider) => {
        const record = list.find((item) => item.provider === provider.id) ?? null;
        return toView(
          provider,
          record
            ? {
                id: record.id,
                label: record.label,
                masked: record.masked,
                last4: record.last4,
                updatedAt: record.updatedAt,
              }
            : null,
          settings.get(provider.id),
        );
      }),
    };
  });

  app.patch<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    try {
      const provider = registry().get(request.params.id);
      if (!provider) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'provider 不存在' } });
      }
      const patch = PatchBodySchema.parse(request.body ?? {});
      return settingsStore().upsert(provider.id, patch);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/test', async (request, reply) => {
    try {
      const provider = registry().get(request.params.id);
      if (!provider) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'provider 不存在' } });
      }
      const body = TestBodySchema.parse(request.body ?? {});

      let apiKey = body.key?.trim() ?? '';
      if (!apiKey && body.keyId) apiKey = vault().resolve(body.keyId);
      if (!apiKey) {
        const existing = vault().list(provider.id)[0];
        if (existing) apiKey = vault().resolve(existing.id);
      }
      if (!apiKey) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: '请先填写 Key 或选择一个已保存的 Key' },
        });
      }

      const result = await probe(
        { provider, apiKey, ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}), ...(body.model ? { model: body.model } : {}) },
        body.timeoutMs ? { timeoutMs: body.timeoutMs } : {},
      );

      // 把最近一次测试结果落库，刷新后仍能看到状态与延迟。
      const store = settingsStore();
      const existing = store.get(provider.id);
      store.upsert(provider.id, {
        model: body.model ?? existing?.model ?? '',
        baseUrl: body.baseUrl ?? existing?.baseUrl ?? '',
        status: result.ok ? 'ok' : 'error',
        latencyMs: result.latencyMs,
        testedModel: result.ok ? (result.model ?? null) : null,
        errorMessage: result.ok ? null : (result.error?.message ?? 'unknown'),
      });

      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const provider = request.params.id;
    const store = settingsStore();
    // 删除该 provider 下的全部密钥（保险库会写审计），再清设置。
    for (const record of vault().list(provider)) vault().remove(record.id);
    store.remove(provider);
    return reply.status(204).send();
  });
}

export type { ProbeResult };
