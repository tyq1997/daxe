import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RunEvent, RunEventInput, RunEventType } from '@daex/protocol';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentRunInput,
  AgentRunResult,
  ProcessSpec,
  RunEventStore,
} from './types.ts';

/** run_events 的内存实现：单测与本地 demo 用；生产用 SqliteRunEventStore。 */
export class MemoryRunEventStore implements RunEventStore {
  private readonly events: RunEvent[] = [];

  append(event: RunEvent): void {
    this.events.push(event);
  }

  list(runId: string, afterSeq = 0): RunEvent[] {
    return this.events.filter((event) => event.runId === runId && event.seq > afterSeq);
  }

  lastSeq(runId: string): number {
    return this.events.filter((event) => event.runId === runId).at(-1)?.seq ?? 0;
  }
}

interface RunEventRow {
  id: string;
  run_id: string;
  seq: number;
  type: string;
  payload: string;
  created_at: string;
}

/**
 * run_events 的 SQLite 实现（Node 内置 node:sqlite，无 native 依赖）。
 * 表结构与 apps/server/drizzle/0001_init.sql 的 run_events 对齐。
 */
export class SqliteRunEventStore implements RunEventStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS run_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE (run_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events (run_id, seq);
    `);
  }

  append(event: RunEvent): void {
    this.db
      .prepare(
        'insert into run_events (id, run_id, seq, type, payload, created_at) values (?, ?, ?, ?, ?, ?)',
      )
      .run(
        event.id,
        event.runId,
        event.seq,
        event.type,
        JSON.stringify(event.payload),
        event.at,
      );
  }

  list(runId: string, afterSeq = 0): RunEvent[] {
    const rows = this.db
      .prepare('select * from run_events where run_id = ? and seq > ? order by seq asc')
      .all(runId, afterSeq) as unknown as RunEventRow[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      seq: row.seq,
      type: row.type as RunEventType,
      at: row.created_at,
      payload: JSON.parse(row.payload) as RunEvent['payload'],
    })) as RunEvent[];
  }

  lastSeq(runId: string): number {
    const row = this.db
      .prepare('select max(seq) as seq from run_events where run_id = ?')
      .get(runId) as { seq: number | null };
    return row.seq ?? 0;
  }

  close(): void {
    this.db.close();
  }
}

export interface SupervisorOptions {
  adapters: AgentAdapter[];
  /** 默认 2；只在 active 数达到上限时排队。 */
  concurrency?: number;
  /** 单次 run 超时；默认 5 分钟。 */
  timeoutMs?: number;
  /** 心跳间隔；适配器不调 heartbeat 且无事件超过 3 倍时判定失联。默认 15s。 */
  heartbeatMs?: number;
  store?: RunEventStore;
  now?: () => Date;
}

export interface RunRequest {
  runId: string;
  adapterId: string;
  prompt: string;
  timeoutMs?: number;
}

export interface RunOutcome {
  runId: string;
  adapterId: string;
  status: 'succeeded' | 'failed' | 'canceled' | 'timeout';
  exitCode: number | null;
  error?: string;
}

interface Job {
  request: RunRequest;
  adapter: AgentAdapter;
  controller: AbortController;
  resolve: (outcome: RunOutcome) => void;
  status: 'queued' | 'running';
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * 统一监管器：并发队列、超时、取消、心跳、事件持久化与 Last-Event-ID 重放。
 *
 * 适配器只负责 start/emit；seq/id/at 由这里统一分配，保证重放顺序稳定。
 */
export class AgentSupervisor {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly store: RunEventStore;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => Date;
  private readonly queue: Job[] = [];
  private readonly active = new Map<string, Job>();
  private readonly known = new Map<string, RunRequest>();
  private readonly outcomes = new Map<string, Promise<RunOutcome>>();
  private readonly cancellers = new Map<string, () => void>();
  private readonly executions = new Map<string, Promise<void>>();
  private stopped = false;
  private closing: Promise<void> | undefined;

  constructor(options: SupervisorOptions) {
    for (const adapter of options.adapters) {
      if (this.adapters.has(adapter.id)) throw new Error(`adapter 重复注册: ${adapter.id}`);
      this.adapters.set(adapter.id, adapter);
    }
    this.store = options.store ?? new MemoryRunEventStore();
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.heartbeatMs = Math.max(1, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.now = options.now ?? (() => new Date());
  }

  async submit(request: RunRequest): Promise<RunOutcome> {
    if (this.stopped) throw new Error('supervisor 已停止');
    const adapter = this.adapters.get(request.adapterId);
    if (!adapter) throw new Error(`未知 adapter: ${request.adapterId}`);
    if (!(await adapter.detect())) throw new Error(`adapter 不可用: ${request.adapterId}`);
    if (this.known.has(request.runId)) throw new Error(`runId 重复: ${request.runId}`);
    this.known.set(request.runId, request);

    const controller = new AbortController();
    const outcome = new Promise<RunOutcome>((resolve) => {
      const job: Job = {
        request,
        adapter,
        controller,
        resolve,
        status: 'queued',
      };
      this.queue.push(job);
      this.emit(job, 'status', { status: 'queued' });
      this.drain();
    });
    this.outcomes.set(request.runId, outcome);
    return outcome;
  }

  /** 取消排队中或运行中的 run；排队任务立即完成，运行中由适配器 kill 树。 */
  async cancel(runId: string): Promise<void> {
    const queuedIndex = this.queue.findIndex((job) => job.request.runId === runId);
    if (queuedIndex >= 0) {
      const [job] = this.queue.splice(queuedIndex, 1);
      if (!job) return;
      job.controller.abort();
      this.emit(job, 'status', { status: 'canceled' });
      this.emit(job, 'done', { status: 'canceled' });
      job.resolve({ runId, adapterId: job.adapter.id, status: 'canceled', exitCode: null });
      this.known.delete(runId);
      this.outcomes.delete(runId);
      return;
    }

    const running = this.active.get(runId);
    if (running) {
      running.controller.abort();
      this.cancellers.get(runId)?.();
      try {
        await running.adapter.cancel(runId);
      } catch {
        // 取消失败不掩盖原始 run 结果；execute 会归一为 canceled。
      }
    }
  }

  /** 从 Last-Event-ID 之后重放；客户端断线重连使用。 */
  replay(runId: string, lastEventId = 0): RunEvent[] {
    return this.store.list(runId, lastEventId);
  }

  /**
   * 同进程断线重连：如果 run 仍在 queued/running，返回原 outcome，不重新 spawn。
   *
   * 限制：supervisor 进程重启后内存中的 known/outcomes 为空，不能恢复；
   * 持久化 run 的跨进程恢复需要宿主从 runs/run_events 重建请求并重新 submit。
   */
  resume(runId: string, _lastEventId = 0): Promise<RunOutcome> {
    const existing = this.outcomes.get(runId);
    if (existing && this.known.has(runId)) return existing;
    return Promise.reject(new Error(`run 不在运行中，无法断线重连: ${runId}`));
  }

  /** 当前排队/运行数量，供测试与监控。 */
  stats(): { queued: number; running: number; concurrency: number } {
    return { queued: this.queue.length, running: this.active.size, concurrency: this.concurrency };
  }

  /**
   * 优雅停机：先拒绝新任务，abort 全部 active/queued，等 execute 写完 done 后再关 store。
   * 可重复调用；返回同一个 Promise。
   */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;

    for (const job of this.queue.splice(0)) {
      job.controller.abort();
      this.emit(job, 'status', { status: 'canceled' });
      this.emit(job, 'done', { status: 'canceled' });
      this.known.delete(job.request.runId);
      this.outcomes.delete(job.request.runId);
      job.resolve({
        runId: job.request.runId,
        adapterId: job.adapter.id,
        status: 'canceled',
        exitCode: null,
      });
    }

    for (const job of this.active.values()) {
      job.controller.abort();
      this.cancellers.get(job.request.runId)?.();
      void job.adapter.cancel(job.request.runId).catch(() => undefined);
    }

    this.closing = (async () => {
      // 先等当前执行体；execute 的 finally 还会清理 active 并 drain（stopped 后不会再起新 job）。
      await Promise.allSettled([...this.executions.values()]);
      await Promise.allSettled([...this.executions.values()]);
      this.active.clear();
      if (this.store instanceof SqliteRunEventStore) this.store.close();
    })();
    return this.closing;
  }

  private drain(): void {
    while (!this.stopped && this.active.size < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) return;
      job.status = 'running';
      this.active.set(job.request.runId, job);
      const execution = this.execute(job)
        .catch((error: unknown) => {
          // execute 内部已把业务错误归一；这里只兜底 store/emit 等基础设施异常，
          // 保证 close() 的 await 与 submit 的 promise 都能 settle。
          job.resolve({
            runId: job.request.runId,
            adapterId: job.adapter.id,
            status: 'failed',
            exitCode: null,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.active.delete(job.request.runId);
          this.executions.delete(job.request.runId);
          this.drain();
        });
      this.executions.set(job.request.runId, execution);
    }
  }

  private async execute(job: Job): Promise<void> {
    const { request, adapter, controller } = job;
    const started = Date.now();
    let lastSeen = started;
    let doneSeen = false;
    let timedOut = false;

    this.cancellers.set(request.runId, () => {
      controller.abort();
    });

    const heartbeat = setInterval(() => {
      if (Date.now() - lastSeen > this.heartbeatMs * 3) {
        // 适配器既没事件也没 heartbeat：按失联处理，kill 树并归一为 timeout。
        timedOut = true;
        controller.abort();
        void adapter.cancel(request.runId);
        this.cancellers.get(request.runId)?.();
      }
    }, Math.min(this.heartbeatMs, 5_000));
    heartbeat.unref?.();

    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
      void adapter.cancel(request.runId);
    }, request.timeoutMs ?? this.timeoutMs);
    // 不要 unref：超时 abort/settle 依赖该定时器。

    const input: AgentRunInput = {
      runId: request.runId,
      prompt: request.prompt,
      signal: controller.signal,
      emit: (event) => {
        lastSeen = Date.now();
        if (event.type === 'done') doneSeen = true;
        this.emit(job, event.type, event.payload);
      },
      heartbeat: () => {
        lastSeen = Date.now();
      },
    };

    this.emit(job, 'status', { status: 'running' });
    let result: AgentRunResult | undefined;
    let failure: string | undefined;
    try {
      result = await adapter.start(input);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      this.cancellers.delete(request.runId);
    }

    const canceled = controller.signal.aborted && !timedOut;
    const status: RunOutcome['status'] = timedOut
      ? 'timeout'
      : canceled
        ? 'canceled'
        : (result?.status ?? (result?.exitCode === 0 ? 'succeeded' : 'failed'));

    if (status === 'failed' && !doneSeen) {
      this.emit(job, 'error', {
        code: 'adapter_exit',
        message: failure ?? `adapter exited with code ${result?.exitCode ?? 'null'}`,
        retryable: false,
      });
    }
    if (!doneSeen) {
      this.emit(job, 'done', { status, exitCode: result?.exitCode ?? null });
    }
    this.known.delete(request.runId);
    this.outcomes.delete(request.runId);
    job.resolve({
      runId: request.runId,
      adapterId: adapter.id,
      status,
      exitCode: result?.exitCode ?? null,
      ...(failure ? { error: failure } : {}),
    });
  }

  private emit<K extends RunEventType>(
    job: Job,
    type: K,
    payload: Extract<RunEventInput, { type: K }>['payload'],
  ): void {
    const event = {
      id: randomUUID(),
      runId: job.request.runId,
      seq: this.store.lastSeq(job.request.runId) + 1,
      type,
      at: this.now().toISOString(),
      payload,
    } as RunEvent;
    this.store.append(event);
  }
}

/** CLI 适配器：supervisor 统一 spawn，Windows 取消用 taskkill /T /F。 */
export class CliAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly name: string;
  private readonly children = new Map<string, ReturnType<typeof spawn>>();
  private readonly spec: ProcessSpec;
  private readonly detectSpec: ProcessSpec;

  constructor(id: string, name: string, spec: ProcessSpec, detectSpec: ProcessSpec = spec) {
    this.id = id;
    this.name = name;
    this.spec = spec;
    this.detectSpec = detectSpec;
  }

  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalls: false, resumable: true };
  }

  async detect(): Promise<boolean> {
    const result = spawnSync(this.detectSpec.command, this.detectSpec.args ?? [], {
      cwd: this.detectSpec.cwd,
      env: { ...process.env, ...this.detectSpec.env },
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
    return result.status === 0;
  }

  start(input: AgentRunInput): Promise<AgentRunResult> {
    return new Promise<AgentRunResult>((resolve, reject) => {
      const child = spawn(this.spec.command, this.spec.args ?? [], {
        cwd: this.spec.cwd,
        env: { ...process.env, ...this.spec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      this.children.set(input.runId, child);

      const onAbort = () => killProcessTree(child);
      input.signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        input.emit({ type: 'text', payload: { text: chunk.toString('utf8') } });
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        // stderr 不作为业务错误事件；退出码非 0 时由 supervisor 归一为 error + done。
        input.heartbeat();
        void chunk;
      });
      child.once('error', (error) => {
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        reject(error);
      });
      child.once('close', (code, signal) => {
        input.signal.removeEventListener('abort', onAbort);
        this.children.delete(input.runId);
        resolve({ exitCode: code, signal });
      });
    });
  }

  /** 当前 run 的子进程 PID；取消后用于断言没有残留进程。 */
  pid(runId: string): number | undefined {
    return this.children.get(runId)?.pid;
  }

  async cancel(runId: string): Promise<void> {
    const child = this.children.get(runId);
    if (child) killProcessTree(child);
  }

  resume(_runId: string, _lastEventId: number, input: AgentRunInput): Promise<AgentRunResult> {
    return this.start(input);
  }
}

/** Windows 用 taskkill /T /F；POSIX 先杀进程组，再兜底 kill。 */
export function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // 进程可能已退出。
    }
  }
}
