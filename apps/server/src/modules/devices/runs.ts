/**
 * Run over tunnel（M8-3 / TAN-9894）：把 run 下发到远程设备执行，事件流回传。
 *
 * 协议（JSON over 设备 WSS 隧道）：
 * server → device:
 *   {type:'run.start', runId, agentId, adapterType, command, args, prompt, workdir, timeoutMs}
 *   {type:'run.cancel', runId}
 *   {type:'run.resume', runId, lastSeq}
 * device → server:
 *   {type:'run.event', runId, seq, event:{type,payload}}
 *   {type:'run.done', runId, exitCode, status, errorCode?, errorCategory?,
 *    artifacts?: Array<{path, kind:'diff'|'log'|'file', size, content?}>}
 *   {type:'run.error', runId, error}
 */

import type { DbHandle } from '../../db/client.ts';
import { createAgentExecutor } from '../runs/executor.ts';
import type { RunExecutor, RunExecutorInput, RunExecutorResult } from '../runs/service.ts';
import type { TunnelRegistry } from './tunnel.ts';

export type RemoteArtifactKind = 'diff' | 'log' | 'file';

export interface RemoteArtifact {
  path: string;
  kind: RemoteArtifactKind;
  size?: number;
  /** base64（小文件内联）；大文件应给 path 由设备侧单独上传。 */
  content?: string;
}

export interface RemoteRunSpec {
  agentId: string;
  adapterType: string;
  command: string;
  args: string[];
}

export interface RemoteRunStart {
  type: 'run.start';
  runId: string;
  agentId: string;
  adapterType: string;
  command: string;
  args: string[];
  prompt: string;
  workdir: string;
  timeoutMs: number;
}

export interface RemoteRunEvent {
  type: 'run.event';
  runId: string;
  seq: number;
  event: { type: string; payload: unknown };
}

export interface RemoteRunDone {
  type: 'run.done';
  runId: string;
  exitCode: number | null;
  status: 'succeeded' | 'failed' | 'canceled';
  errorCode?: string;
  errorCategory?: 'timeout' | 'canceled' | 'spawn' | 'exit' | 'unknown';
  artifacts?: RemoteArtifact[];
}

export interface RemoteRunError {
  type: 'run.error';
  runId: string;
  error: string;
}

export interface RemoteRunHubOptions {
  now?: () => number;
  defaultTimeoutMs?: number;
}

interface ActiveRun {
  deviceId: string;
  lastSeq: number;
  emitted: Set<number>;
  emit: (type: string, payload: unknown) => void;
}

export class RemoteRunHub {
  private readonly registry: TunnelRegistry;
  private readonly defaultTimeoutMs: number;
  private readonly active = new Map<string, ActiveRun>();
  private readonly complete = new Map<
    string,
    { resolve: (result: RunExecutorResult) => void; reject: (error: Error) => void }
  >();

  constructor(registry: TunnelRegistry, options: RemoteRunHubOptions = {}) {
    this.registry = registry;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 90 * 60_000;
    // 允许测试注入部分 registry（只实现 probe.request/resolve）。
    const hooks = registry as Partial<TunnelRegistry>;
    hooks.onMessage?.((deviceId, message) =>
      this.onMessage(deviceId, message as { type?: string; runId?: string; [key: string]: unknown }),
    );
    hooks.onOnline?.((deviceId) => this.onDeviceOnline(deviceId));
  }

