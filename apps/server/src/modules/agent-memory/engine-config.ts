import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { maskSecret } from '../secrets/crypto.ts';
import type { SecretVault } from '../secrets/vault.ts';
import { DEFAULT_DERIVER_BATCH_THRESHOLD, DEFAULT_DERIVER_COOLDOWN_MS } from './deriver.ts';

/** TAN-11226：Daxe 记忆后端模式。builtin 为默认的 SQLite 混合引擎，honcho 为可选外置服务。 */
export type MemoryEngineMode = 'builtin' | 'honcho';

export interface MemoryEngineSecretView {
  configured: boolean;
  masked: string | null;
  source: 'config' | 'env' | null;
}

export interface MemoryEngineConfigView {
  backend: MemoryEngineMode;
  stored: boolean;
  embedding: { baseUrl: string; model: string; apiKey: MemoryEngineSecretView };
  deriver: {
    enabled: boolean;
    batchThreshold: number;
    cooldownMs: number;
    baseUrl: string;
    model: string;
    apiKey: MemoryEngineSecretView;
  };
  honcho: { baseUrl: string; workspacePrefix: string; apiKey: MemoryEngineSecretView };
  updatedAt: string | null;
}

export interface MemoryEngineConfigPatch {
  backend?: MemoryEngineMode;
  embedding?: { baseUrl?: string; model?: string; apiKey?: string | null };
  deriver?: {
    enabled?: boolean;
    batchThreshold?: number;
    cooldownMs?: number;
    baseUrl?: string;
    model?: string;
    apiKey?: string | null;
  };
  honcho?: { baseUrl?: string; workspacePrefix?: string; apiKey?: string | null };
}

/** 持久化在 memory_engine_config 单行里的配置；apiKeyId 指向 SecretVault，不存明文。 */
export interface StoredMemoryEngineConfig {
  backend: MemoryEngineMode;
  embedding: { baseUrl: string; model: string; apiKeyId: string | null };
  deriver: {
    enabled: boolean;
    batchThreshold: number;
    cooldownMs: number;
    baseUrl: string;
    model: string;
    apiKeyId: string | null;
  };
  honcho: { baseUrl: string; workspacePrefix: string; apiKeyId: string | null };
  updatedAt: string;
}

/** 运行时解析后的配置（含解密后的密钥，只可留在内存，不可写日志/回传前端）。 */
export interface ResolvedMemoryEngineConfig {
  backend: MemoryEngineMode;
  stored: boolean;
  embedding: { baseUrl: string; model: string; apiKey?: string };
  deriver: {
    enabled: boolean;
    batchThreshold: number;
    cooldownMs: number;
    baseUrl: string;
    model: string;
    apiKey?: string;
  };
  honcho: { baseUrl: string; workspacePrefix: string; apiKey?: string; timeoutMs: number };
}

interface ConfigRow {
  backend: string;
  embedding_base_url: string;
  embedding_model: string;
  embedding_api_key_id: string | null;
  deriver_enabled: number;
  deriver_base_url: string;
  deriver_model: string;
  deriver_api_key_id: string | null;
  deriver_batch_threshold: number;
  deriver_cooldown_ms: number;
  honcho_base_url: string;
  honcho_workspace_prefix: string;
  honcho_api_key_id: string | null;
  updated_at: string;
}

const SECRET_PROVIDER = 'memory-engine';

function pickEnv(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return '';
}

