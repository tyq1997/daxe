/**
 * TAN-11183：桌面设备凭据分区。
 *
 * 自动配对返回的 `deviceId` / `deviceToken` 与云端 JWT 分开存放，
 * 但仍经 `DesktopCredentialStore` 用 safeStorage 加密；读取失败时按未保存处理。
 */

export const DEVICE_ID_KEY = '__daex_device_id__';
export const DEVICE_TOKEN_KEY = '__daex_device_token__';
export const DEVICE_TEAM_KEY = '__daex_device_team__';
export const DEVICE_ORIGIN_KEY = '__daex_device_origin__';

const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 8192;

export interface DeviceCredentialRecord {
  deviceId: string;
  deviceToken: string;
  teamId?: string;
  cloudOrigin?: string;
}

export interface CredentialStoreLike {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
  setMany?(entries: Record<string, string>): void;
  deleteMany?(keys: string[]): void;
}

function validToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= MIN_TOKEN_LENGTH &&
    value.length <= MAX_TOKEN_LENGTH &&
    !/\s/.test(value)
  );
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\s/.test(value);
}

export class DesktopDeviceCredentialStore {
  private readonly store: CredentialStoreLike;

  constructor(store: CredentialStoreLike) {
    this.store = store;
  }

  load(): DeviceCredentialRecord | null {
    const deviceId = this.store.get(DEVICE_ID_KEY);
    const deviceToken = this.store.get(DEVICE_TOKEN_KEY);
    if (!validId(deviceId) || !validToken(deviceToken)) return null;
    const teamId = this.store.get(DEVICE_TEAM_KEY);
    const cloudOrigin = this.store.get(DEVICE_ORIGIN_KEY);
    return {
      deviceId,
      deviceToken,
      ...(validId(teamId) ? { teamId } : {}),
      ...(cloudOrigin && /^https?:\/\/[^\s]+$/i.test(cloudOrigin)
        ? { cloudOrigin: cloudOrigin.replace(/\/+$/, '') }
        : {}),
    };
  }

  save(record: DeviceCredentialRecord): void {
    if (!validId(record.deviceId) || !validToken(record.deviceToken)) {
      throw new Error('无效设备凭据');
    }
    const entries: Record<string, string> = {
      [DEVICE_ID_KEY]: record.deviceId,
      [DEVICE_TOKEN_KEY]: record.deviceToken,
    };
    if (validId(record.teamId)) entries[DEVICE_TEAM_KEY] = record.teamId;
    if (record.cloudOrigin && /^https?:\/\/[^\s]+$/i.test(record.cloudOrigin)) {
      entries[DEVICE_ORIGIN_KEY] = record.cloudOrigin.replace(/\/+$/, '');
    }
    if (this.store.setMany) this.store.setMany(entries);
    else for (const [key, value] of Object.entries(entries)) this.store.set(key, value);
    // 团队/来源可能从有到无：显式删除旧值，避免复用过期归属。
    if (!entries[DEVICE_TEAM_KEY]) this.store.delete(DEVICE_TEAM_KEY);
    if (!entries[DEVICE_ORIGIN_KEY]) this.store.delete(DEVICE_ORIGIN_KEY);
  }

  clear(): void {
    const keys = [DEVICE_ID_KEY, DEVICE_TOKEN_KEY, DEVICE_TEAM_KEY, DEVICE_ORIGIN_KEY];
    if (this.store.deleteMany) this.store.deleteMany(keys);
    else for (const key of keys) this.store.delete(key);
  }
}
