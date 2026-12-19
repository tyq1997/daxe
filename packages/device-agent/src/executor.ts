/**
 * 设备端远程执行器（M8-3 / TAN-9894）：接收 run.start，按 agent 命令执行并流式回传。
 *
 * - run.start 携带 command/args/adapterType（服务端从 Agent 记录取），按 run 选择 codex/claude/自定义命令；
 * - 事件 seq 单调，设备侧有界缓冲；断网重连后 server 发 run.resume(lastSeq)，只补发缺失事件；
 * - 终态 run.done 带 status（succeeded/failed/canceled）、errorCode、错误分类与产物（log/diff/文件路径）；
 * - 取消：SIGTERM，2s 未退出 SIGKILL。
 */

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';

export interface ExecutorSend {
  (message: object): void;
}

export interface RemoteRunStart {
  type: 'run.start';
  runId: string;
  agentId?: string;
  adapterType?: string;
  command?: string;
  args?: string[];
  prompt: string;
  workdir: string;
  timeoutMs: number;
}

export interface RemoteRunCancel {
  type: 'run.cancel';
  runId: string;
}

export interface RemoteRunResume {
  type: 'run.resume';
  runId: string;
  lastSeq: number;
}

export type RemoteExecutorMessage = RemoteRunStart | RemoteRunCancel | RemoteRunResume;

export interface RemoteArtifact {
  path: string;
  kind: 'diff' | 'log' | 'file';
  size?: number;
  content?: string;
}

interface ChildLike {
  stdout?: { on(event: 'data', listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: 'data', listener: (chunk: unknown) => void): void } | null;
  stdin?: { end(data?: string): void; write?(data: string): void } | null;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: unknown },
) => ChildLike;

export interface BufferedEvent {
  seq: number;
  event: { type: string; payload: unknown };
}

export interface RemoteExecutorOptions {
  send: ExecutorSend;
  /** 设备端默认命令（run.start 未指定时使用）。 */
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  spawn?: SpawnLike;
  /** 产物采集；默认采集 log + git diff。 */
  collectArtifacts?: (input: { runId: string; workdir: string; stdout: string; stderr: string }) => RemoteArtifact[];
  now?: () => number;
  log?: (message: string) => void;
}

