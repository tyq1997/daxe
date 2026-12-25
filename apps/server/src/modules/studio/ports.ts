import { createServer, connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_LOCAL_HOST = '127.0.0.1';

/** 探测本机端口是否可绑定监听（绑定后立即释放）。 */
export function isPortAvailable(port: number, host: string = DEFAULT_LOCAL_HOST): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen({ host, port, exclusive: true });
  });
}

/** 向操作系统申请一个临时空闲端口并立即释放，返回端口号。 */
export function probeEphemeralPort(host: string = DEFAULT_LOCAL_HOST): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('无法解析系统分配的临时端口')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    server.listen({ host, port: 0, exclusive: true });
  });
}

export interface AllocatePortOptions {
  /** 优先尝试的端口（例如 `.daxe/project.yaml` 中配置的端口）。 */
  preferredPort?: number;
  /** 可选限定端口区间 `[min, max]`（含端点）。 */
  range?: readonly [number, number];
  /** 绑定主机，默认 `127.0.0.1`。 */
  host?: string;
  /** 额外排除的端口集合。 */
  exclude?: ReadonlySet<number>;
}

/**
 * 进程内安全端口分配器：
 * - 在子进程真正完成 `listen()` 前先于内存中保留端口号，防止并发启动多个会话时分配撞车；
 * - 优先满足 `preferredPort`，不可用时按区间或系统临时端口自动分配。
 */
export class PortAllocator {
  private readonly reserved = new Set<number>();
  private readonly host: string;
  private rangeCursor = 0;

  constructor(host: string = DEFAULT_LOCAL_HOST) {
    this.host = host;
  }

  async allocate(options: AllocatePortOptions = {}): Promise<number> {
    const host = options.host ?? this.host;
    const isBlocked = (port: number): boolean =>
      this.reserved.has(port) || options.exclude?.has(port) === true;

    if (
      options.preferredPort !== undefined &&
      Number.isInteger(options.preferredPort) &&
      options.preferredPort >= 1 &&
      options.preferredPort <= 65535 &&
      !isBlocked(options.preferredPort)
    ) {
      this.reserved.add(options.preferredPort);
      const ok = await isPortAvailable(options.preferredPort, host);
      if (ok) return options.preferredPort;
      this.reserved.delete(options.preferredPort);
    }

    if (options.range) {
      const [min, max] = options.range;
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65535 || min > max) {
        throw new Error(`非法端口范围：[${min}, ${max}]`);
      }
      const span = max - min + 1;
      for (let offset = 0; offset < span; offset++) {
        const candidate = min + ((this.rangeCursor + offset) % span);
        if (isBlocked(candidate)) continue;
        this.reserved.add(candidate);
        const ok = await isPortAvailable(candidate, host);
        if (ok) {
          this.rangeCursor = (candidate - min + 1) % span;
          return candidate;
        }
        this.reserved.delete(candidate);
      }
      throw new Error(`端口范围 ${min}-${max} 内没有可用空闲端口`);
    }

    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = await probeEphemeralPort(host);
      if (isBlocked(candidate)) continue;
      this.reserved.add(candidate);
      const ok = await isPortAvailable(candidate, host);
      if (ok) return candidate;
      this.reserved.delete(candidate);
    }
    throw new Error('连续尝试分配空闲端口失败');
  }

  reserve(port: number): void {
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      this.reserved.add(port);
    }
  }

  release(port: number | null | undefined): void {
    if (typeof port === 'number') {
      this.reserved.delete(port);
    }
  }

  isReserved(port: number): boolean {
    return this.reserved.has(port);
  }

  reservedPorts(): number[] {
    return [...this.reserved].sort((a, b) => a - b);
  }
}

/** 探测 TCP 端口是否已接受连接。 */
export function canConnectPort(
  port: number,
  host: string = DEFAULT_LOCAL_HOST,
  timeoutMs = 300,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export interface WaitForPortOptions {
  host?: string;
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  /** 可选提前中止检查（例如子进程已异常退出时立即返回失败，不必苦等超时）。 */
  checkAbort?: () => Error | null;
}

/** 等待本地服务在指定端口就绪。 */
export async function waitForPortListening(
  port: number,
  options: WaitForPortOptions = {},
): Promise<void> {
  const host = options.host ?? DEFAULT_LOCAL_HOST;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 80;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (options.signal?.aborted) {
      throw new Error('等待服务端口就绪已取消');
    }
    const abortErr = options.checkAbort?.();
    if (abortErr) throw abortErr;

    if (await canConnectPort(port, host, Math.min(300, intervalMs * 3))) {
      return;
    }
    await delay(intervalMs);
  }
  throw new Error(`等待服务监听 ${host}:${port} 超时（${timeoutMs}ms）`);
}

/** 等待指定端口彻底释放（不可连接且可重新监听）。 */
export async function waitForPortClosed(
  port: number,
  options: { host?: string; timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const host = options.host ?? DEFAULT_LOCAL_HOST;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 60;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const connected = await canConnectPort(port, host, 150);
    if (!connected && (await isPortAvailable(port, host))) {
      return true;
    }
    await delay(intervalMs);
  }
  return false;
}
