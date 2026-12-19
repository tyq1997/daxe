import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

/** 主密钥文件默认位置；可用 DAEX_MASTER_KEY_PATH 覆盖（测试/CI 用）。 */
export function defaultMasterKeyPath(): string {
  const override = process.env['DAEX_MASTER_KEY_PATH']?.trim();
  return override && override.length > 0 ? override : join(homedir(), '.daex', 'master.key');
}

/**
 * 加载或首次生成 32 字节 AES-256 主密钥。
 *
 * 安全约束：
 * - 目录 0700、文件 0600；
 * - 拒绝符号链接，避免把密钥写到攻击者指向的位置；
 * - 已存在但格式不是 64 位 hex / 长度不是 32 字节时直接失败，不静默重建（否则旧密文永久不可解）。
 */
export function loadOrCreateMasterKey(path: string = defaultMasterKeyPath()): Buffer {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenDirectory(dir);

  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('MASTER_KEY_SYMLINK');
    const raw = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('MASTER_KEY_INVALID');
    const key = Buffer.from(raw, 'hex');
    if (key.length !== 32) throw new Error('MASTER_KEY_INVALID');
    hardenFile(path);
    return key;
  }

  const key = randomBytes(32);
  try {
    writeFileSync(path, `${key.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    hardenFile(path);
    return key;
  } catch (error) {
    // 并发首次启动：另一个进程已创建，回读它而不是覆盖。
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const raw = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('MASTER_KEY_INVALID');
    hardenFile(path);
    return Buffer.from(raw, 'hex');
  }
}

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
}

/** AES-256-GCM 加密；AAD 绑定 provider+label，防止密文被跨条目挪用。 */
export function encryptSecret(
  secret: string,
  key: Buffer,
  provider: string,
  label: string,
): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(provider, label));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

/** 解密；篡改、错 key、错 AAD 都会因 GCM tag 校验失败而抛错。 */
export function decryptSecret(
  encrypted: EncryptedSecret,
  key: Buffer,
  provider: string,
  label: string,
): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
  decipher.setAAD(aad(provider, label));
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** 列表/详情只展示末四位；sk- 前缀保留给人辨认，不泄露其余字符。 */
export function maskSecret(secret: string): string {
  const tail = secret.slice(-4);
  return secret.startsWith('sk-') ? `sk-...${tail}` : `****${tail}`;
}

/**
 * 日志脱敏兜底。业务代码不应把 key 传给日志；此函数用于错误/调试文本的最后一层。
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(
      /(\b(?:api[_-]?key|token|secret|authorization)\b\s*[:=]\s*['"]?)[^\s'",}]+/gi,
      '$1***',
    );
}

/** 常量时间比较，供密钥/令牌校验使用；长度不同直接 false。 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * 目录权限：POSIX 0700；Windows 用 icacls 移除继承并只授予当前用户。
 *
 * Windows 的 ACL 加固在受限环境（CI/沙箱、icacls 不在 PATH）可能不可用：
 * - 生产（NODE_ENV=production）fail-closed，直接抛错；
 * - 开发/测试发出 `MASTER_KEY_ACL_UNVERIFIED` 警告后继续，避免单机开发无法建库。
 */
function hardenDirectory(dir: string): void {
  if (process.platform === 'win32') {
    applyWindowsAcl(dir, `${userInfo().username}:(OI)(CI)F`, 'MASTER_KEY_ACL_UNVERIFIED');
    return;
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    throw new Error('MASTER_KEY_PERMISSION_FAILED');
  }
}

/** 文件权限：POSIX 0600；Windows 用 icacls 只授予当前用户。 */
function hardenFile(path: string): void {
  if (process.platform === 'win32') {
    applyWindowsAcl(path, `${userInfo().username}:F`, 'MASTER_KEY_ACL_UNVERIFIED');
    return;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    throw new Error('MASTER_KEY_PERMISSION_FAILED');
  }
}

function applyWindowsAcl(target: string, grant: string, warnCode: string): void {
  try {
    execFileSync('icacls', [target, '/inheritance:r', '/grant:r', grant], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error('MASTER_KEY_ACL_FAILED');
    }
    // 开发/测试：不静默，但也不阻塞；调用方可通过 process.on('warning') 观测。
    process.emitWarning(
      `${warnCode}: 无法用 icacls 加固 ${target}，主密钥 ACL 未验证（仅开发环境容忍）`,
      'SecurityWarning',
    );
  }
}

function aad(provider: string, label: string): Buffer {
  return Buffer.from(`${provider}\u0000${label}`, 'utf8');
}