function positiveInt(raw: string | undefined): number | undefined {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function envEmbedding(env: NodeJS.ProcessEnv) {
  return {
    baseUrl: pickEnv(env, 'DAEX_MEMORY_EMBEDDING_BASE_URL', 'DAEX_EMBEDDING_BASE_URL'),
    model: pickEnv(env, 'DAEX_MEMORY_EMBEDDING_MODEL', 'DAEX_EMBEDDING_MODEL'),
    apiKey: pickEnv(env, 'DAEX_MEMORY_EMBEDDING_API_KEY', 'DAEX_EMBEDDING_API_KEY'),
  };
}

function envDeriver(env: NodeJS.ProcessEnv) {
  return {
    enabled: !['0', 'false', 'off', 'no'].includes(pickEnv(env, 'DAEX_MEMORY_DERIVER_ENABLED').toLowerCase()),
    baseUrl: pickEnv(
      env,
      'DAEX_MEMORY_DERIVER_BASE_URL',
      'DAEX_MEMORY_AI_BASE_URL',
      'DAEX_MEMORY_EMBEDDING_BASE_URL',
      'DAEX_EMBEDDING_BASE_URL',
    ),
    model: pickEnv(env, 'DAEX_MEMORY_DERIVER_MODEL', 'DAEX_MEMORY_AI_MODEL', 'DAEX_MEMORY_FAST_MODEL'),
    apiKey: pickEnv(
      env,
      'DAEX_MEMORY_DERIVER_API_KEY',
      'DAEX_MEMORY_AI_API_KEY',
      'DAEX_MEMORY_EMBEDDING_API_KEY',
      'DAEX_EMBEDDING_API_KEY',
    ),
    batchThreshold: positiveInt(env['DAEX_MEMORY_DERIVER_BATCH_THRESHOLD']) ?? DEFAULT_DERIVER_BATCH_THRESHOLD,
    cooldownMs: positiveInt(env['DAEX_MEMORY_DERIVER_COOLDOWN_MS']) ?? DEFAULT_DERIVER_COOLDOWN_MS,
  };
}

function envHoncho(env: NodeJS.ProcessEnv) {
  return {
    baseUrl: pickEnv(env, 'DAEX_HONCHO_BASE_URL') || 'https://api.honcho.dev',
    workspacePrefix: pickEnv(env, 'DAEX_HONCHO_WORKSPACE_PREFIX') || 'daxe',
    apiKey: pickEnv(env, 'DAEX_HONCHO_API_KEY'),
  };
}

function envHonchoTimeoutMs(env: NodeJS.ProcessEnv): number {
  const value = Number(env['DAEX_HONCHO_TIMEOUT_MS']);
  return Number.isFinite(value) && value >= 100 && value <= 30_000 ? Math.trunc(value) : 4500;
}

function rowToStored(row: ConfigRow): StoredMemoryEngineConfig {
  return {
    backend: row.backend === 'honcho' ? 'honcho' : 'builtin',
    embedding: {
      baseUrl: row.embedding_base_url ?? '',
      model: row.embedding_model ?? '',
      apiKeyId: row.embedding_api_key_id ?? null,
    },
    deriver: {
      enabled: row.deriver_enabled !== 0,
      batchThreshold: Number(row.deriver_batch_threshold) || DEFAULT_DERIVER_BATCH_THRESHOLD,
      cooldownMs: Number.isFinite(row.deriver_cooldown_ms) ? row.deriver_cooldown_ms : DEFAULT_DERIVER_COOLDOWN_MS,
      baseUrl: row.deriver_base_url ?? '',
      model: row.deriver_model ?? '',
      apiKeyId: row.deriver_api_key_id ?? null,
    },
    honcho: {
      baseUrl: row.honcho_base_url ?? '',
      workspacePrefix: row.honcho_workspace_prefix || 'daxe',
      apiKeyId: row.honcho_api_key_id ?? null,
    },
    updatedAt: row.updated_at,
  };
}

/**
 * 默认 builtin。历史上只配置了 DAEX_HONCHO_* 环境变量的安装继续走 Honcho（显式选择），
 * 一旦用户通过设置页保存过配置，则以持久化配置为准（迁移切回 builtin 后不会被旧 env 拉回）。
 */
export function effectiveEngineMode(
  stored: StoredMemoryEngineConfig | undefined,
  env: NodeJS.ProcessEnv,
): MemoryEngineMode {
  if (stored) return stored.backend;
  const explicit = (env['DAEX_MEMORY_ENGINE'] ?? env['DAEX_MEMORY_BACKEND'] ?? '').trim().toLowerCase();
  if (explicit === 'builtin' || explicit === 'sqlite' || explicit === 'sqlite-fts5') return 'builtin';
  if (explicit === 'honcho') return 'honcho';
  if (fetchModeFromEnvOnly(env)) return 'honcho';
  return 'builtin';
}

function fetchModeFromEnvOnly(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env['DAEX_HONCHO_BASE_URL']?.trim() || env['DAEX_HONCHO_API_KEY']?.trim());
}

export class MemoryEngineConfigStore {
  private readonly db: () => DbHandle;
  private readonly env: NodeJS.ProcessEnv;
  private readonly vault?: () => SecretVault | undefined;
  private readonly now: () => Date;

  constructor(options: {
    db: () => DbHandle;
    env: NodeJS.ProcessEnv;
    vault?: () => SecretVault | undefined;
    now?: () => Date;
  }) {
    this.db = options.db;
    this.env = options.env;
    this.vault = options.vault;
    this.now = options.now ?? (() => new Date());
  }

  readStored(): StoredMemoryEngineConfig | undefined {
    let row: ConfigRow | undefined;
    try {
      row = this.db()
        .sqlite.prepare('SELECT * FROM memory_engine_config WHERE id = 1')
        .get() as ConfigRow | undefined;
    } catch (error) {
      if (/no such table/i.test(String(error))) return undefined;
      throw error;
    }
    return row ? rowToStored(row) : undefined;
  }

  effectiveMode(): MemoryEngineMode {
    return effectiveEngineMode(this.readStored(), this.env);
  }

