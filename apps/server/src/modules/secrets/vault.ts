import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { secretKeys, type SecretKeyRow } from '../../db/schema.ts';
import {
  decryptSecret,
  encryptSecret,
  loadOrCreateMasterKey,
  maskSecret,
  type EncryptedSecret,
} from './crypto.ts';

export type SecretVaultErrorCode =
  | 'key_missing'
  | 'key_exists'
  | 'key_invalid'
  | 'key_corrupt';

/** 保险库业务错误；路由层映射为 HTTP，网关层用 code 判断 key_missing。 */
export class SecretVaultError extends Error {
  readonly code: SecretVaultErrorCode;

  constructor(code: SecretVaultErrorCode, message: string = code) {
    super(message);
    this.name = 'SecretVaultError';
    this.code = code;
  }
}

export interface SecretKeyView {
  id: string;
  provider: string;
  label: string;
  /** 仅掩码，例如 sk-...abcd；永不返回 ciphertext/明文。 */
  masked: string;
  last4: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  version: number;
}

export interface CreateSecretInput {
  provider: string;
  label: string;
  secret: string;
}

export interface SecretVaultOptions {
  /** 主密钥文件；测试可传临时路径，生产默认 ~/.daex/master.key。 */
  masterKeyPath?: string;
  /** 可注入固定 key（测试/托管环境），跳过文件读取。 */
  masterKey?: Buffer;
  now?: () => Date;
}

/**
 * API Key 保险库。
 *
 * - 明文只在 create/rotate/resolve 的入参与返回值中出现，不落库、不落日志；
 * - 列表/详情只返回 masked/last4；
 * - 所有写操作写 activities 审计（不含密文与明文）。
 *
 * 与 ADR-0004 的差异：ADR 首选 OS keyring；本单按 TAN-9861 验收要求使用
 * ~/.daex/master.key + AES-256-GCM（headless/CI 可用），keyring 留作后续包装。
 */
export class SecretVault {
  private readonly handle: DbHandle;
  private readonly key: Buffer;
  private readonly now: () => Date;

  constructor(handle: DbHandle, options: SecretVaultOptions = {}) {
    this.handle = handle;
    this.key = options.masterKey ?? loadOrCreateMasterKey(options.masterKeyPath);
    if (this.key.length !== 32) throw new Error('MASTER_KEY_INVALID');
    this.now = options.now ?? (() => new Date());
  }

  list(provider?: string): SecretKeyView[] {
    const rows = provider
      ? this.handle.db
          .select()
          .from(secretKeys)
          .where(eq(secretKeys.provider, provider))
          .orderBy(desc(secretKeys.createdAt))
          .all()
      : this.handle.db.select().from(secretKeys).orderBy(desc(secretKeys.createdAt)).all();
    return rows.map(toView);
  }

  get(id: string): SecretKeyView {
    return toView(this.row(id));
  }

  create(input: CreateSecretInput): SecretKeyView {
    const provider = required(input.provider, 'provider', 64);
    const label = required(input.label, 'label', 80);
    const secret = validSecret(input.secret);
    const id = randomUUID();
    const encrypted = encryptSecret(secret, this.key, provider, label);
    const now = this.now().toISOString();

    try {
      this.handle.sqlite.transaction(() => {
        this.handle.db
          .insert(secretKeys)
          .values({
            id,
            provider,
            label,
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            tag: encrypted.tag,
            masked: maskSecret(secret),
            last4: secret.slice(-4),
            createdAt: now,
            updatedAt: now,
            version: 1,
          })
          .run();
        this.audit('secret.created', { id, provider, label, masked: maskSecret(secret) });
      })();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new SecretVaultError('key_exists', '同一 provider 下 label 已存在');
      }
      throw error;
    }
    return this.get(id);
  }

  rotate(id: string, secretInput: string): SecretKeyView {
    const current = this.row(id);
    const secret = validSecret(secretInput);
    const encrypted = encryptSecret(secret, this.key, current.provider, current.label);
    const now = this.now().toISOString();
    this.handle.sqlite.transaction(() => {
      this.handle.db
        .update(secretKeys)
        .set({
          ciphertext: encrypted.ciphertext,
          iv: encrypted.iv,
          tag: encrypted.tag,
          masked: maskSecret(secret),
          last4: secret.slice(-4),
          updatedAt: now,
          version: current.version + 1,
        })
        .where(eq(secretKeys.id, id))
        .run();
      this.audit('secret.rotated', {
        id,
        provider: current.provider,
        label: current.label,
        masked: maskSecret(secret),
      });
    })();
    return this.get(id);
  }

  remove(id: string): void {
    const current = this.row(id);
    this.handle.sqlite.transaction(() => {
      this.handle.db.delete(secretKeys).where(eq(secretKeys.id, id)).run();
      this.audit('secret.deleted', {
        id,
        provider: current.provider,
        label: current.label,
        masked: current.masked,
      });
    })();
  }

  /**
   * 网关内部解密入口；删除后调用返回 key_missing。
   * 返回值只能放在内存/短期请求作用域，禁止写日志或回传前端。
   */
  resolve(id: string): string {
    const row = this.row(id);
    let plaintext: string;
    try {
      plaintext = decryptSecret(
        { ciphertext: row.ciphertext, iv: row.iv, tag: row.tag },
        this.key,
        row.provider,
        row.label,
      );
    } catch {
      throw new SecretVaultError('key_corrupt', '密钥密文校验失败');
    }
    const now = this.now().toISOString();
    this.handle.db
      .update(secretKeys)
      .set({ lastUsedAt: now, updatedAt: now })
      .where(eq(secretKeys.id, id))
      .run();
    return plaintext;
  }

  /** 删除后再次读取会得到 key_missing；供网关/测试显式断言。 */
  exists(id: string): boolean {
    return this.findRow(id) !== undefined;
  }

  private row(id: string): SecretKeyRow {
    const row = this.findRow(id);
    if (!row) throw new SecretVaultError('key_missing', '密钥不存在');
    return row;
  }

  private findRow(id: string): SecretKeyRow | undefined {
    return this.handle.db
      .select()
      .from(secretKeys)
      .where(and(eq(secretKeys.id, id)))
      .get();
  }

  private audit(kind: string, metadata: Record<string, unknown>): void {
    this.handle.sqlite
      .prepare(
        `insert into activities (id, kind, actor_type, actor_id, issue_id, changes, metadata, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        kind,
        'agent',
        'secret-vault',
        null,
        '[]',
        JSON.stringify(metadata),
        this.now().toISOString(),
      );
  }
}

function toView(row: SecretKeyRow): SecretKeyView {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    masked: row.masked,
    last4: row.last4,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt ?? null,
    version: row.version,
  };
}

function required(value: string, field: string, max: number): string {
  const text = value.trim();
  if (text.length === 0 || text.length > max) {
    throw new SecretVaultError('key_invalid', `${field} 长度必须在 1..${max}`);
  }
  return text;
}

function validSecret(value: string): string {
  // 不 trim：某些 provider 的 key 可能包含空白；只拒绝空/超长。
  if (value.length < 8 || value.length > 4096) {
    throw new SecretVaultError('key_invalid', 'secret 长度必须在 8..4096');
  }
  return value;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    String((error as { code?: unknown }).code).startsWith('SQLITE_CONSTRAINT')
  );
}

export type { EncryptedSecret };
