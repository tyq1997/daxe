import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { SecretVaultError } from './vault.ts';
import type { SecretVault } from './vault.ts';

const CreateSchema = z
  .object({
    provider: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(80),
    secret: z.string().min(8).max(4096),
  })
  .strict();

const RotateSchema = z.object({ secret: z.string().min(8).max(4096) }).strict();

const IdSchema = z.string().uuid();

export interface SecretRoutesDeps {
  /** 懒初始化，避免 buildApp 时创建数据库/主密钥。 */
  vault: () => SecretVault;
  /**
   * TAN-11040：连接凭据的 owner_key 列表。仅过滤 `model-connection` 命名空间，
   * 旧 provider 密钥保持原有单租户可见性，避免破坏设置页。
   */
  connectionOwners?: (request: FastifyRequest) => string[] | null;
}

const CONNECTION_VAULT_PROVIDER = 'model-connection';

function ownedConnectionKey(label: string, owners: readonly string[] | null): boolean {
  if (!owners) return true;
  return owners.some((owner) => label.startsWith(`${owner}:`));
}

/** 注册 `/api/keys` 只读/写接口；所有响应都不含明文或 ciphertext。 */
export function registerSecretRoutes(app: FastifyInstance, deps: SecretRoutesDeps): void {
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof SecretVaultError) {
      if (error.code === 'key_missing') {
        return reply.status(404).send({ error: { code: 'key_missing', message: '密钥不存在' } });
      }
      if (error.code === 'key_exists') {
        return reply.status(409).send({ error: { code: 'CONFLICT', message: error.message } });
      }
      if (error.code === 'key_invalid') {
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
      }
      return reply.status(500).send({ error: { code: 'INTERNAL', message: '密钥校验失败' } });
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
        },
      });
    }
    throw error;
  };

  const ownersFor = (request: FastifyRequest): string[] | null => deps.connectionOwners?.(request) ?? null;
  const guardConnectionKey = (request: FastifyRequest, key: { provider: string; label: string }): void => {
    if (key.provider === CONNECTION_VAULT_PROVIDER && !ownedConnectionKey(key.label, ownersFor(request))) {
      throw appError('NOT_FOUND', '密钥不存在');
    }
  };

  app.post('/api/keys', async (request, reply) => {
    try {
      const input = CreateSchema.parse(request.body);
      if (input.provider === CONNECTION_VAULT_PROVIDER) {
        throw appError('VALIDATION_ERROR', '连接凭据请通过 /api/model-connections 创建');
      }
      const view = deps.vault().create(input);
      return reply.status(201).send(view);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/keys', async (request, reply) => {
    try {
      const query = z
        .object({ provider: z.string().trim().min(1).max(64).optional() })
        .parse(request.query);
      const owners = ownersFor(request);
      return deps
        .vault()
        .list(query.provider)
        .filter(
          (key) =>
            key.provider !== CONNECTION_VAULT_PROVIDER || ownedConnectionKey(key.label, owners),
        );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/keys/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const key = deps.vault().get(id);
      guardConnectionKey(request, key);
      return key;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/keys/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const body = RotateSchema.parse(request.body);
      guardConnectionKey(request, deps.vault().get(id));
      return deps.vault().rotate(id, body.secret);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/keys/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      guardConnectionKey(request, deps.vault().get(id));
      deps.vault().remove(id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

}
