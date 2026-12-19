import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface CredentialCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): string;
  decryptString(value: string): string;
}

interface StoredFile {
  version: 1;
  credentials: Record<string, string>;
}

const KEY_PATTERN = /^mcp:[A-Za-z0-9_-]{1,128}$/;

/** OS 安全存储中的 MCP 凭据仓库；磁盘文件只保存加密后的 base64。 */
export class DesktopCredentialStore {
  private readonly filePath: string;
  private readonly crypto: CredentialCrypto;

  constructor(filePath: string, crypto: CredentialCrypto) {
    this.filePath = filePath;
    this.crypto = crypto;
  }

  get(connectionId: string): string | null {
    const key = credentialKey(connectionId);
    const value = this.read().credentials[key];
    if (!value) return null;
    try {
      return this.crypto.decryptString(value);
    } catch {
      // 系统密钥变化或文件损坏时按未保存处理，调用方可重新签发。
      this.delete(connectionId);
      return null;
    }
  }

  set(connectionId: string, token: string): void {
    const key = credentialKey(connectionId);
    if (!token.trim()) throw new Error('凭据不能为空');
    this.assertEncryption();
    const file = this.read();
    file.credentials[key] = this.crypto.encryptString(token);
    this.write(file);
  }

  /** 一次原子写入多条凭据（云端双令牌 + 过期时间必须同进同退）。 */
  setMany(entries: Record<string, string>): void {
    const keys = Object.entries(entries);
    if (keys.length === 0) return;
    this.assertEncryption();
    const file = this.read();
    for (const [connectionId, token] of keys) {
      if (typeof token !== 'string' || !token.trim()) throw new Error('凭据不能为空');
      file.credentials[credentialKey(connectionId)] = this.crypto.encryptString(token);
    }
    this.write(file);
  }

  delete(connectionId: string): void {
    const key = credentialKey(connectionId);
    const file = this.read();
    if (!file.credentials[key]) return;
    delete file.credentials[key];
    this.write(file);
  }

  /** 一次原子删除多条凭据；不存在的 key 忽略。 */
  deleteMany(connectionIds: string[]): void {
    const keys = connectionIds.map((id) => credentialKey(id));
    const file = this.read();
    let changed = false;
    for (const key of keys) {
      if (!file.credentials[key]) continue;
      delete file.credentials[key];
      changed = true;
    }
    if (changed) this.write(file);
  }

  private assertEncryption(): void {
    if (!this.crypto.isEncryptionAvailable()) {
      throw new Error('系统安全存储不可用，未保存凭据');
    }
  }

  private read(): StoredFile {
    if (!existsSync(this.filePath)) return { version: 1, credentials: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredFile>;
      const credentials =
        parsed.version === 1 && parsed.credentials && typeof parsed.credentials === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.credentials).filter(
                ([key, value]) =>
                  KEY_PATTERN.test(key) && typeof value === 'string' && value.length > 0,
              ),
            )
          : {};
      return { version: 1, credentials };
    } catch {
      return { version: 1, credentials: {} };
    }
  }

  private write(file: StoredFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, this.filePath);
  }
}

export function credentialKey(connectionId: string): string {
  const id = connectionId.trim();
  if (!KEY_PATTERN.test(`mcp:${id}`)) throw new Error('无效的 MCP 连接 ID');
  return `mcp:${id}`;
}
