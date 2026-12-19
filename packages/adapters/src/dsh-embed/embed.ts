import type { RunEventInput } from '@daex/protocol';
import {
  buildDshCliArgs,
  isSupportedDshVersion,
  mapDshEvent,
  parseDshJsonl,
  resolveDshBin,
  type DshEmbedOptions,
} from './types.ts';

/**
 * DSH 内嵌封装（spike 版）。
 *
 * 只做三件事：
 * 1. 生成 CLI 启动规格（`dsh --profile headless --json -`，task 经 stdin 传入）；
 * 2. 把 NDJSON 增量解析成 Daex 事件；
 * 3. 在 CLI 不可用/版本不符时给出降级判定（native agent loop）。
 *
 * 真实进程 spawn 由调用方注入（supervisor 或测试 fake），避免与 supervisor 重复实现进程树管理。
 */
export interface DshEmbedRunInput {
  task: string;
  signal?: AbortSignal;
  emit(event: RunEventInput): void;
  heartbeat?(): void;
}

export interface DshEmbedResult {
  mode: 'cli' | 'http' | 'ws' | 'native';
  exitCode: number | null;
  sessionId?: string;
  events: number;
  invalidLines: number;
}

export interface DshEmbedDeps {
  /** 探测版本；缺省调用 `dsh --version`（由调用方实现，避免本模块直接 spawn）。 */
  probeVersion?: () => Promise<string | null>;
  /**
   * 运行 CLI：`stdin` 为写入子进程的任务文本（必须写完后 end）；`onData` 收 stdout 分块。
   * 进程 spawn / 进程树 kill 由调用方（supervisor）负责。
   */
  runCli?: (
    spec: { command: string; args: string[]; stdin: string },
    onData: (chunk: string) => void,
  ) => Promise<number | null>;
  /** 降级实现：原生 agent loop。 */
  native?: (input: DshEmbedRunInput) => Promise<number | null>;
}

/** 超时包装：到点返回 fallback，并保证不吞掉晚到的 rejection。 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
    // 不要 unref：若只剩这个超时定时器，Node 会直接退出，Promise 永不 resolve（Linux CI 上会表现为 cancelled）。
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    // 上游可能仍会 reject；挂一个空 catch 防止 unhandledRejection。
    void promise.catch(() => undefined);
  }
}

export class DshEmbed {
  private readonly options: DshEmbedOptions;
  private readonly deps: DshEmbedDeps;

  constructor(options: DshEmbedOptions = {}, deps: DshEmbedDeps = {}) {
    this.options = options;
    this.deps = deps;
  }

  /** 解析实际使用的模式：显式指定优先；CLI 版本在窗口内才走 CLI，否则降级 native。 */
  async resolveMode(): Promise<'cli' | 'http' | 'ws' | 'native'> {
    if (this.options.mode) return this.options.mode;
    const version = (await this.deps.probeVersion?.()) ?? null;
    // 版本窗口之外（含未安装）一律降级，避免参数/事件不兼容时静默跑错。
    if (version === null || !isSupportedDshVersion(version)) return 'native';
    return 'cli';
  }

  /** 任务只走 stdin（`-`），不进 argv：避免 Windows cmd.exe 注入面与长参数上限。 */
  buildSpec(): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
    return {
      command: resolveDshBin(this.options),
      args: buildDshCliArgs(this.options, null),
      env: { ...process.env, ...this.options.env },
    };
  }

  async run(input: DshEmbedRunInput): Promise<DshEmbedResult> {
    const mode = await this.resolveMode();
    if (mode === 'native' || !this.deps.runCli) {
      const native = this.deps.native;
      const exitCode = native ? await native(input) : null;
      return { mode: 'native', exitCode, events: 0, invalidLines: 0 };
    }
    if (mode !== 'cli') {
      throw new Error(`DSH 内嵌模式 ${mode} 尚未实现（spike 只验证 CLI；HTTP/WS 为后续项）`);
    }

    const spec = this.buildSpec();
    let buffer = '';
    let events = 0;
    let invalidLines = 0;
    let sessionId: string | undefined;

    const handleLine = (line: string): void => {
      const { events: parsed, invalid } = parseDshJsonl(line);
      invalidLines += invalid;
      for (const event of parsed) {
        if (event.type === 'session') sessionId = event.sessionId;
        for (const mapped of mapDshEvent(event)) {
          events += 1;
          input.emit(mapped);
        }
      }
      input.heartbeat?.();
    };

    const onData = (chunk: string): void => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    };

    const timeoutMs = this.options.timeoutMs ?? 0;
    const run = this.deps.runCli({ ...spec, stdin: input.task }, onData);
    const exitCode =
      timeoutMs > 0
        ? await withTimeout(run, timeoutMs, () => {
            input.emit({
              type: 'error',
              payload: {
                code: 'DSH_TIMEOUT',
                message: `DSH 超过 ${timeoutMs}ms 未结束`,
                retryable: true,
              },
            });
            return null;
          })
        : await run;

    // 进程结束时最后一行可能没有换行：flush。
    if (buffer.trim().length > 0) handleLine(buffer);

    return { mode: 'cli', exitCode, ...(sessionId ? { sessionId } : {}), events, invalidLines };
  }
}