  activeCount(): number {
    return this.active.size;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  /** 执行一次远程 run；resolve 时表示设备已回报终态。 */
  run(input: RunExecutorInput, deviceId: string, spec: RemoteRunSpec): Promise<RunExecutorResult> {
    if (!this.registry.isOnline(deviceId)) {
      return Promise.reject(new Error(`设备 ${deviceId} 不在线，无法远程执行`));
    }
    if (this.active.has(input.runId)) {
      return Promise.reject(new Error(`run ${input.runId} 已在远程执行，禁止重复下发`));
    }

    return new Promise<RunExecutorResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;

      const cleanup = (): void => {
        input.signal.removeEventListener('abort', onAbort);
        if (timer) clearTimeout(timer);
        timer = null;
        this.active.delete(input.runId);
        this.complete.delete(input.runId);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        this.registry.send(deviceId, { type: 'run.cancel', runId: input.runId });
        cleanup();
        resolve({ exitCode: null, status: 'canceled', errorCode: 'CANCELED' });
      };

      const state: ActiveRun = {
        deviceId,
        lastSeq: -1,
        emitted: new Set(),
        emit: input.emit,
      };
      input.signal.addEventListener('abort', onAbort, { once: true });

      // 按每次 run 的 timeout（RunService 传入），缺省用服务默认。
      const timeoutMs = input.delegated && input.timeoutMs === 0 ? 0 : Math.max(1_000, input.timeoutMs ?? this.defaultTimeoutMs);
      if (timeoutMs) timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.registry.send(deviceId, { type: 'run.cancel', runId: input.runId });
        cleanup();
        reject(new Error(`远程运行超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      timer?.unref?.();

      this.active.set(input.runId, state);
      const started: RemoteRunStart = {
        type: 'run.start',
        runId: input.runId,
        agentId: spec.agentId,
        adapterType: spec.adapterType,
        command: spec.command,
        args: spec.args,
        prompt: input.prompt,
        workdir: input.workdir,
        timeoutMs,
      };
      if (!this.registry.send(deviceId, started)) {
        if (timer) clearTimeout(timer);
        timer = null;
        this.active.delete(input.runId);
        input.signal.removeEventListener('abort', onAbort);
        reject(new Error(`设备 ${deviceId} 隧道发送失败`));
        return;
      }

      this.complete.set(input.runId, {
        resolve: (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      });
    });
  }

  private onMessage(deviceId: string, message: { type?: string; runId?: string; [key: string]: unknown }): void {
    const runId = typeof message.runId === 'string' ? message.runId : '';
    const state = runId ? this.active.get(runId) : undefined;
    if (!state || state.deviceId !== deviceId) return;

    if (message.type === 'run.event') {
      const event = message as unknown as RemoteRunEvent;
      if (!Number.isInteger(event.seq) || event.seq <= state.lastSeq) return;
      if (state.emitted.has(event.seq)) return;
      state.emitted.add(event.seq);
      state.lastSeq = event.seq;
      state.emit(event.event.type, event.event.payload);
      return;
    }
    const completion = runId ? this.complete.get(runId) : undefined;
    if (!completion) return;
    if (message.type === 'run.done') {
      const done = message as unknown as RemoteRunDone;
      for (const artifact of done.artifacts ?? []) {
        state.emit('artifact', {
          path: artifact.path,
          kind: artifact.kind,
          ...(artifact.size === undefined ? {} : { size: artifact.size }),
          ...(artifact.content ? { content: artifact.content } : {}),
        });
      }
      completion.resolve({
        exitCode: done.exitCode,
        status: done.status,
        ...(done.errorCode ? { errorCode: done.errorCode } : {}),
        ...(done.artifacts ? { artifacts: done.artifacts.map((item) => item.path) } : {}),
      });
      return;
    }
    if (message.type === 'run.error') {
      const failure = message as unknown as RemoteRunError;
      completion.reject(new Error(failure.error || '远程执行失败'));
    }
  }

  private onDeviceOnline(deviceId: string): void {
    for (const [runId, state] of this.active) {
      if (state.deviceId !== deviceId) continue;
      this.registry.send(deviceId, { type: 'run.resume', runId, lastSeq: state.lastSeq });
    }
  }
}

/** 根据 agent.device_id 选择远程执行（按 agent 的 adapter/命令下发），否则回退本机适配器。 */
export function createRemoteAwareExecutor(handle: DbHandle, hub: RemoteRunHub): RunExecutor {
  const local = createAgentExecutor(handle);
  return async (input: RunExecutorInput): Promise<RunExecutorResult> => {
    const row = handle.sqlite
      .prepare('SELECT device_id, adapter_type, command, args FROM agents WHERE id = ?')
      .get(input.agentId) as
      | { device_id: string | null; adapter_type: string; command: string | null; args: string }
      | undefined;
    if (!row?.device_id) return local(input);
    let args: string[] = [];
    try {
      const parsed = JSON.parse(row.args || '[]') as unknown;
      if (Array.isArray(parsed)) args = parsed.filter((item): item is string => typeof item === 'string');
    } catch {
      args = [];
    }
    const command = row.command ?? (row.adapter_type === 'claude' ? 'claude' : 'codex');
    return hub.run(input, row.device_id, {
      agentId: input.agentId,
      adapterType: row.adapter_type,
      command,
      args,
    });
  };
}