  /**
   * 解析运行时配置。任何缺失/损坏的 SecretVault 引用都按“未配置该密钥”降级，
   * 不让设置页或后台记忆业务因密钥保险库暂时不可用而整体报错。
   */
  resolve(): ResolvedMemoryEngineConfig {
    const stored = this.readStored();
    const envEmb = envEmbedding(this.env);
    const envDer = envDeriver(this.env);
    const envHon = envHoncho(this.env);
    const backend = effectiveEngineMode(stored, this.env);

    const secret = (id: string | null | undefined): string | undefined => {
      if (!id) return undefined;
      try {
        return this.vault?.()?.resolve(id);
      } catch {
        return undefined;
      }
    };

    const embeddingApiKey = secret(stored?.embedding.apiKeyId) || envEmb.apiKey;
    const embedding = {
      baseUrl: stored?.embedding.baseUrl || envEmb.baseUrl,
      model: stored?.embedding.model || envEmb.model,
      ...(embeddingApiKey ? { apiKey: embeddingApiKey } : {}),
    };

    const deriverBaseUrl =
      stored?.deriver.baseUrl || envDer.baseUrl || embedding.baseUrl;
    const deriverModel = stored?.deriver.model || envDer.model;
    const deriverApiKey =
      secret(stored?.deriver.apiKeyId) || envDer.apiKey || embedding.apiKey;
    const deriver = {
      enabled: stored ? stored.deriver.enabled : envDer.enabled,
      batchThreshold: stored?.deriver.batchThreshold ?? envDer.batchThreshold,
      cooldownMs: stored?.deriver.cooldownMs ?? envDer.cooldownMs,
      baseUrl: deriverBaseUrl,
      model: deriverModel,
      ...(deriverApiKey ? { apiKey: deriverApiKey } : {}),
    };

    const honchoApiKey = secret(stored?.honcho.apiKeyId) || envHon.apiKey;
    const honcho = {
      baseUrl: stored?.honcho.baseUrl || envHon.baseUrl,
      workspacePrefix: stored?.honcho.workspacePrefix || envHon.workspacePrefix,
      ...(honchoApiKey ? { apiKey: honchoApiKey } : {}),
      timeoutMs: envHonchoTimeoutMs(this.env),
    };

    return {
      backend,
      stored: Boolean(stored),
      embedding,
      deriver,
      honcho,
    };
  }

