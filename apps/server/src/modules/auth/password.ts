/** 密码哈希（Argon2id，OWASP 推荐默认参数由 @node-rs/argon2 提供）。 */

import { hash, verify } from '@node-rs/argon2';

export async function hashPassword(password: string): Promise<string> {
  return hash(password, {
    algorithm: 2, // Argon2id
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    // 损坏的 hash 按验证失败处理，不向调用方泄露细节
    return false;
  }
}