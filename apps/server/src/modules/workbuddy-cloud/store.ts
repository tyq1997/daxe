import { randomUUID } from 'node:crypto';
import { SecretVaultError } from '../secrets/vault.ts';
import type { SecretVault } from '../secrets/vault.ts';
import {
  type CloudCredentialStore,
  type CloudOAuthState,
  type CloudOAuthStateStore,
  type WorkBuddyCloudCredentialRecord,
} from './contracts.ts';

/** OAuth state 只保存短时绑定；跨进程部署可注入共享实现，接口保持不变。 */
export class MemoryOAuthStateStore implements CloudOAuthStateStore {
  private readonly states = new Map<string, CloudOAuthState>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  save(state: CloudOAuthState): void {
    if (this.now() >= state.expiresAt) return;
    this.states.set(state.state, { ...state });
  }

  consume(state: string): CloudOAuthState | null {
    const found = this.states.get(state);
    this.states.delete(state);
    return found ? { ...found } : null;
  }
}

const PROVIDER = 'workbuddy-cloud-oauth';

/** 保险库条目名只用内部标识；用户标签另存于凭据记录，避免 80 字标签上限。 */
function internalVaultLabel(): string {
  return `workbuddy-cloud:${randomUUID()}`;
}

/** token/client_secret 只以 AES-256-GCM 密文落在 SecretVault；对外只暴露引用。 */
export class VaultCloudCredentialStore implements CloudCredentialStore {
  private readonly vault: Pick<SecretVault, 'create' | 'get' | 'rotate' | 'resolve' | 'remove'>;

  constructor(vault: Pick<SecretVault, 'create' | 'get' | 'rotate' | 'resolve' | 'remove'>) {
    this.vault = vault;
  }

  create(label: string): string {
    const record: WorkBuddyCloudCredentialRecord = { status: 'pending', label: label.trim() };
    return this.vault.create({
      provider: PROVIDER,
      label: internalVaultLabel(),
      secret: JSON.stringify(record),
    }).id;
  }

  read(accountRef: string): WorkBuddyCloudCredentialRecord | null {
    try {
      this.vault.get(accountRef);
      const parsed = JSON.parse(this.vault.resolve(accountRef)) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as WorkBuddyCloudCredentialRecord;
    } catch {
      return null;
    }
  }

  write(accountRef: string, record: WorkBuddyCloudCredentialRecord): void {
    const secret = JSON.stringify(record);
    let exists = true;
    try {
      this.vault.get(accountRef);
    } catch (error) {
      if (!(error instanceof SecretVaultError && error.code === 'key_missing')) throw error;
      exists = false;
    }
    if (exists) {
      // 已有引用必须原地轮换；rotate 失败要直接抛出，不能静默新建第二个引用。
      this.vault.rotate(accountRef, secret);
      return;
    }
    this.vault.create({ provider: PROVIDER, label: internalVaultLabel(), secret });
  }

  delete(accountRef: string): void {
    try {
      this.vault.remove(accountRef);
    } catch {
      // 幂等撤销：引用不存在时视为已撤销。
    }
  }
}