  view(): MemoryEngineConfigView {
    const stored = this.readStored();
    const envEmb = envEmbedding(this.env);
    const envDer = envDeriver(this.env);
    const envHon = envHoncho(this.env);
    const envDeriverModel = pickEnv(
      this.env,
      'DAEX_MEMORY_DERIVER_MODEL',
      'DAEX_MEMORY_AI_MODEL',
      'DAEX_MEMORY_FAST_MODEL',
    );
    const secretView = (
      id: string | null | undefined,
      envValue: string,
    ): MemoryEngineSecretView => {
      if (id) {
        try {
          const view = this.vault?.()?.get(id);
          if (view) return { configured: true, masked: view.masked, source: 'config' };
        } catch {
          // 密钥已被删除或保险库不可用；继续尝试 env 兜底。
        }
      }
      if (envValue) return { configured: true, masked: maskSecret(envValue), source: 'env' };
      return { configured: false, masked: null, source: null };
    };
    return {
      backend: effectiveEngineMode(stored, this.env),
      stored: Boolean(stored),
      embedding: {
        baseUrl: stored?.embedding.baseUrl || envEmb.baseUrl,
        model: stored?.embedding.model || envEmb.model,
        apiKey: secretView(stored?.embedding.apiKeyId, envEmb.apiKey),
      },
      deriver: {
        enabled: stored ? stored.deriver.enabled : envDer.enabled,
        batchThreshold: stored?.deriver.batchThreshold ?? envDer.batchThreshold,
        cooldownMs: stored?.deriver.cooldownMs ?? envDer.cooldownMs,
        baseUrl: stored?.deriver.baseUrl || envDer.baseUrl,
        model: stored?.deriver.model || envDeriverModel,
        apiKey: secretView(stored?.deriver.apiKeyId, envDer.apiKey),
      },
      honcho: {
        baseUrl: stored?.honcho.baseUrl || envHon.baseUrl,
        workspacePrefix: stored?.honcho.workspacePrefix || envHon.workspacePrefix,
        apiKey: secretView(stored?.honcho.apiKeyId, envHon.apiKey),
      },
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  /** 保存设置页提交的配置并立即落库，下一次记忆调用即生效。 */
  update(patch: MemoryEngineConfigPatch): MemoryEngineConfigView {
    const now = this.now().toISOString();
    const stored = this.readStored();
    // 首次保存时把当前（可能是 env 显式选择的）有效模式固化，避免保存 Embedding 时意外改变模式。
    const base: StoredMemoryEngineConfig = stored ?? {
      backend: effectiveEngineMode(undefined, this.env),
      embedding: { baseUrl: '', model: '', apiKeyId: null },
      deriver: {
        enabled: envDeriver(this.env).enabled,
        batchThreshold: envDeriver(this.env).batchThreshold,
        cooldownMs: envDeriver(this.env).cooldownMs,
        baseUrl: '',
        model: '',
        apiKeyId: null,
      },
      honcho: { baseUrl: '', workspacePrefix: 'daxe', apiKeyId: null },
      updatedAt: now,
    };
    const next: StoredMemoryEngineConfig = {
      backend: patch.backend ?? base.backend,
      embedding: {
        baseUrl: patch.embedding?.baseUrl ?? base.embedding.baseUrl,
        model: patch.embedding?.model ?? base.embedding.model,
        apiKeyId: this.nextSecretId(
          'embedding',
          patch.embedding?.apiKey,
          base.embedding.apiKeyId,
        ),
      },
      deriver: {
        enabled: patch.deriver?.enabled ?? base.deriver.enabled,
        batchThreshold: patch.deriver?.batchThreshold ?? base.deriver.batchThreshold,
        cooldownMs: patch.deriver?.cooldownMs ?? base.deriver.cooldownMs,
        baseUrl: patch.deriver?.baseUrl ?? base.deriver.baseUrl,
        model: patch.deriver?.model ?? base.deriver.model,
        apiKeyId: this.nextSecretId('deriver', patch.deriver?.apiKey, base.deriver.apiKeyId),
      },
      honcho: {
        baseUrl: patch.honcho?.baseUrl ?? base.honcho.baseUrl,
        workspacePrefix: patch.honcho?.workspacePrefix ?? base.honcho.workspacePrefix,
        apiKeyId: this.nextSecretId('honcho', patch.honcho?.apiKey, base.honcho.apiKeyId),
      },
      updatedAt: now,
    };
    this.db()
      .sqlite.prepare(
        `INSERT INTO memory_engine_config (
           id, backend, embedding_base_url, embedding_model, embedding_api_key_id,
           deriver_enabled, deriver_base_url, deriver_model, deriver_api_key_id,
           deriver_batch_threshold, deriver_cooldown_ms,
           honcho_base_url, honcho_workspace_prefix, honcho_api_key_id, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           backend = excluded.backend,
           embedding_base_url = excluded.embedding_base_url,
           embedding_model = excluded.embedding_model,
           embedding_api_key_id = excluded.embedding_api_key_id,
           deriver_enabled = excluded.deriver_enabled,
           deriver_base_url = excluded.deriver_base_url,
           deriver_model = excluded.deriver_model,
           deriver_api_key_id = excluded.deriver_api_key_id,
           deriver_batch_threshold = excluded.deriver_batch_threshold,
           deriver_cooldown_ms = excluded.deriver_cooldown_ms,
           honcho_base_url = excluded.honcho_base_url,
           honcho_workspace_prefix = excluded.honcho_workspace_prefix,
           honcho_api_key_id = excluded.honcho_api_key_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.backend,
        next.embedding.baseUrl,
        next.embedding.model,
        next.embedding.apiKeyId,
        next.deriver.enabled ? 1 : 0,
        next.deriver.baseUrl,
        next.deriver.model,
        next.deriver.apiKeyId,
        next.deriver.batchThreshold,
        next.deriver.cooldownMs,
        next.honcho.baseUrl,
        next.honcho.workspacePrefix,
        next.honcho.apiKeyId,
        next.updatedAt,
      );
    return this.view();
  }

  private vaultOrThrow(): SecretVault {
    const vault = this.vault?.();
    if (!vault) {
      throw appError('VALIDATION_ERROR', '密钥保险库不可用，无法保存记忆引擎 API Key');
    }
    return vault;
  }

  /** undefined=保持；null/''=清除；非空=写入保险库（复用同 label，避免明文入库）。 */
  private nextSecretId(
    label: 'embedding' | 'deriver' | 'honcho',
    input: string | null | undefined,
    currentId: string | null,
  ): string | null {
    if (input === undefined) return currentId;
    const value = (input ?? '').trim();
    if (!value) {
      if (currentId) {
        try {
          this.vault?.()?.remove(currentId);
        } catch {
          // 密钥已被移除：清除引用即可。
        }
      }
      return null;
    }
    const vault = this.vaultOrThrow();
    const existing = vault.list(SECRET_PROVIDER).find((item) => item.label === label);
    if (existing) return vault.rotate(existing.id, value).id;
    if (currentId) {
      try {
        return vault.rotate(currentId, value).id;
      } catch {
        // 原引用失效时走新建。
      }
    }
    return vault.create({ provider: SECRET_PROVIDER, label, secret: value }).id;
  }
}