interface ActiveRun {
  child: ChildLike | null;
  buffer: BufferedEvent[];
  seq: number;
  canceled: boolean;
  timedOut: boolean;
  workdir: string;
  stdout: string;
  stderr: string;
  timer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_BUFFER_DEFAULT = 5_000;
const MAX_ARTIFACT_BYTES = 128 * 1024;

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** 默认产物：完整 log（截断）+ git diff（若 workdir 是 git repo）。 */
function defaultArtifacts(input: {
  workdir: string;
  stdout: string;
  stderr: string;
}): RemoteArtifact[] {
  const log = [input.stdout, input.stderr].filter(Boolean).join('\n').slice(-MAX_ARTIFACT_BYTES);
  const artifacts: RemoteArtifact[] = [];
  if (log) {
    artifacts.push({ path: 'run.log', kind: 'log', size: Buffer.byteLength(log), content: b64(log) });
  }
  try {
    const diff = nodeSpawnSync('git', ['-C', input.workdir, 'diff', '--binary'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const text = typeof diff.stdout === 'string' ? diff.stdout : '';
    if (diff.status === 0 && text.trim()) {
      artifacts.push({
        path: 'diff.patch',
        kind: 'diff',
        size: Buffer.byteLength(text),
        content: b64(text.slice(0, MAX_ARTIFACT_BYTES)),
      });
    }
  } catch {
    // 非 git 仓库/无 git：忽略 diff
  }
  return artifacts;
}

export class RemoteRunExecutor {
  private readonly options: RemoteExecutorOptions;
  private readonly active = new Map<string, ActiveRun>();
  private readonly spawnImpl: SpawnLike;

  constructor(options: RemoteExecutorOptions) {
    if (!options.command) throw new Error('缺少远程执行命令');
    this.options = options;
    this.spawnImpl = options.spawn ?? (nodeSpawn as unknown as SpawnLike);
  }

  activeCount(): number {
    return this.active.size;
  }

  isRunning(runId: string): boolean {
    return this.active.has(runId);
  }

  handle(message: RemoteExecutorMessage): void {
    if (message.type === 'run.start') return this.start(message);
    if (message.type === 'run.cancel') return this.cancel(message.runId);
    if (message.type === 'run.resume') return this.resume(message.runId, message.lastSeq);
  }

  private start(message: RemoteRunStart): void {
    if (this.active.has(message.runId)) {
      this.options.send({
        type: 'run.error',
        runId: message.runId,
        error: '该 run 已在设备上执行（重复下发已忽略）',
      });
      return;
    }

    const state: ActiveRun = {
      child: null,
      buffer: [],
      seq: 0,
      canceled: false,
      timedOut: false,
      workdir: message.workdir,
      stdout: '',
      stderr: '',
      timer: null,
      killTimer: null,
    };
    this.active.set(message.runId, state);

    const command = message.command?.trim() || this.options.command;
    const args = Array.isArray(message.args) ? message.args : (this.options.args ?? []);

    let child: ChildLike;
    try {
      child = this.spawnImpl(command, args, {
        cwd: message.workdir,
        env: { ...process.env, ...this.options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.active.delete(message.runId);
      this.options.send({
        type: 'run.error',
        runId: message.runId,
        error: error instanceof Error ? error.message : '启动远程命令失败',
      });
      return;
    }
    state.child = child;
    try {
      child.stdin?.end(message.prompt);
    } catch {
      // 命令不读 stdin 时可忽略
    }

    const push = (type: string, payload: unknown): void => {
      state.seq += 1;
      const event = { type, payload };
      state.buffer.push({ seq: state.seq, event });
      if (state.buffer.length > (this.options.maxBuffer ?? MAX_BUFFER_DEFAULT)) state.buffer.shift();
      this.options.send({ type: 'run.event', runId: message.runId, seq: state.seq, event });
    };

    const streamLines = (stream: ChildLike['stdout'] | null | undefined, type: 'stdout' | 'stderr'): void => {
      if (!stream) return;
      let pending = '';
      stream.on('data', (chunk: unknown) => {
        const text = String(chunk);
        if (type === 'stdout') state.stdout = (state.stdout + text).slice(-MAX_ARTIFACT_BYTES);
        else state.stderr = (state.stderr + text).slice(-MAX_ARTIFACT_BYTES);
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) if (line.length > 0) push(type, { line });
      });
    };
    streamLines(child.stdout, 'stdout');
    streamLines(child.stderr, 'stderr');

    const timeoutMs = Math.max(1_000, Number(message.timeoutMs) || 90 * 60_000);
    if (message.timeoutMs !== 0) state.timer = setTimeout(() => {
      if (!this.active.has(message.runId)) return;
      state.timedOut = true;
      this.killChild(state);
    }, timeoutMs);
    state.timer?.unref?.();

    child.on('error', (error) => {
      this.finish(message.runId, null, 'failed', {
        errorCode: 'REMOTE_SPAWN',
        errorCategory: 'spawn',
        error: error.message,
      });
    });

    child.on('close', (code) => {
      const current = this.active.get(message.runId);
      if (!current) return;
      if (current.canceled) {
        this.finish(message.runId, null, 'canceled', {
          errorCode: 'CANCELED',
          errorCategory: 'canceled',
        });
      } else if (current.timedOut) {
        this.finish(message.runId, null, 'failed', {
          errorCode: 'REMOTE_TIMEOUT',
          errorCategory: 'timeout',
        });
      } else if (code === 0) {
        this.finish(message.runId, 0, 'succeeded', {});
      } else {
        this.finish(message.runId, code, 'failed', {
          errorCode: 'REMOTE_EXIT',
          errorCategory: 'exit',
        });
      }
    });
  }

  private cancel(runId: string): void {
    const state = this.active.get(runId);
    if (!state) return;
    state.canceled = true;
    this.killChild(state);
    state.killTimer = setTimeout(() => {
      if (!this.active.has(runId)) return;
      try {
        state.child?.kill('SIGKILL');
      } catch {
        // 已退出
      }
    }, 2_000);
    state.killTimer.unref?.();
  }

  private resume(runId: string, lastSeq: number): void {
    const state = this.active.get(runId);
    if (!state) {
      this.options.send({
        type: 'run.error',
        runId,
        error: '设备上没有该 run 的执行状态（进程可能已退出/重启）',
      });
      return;
    }
    for (const item of state.buffer) {
      if (item.seq <= lastSeq) continue;
      this.options.send({ type: 'run.event', runId, seq: item.seq, event: item.event });
    }
  }

  private finish(
    runId: string,
    exitCode: number | null,
    status: 'succeeded' | 'failed' | 'canceled',
    extra: { errorCode?: string; errorCategory?: RemoteRunDoneCategory; error?: string },
  ): void {
    const state = this.active.get(runId);
    if (!state) return;
    this.active.delete(runId);
    if (state.timer) clearTimeout(state.timer);
    if (state.killTimer) clearTimeout(state.killTimer);

    const artifacts =
      status === 'succeeded' || status === 'failed'
        ? (this.options.collectArtifacts ?? defaultArtifacts)({
            runId,
            workdir: state.workdir,
            stdout: state.stdout,
            stderr: state.stderr,
          })
        : [];
    this.options.send({
      type: 'run.done',
      runId,
      exitCode,
      status,
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra.errorCategory ? { errorCategory: extra.errorCategory } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    });
  }

  private killChild(state: ActiveRun): void {
    try {
      state.child?.kill('SIGTERM');
    } catch {
      // 已退出
    }
  }
}

export type RemoteRunDoneCategory = 'timeout' | 'canceled' | 'spawn' | 'exit' | 'unknown';