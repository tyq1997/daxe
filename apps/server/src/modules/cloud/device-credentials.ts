/**
 * TAN-11183：桌面设备凭据的受保护进程通道。
 *
 * 自动配对拿到的 `deviceId` / `deviceToken` 只能写入 Electron 主进程的
 * `DesktopCredentialStore`（safeStorage 加密），不落明文、不进日志。
 * 内置 server 通过 IPC 按 `load` / `save` / `clear` 读写。
 */

import { randomUUID } from 'node:crypto';

export interface DeviceCredentialRecord {
  deviceId: string;
  deviceToken: string;
  teamId?: string;
  cloudOrigin?: string;
}

export interface DeviceCredentialBridge {
  load(): Promise<DeviceCredentialRecord | null>;
  save(record: DeviceCredentialRecord): Promise<void>;
  clear(): Promise<void>;
}

const DEFAULT_BRIDGE_TIMEOUT_MS = 5_000;
const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 8192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function validOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function normalizeDeviceCredential(value: unknown): DeviceCredentialRecord | null {
  if (!isRecord(value)) return null;
  const deviceId = value['deviceId'];
  const deviceToken = value['deviceToken'];
  if (!validId(deviceId) || !validToken(deviceToken)) return null;
  const teamId = value['teamId'];
  const cloudOrigin = value['cloudOrigin'];
  if (teamId !== undefined && !validId(teamId)) return null;
  if (cloudOrigin !== undefined && !validOrigin(cloudOrigin)) return null;
  return {
    deviceId,
    deviceToken,
    ...(teamId ? { teamId } : {}),
    ...(cloudOrigin ? { cloudOrigin: cloudOrigin.replace(/\/+$/, '') } : {}),
  };
}

/** 测试/无 Electron 父进程时使用；不会落盘。 */
export class MemoryDeviceCredentialBridge implements DeviceCredentialBridge {
  record: DeviceCredentialRecord | null = null;
  saves = 0;
  clears = 0;

  async load(): Promise<DeviceCredentialRecord | null> {
    return this.record ? { ...this.record } : null;
  }

  async save(record: DeviceCredentialRecord): Promise<void> {
    const normalized = normalizeDeviceCredential(record);
    if (!normalized) throw new Error('INVALID_DEVICE_CREDENTIAL');
    this.record = normalized;
    this.saves += 1;
  }

  async clear(): Promise<void> {
    this.record = null;
    this.clears += 1;
  }
}

interface PendingRequest {
  op: 'load' | 'save' | 'clear';
  resolve(value: DeviceCredentialRecord | null): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** 内置 server → Electron 主进程；错误只回错误码，不回显任何 token。 */
export class ProcessDeviceCredentialBridge implements DeviceCredentialBridge {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly timeoutMs: number;
  private listening = false;

  constructor(timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS) {
    this.timeoutMs = Math.max(1_000, timeoutMs);
  }

  load(): Promise<DeviceCredentialRecord | null> {
    return this.request('load');
  }

  async save(record: DeviceCredentialRecord): Promise<void> {
    const normalized = normalizeDeviceCredential(record);
    if (!normalized) throw new Error('INVALID_DEVICE_CREDENTIAL');
    await this.request('save', normalized);
  }

  async clear(): Promise<void> {
    await this.request('clear');
  }

  private ensureListening(): void {
    if (this.listening) return;
    if (typeof process.send !== 'function' || typeof process.on !== 'function') {
      throw new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE');
    }
    process.on('message', this.onMessage);
    this.listening = true;
  }

  private readonly onMessage = (message: unknown): void => {
    if (!isRecord(message) || message['type'] !== 'daex:device-credential-result') return;
    const id = message['id'];
    if (typeof id !== 'string') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message['ok'] !== true) {
      pending.reject(new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE'));
      return;
    }
    if (pending.op === 'load') {
      pending.resolve(normalizeDeviceCredential(message['credential']));
      return;
    }
    pending.resolve(null);
  };

  private request(
    op: 'load' | 'save' | 'clear',
    credential?: DeviceCredentialRecord,
  ): Promise<DeviceCredentialRecord | null> {
    try {
      this.ensureListening();
    } catch (error) {
      return Promise.reject(error);
    }
    if (typeof process.send !== 'function' || process.connected === false) {
      return Promise.reject(new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE'));
    }
    const id = randomUUID();
    return new Promise<DeviceCredentialRecord | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE'));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { op, resolve, reject, timer });
      try {
        process.send!(
          {
            type: 'daex:device-credential',
            id,
            op,
            ...(credential ? { credential } : {}),
          },
          (error) => {
            if (!error) return;
            const current = this.pending.get(id);
            if (!current) return;
            this.pending.delete(id);
            clearTimeout(current.timer);
            current.reject(new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE'));
          },
        );
      } catch {
        const current = this.pending.get(id);
        if (current) {
          this.pending.delete(id);
          clearTimeout(current.timer);
        }
        reject(new Error('DEVICE_CREDENTIAL_STORE_UNAVAILABLE'));
      }
    });
  }
}

/** 桌面子进程使用 IPC；独立 server 退化到内存，避免把凭据写到错误位置。 */
export function defaultDeviceCredentialBridge(): DeviceCredentialBridge {
  return typeof process.send === 'function' && process.connected !== false
    ? new ProcessDeviceCredentialBridge()
    : new MemoryDeviceCredentialBridge();
}
