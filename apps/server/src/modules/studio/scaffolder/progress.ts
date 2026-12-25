import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { SseHub } from '../../../lib/sse.ts';

export type ScaffoldProgressEventName = 'stage' | 'log' | 'done' | 'error';

export type ScaffoldTaskStatus = 'running' | 'completed' | 'failed';

interface TaskRecord {
  taskId: string;
  hub: SseHub;
  status: ScaffoldTaskStatus;
  createdAt: number;
  updatedAt: number;
  cleanups: Set<() => void>;
}

const DEFAULT_TASK_TTL_MS = 30 * 60 * 1000;
const MAX_TASKS = 200;

/** 脚手架任务进度与依赖安装实时日志 SSE 注册表（带缓冲重放与自动过期清理）。 */
export class ScaffoldProgressStore {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly ttlMs: number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(ttlMs = DEFAULT_TASK_TTL_MS) {
    this.ttlMs = ttlMs;
    this.cleanupTimer = setInterval(() => this.pruneExpired(), Math.min(ttlMs, 5 * 60 * 1000));
    this.cleanupTimer.unref?.();
  }

  ensureTask(taskId?: string): string {
    const id = taskId?.trim() || randomUUID();
    if (!this.tasks.has(id)) {
      if (this.tasks.size >= MAX_TASKS) {
        this.evictOldest();
      }
      const now = Date.now();
      this.tasks.set(id, {
        taskId: id,
        hub: new SseHub(500, 15_000),
        status: 'running',
        createdAt: now,
        updatedAt: now,
        cleanups: new Set(),
      });
    }
    return id;
  }

  hasTask(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  getStatus(taskId: string): ScaffoldTaskStatus | null {
    return this.tasks.get(taskId)?.status ?? null;
  }

  emit(taskId: string, event: ScaffoldProgressEventName, payload: unknown): void {
    const id = this.ensureTask(taskId);
    const record = this.tasks.get(id);
    if (!record) return;
    record.updatedAt = Date.now();
    record.hub.publish(JSON.stringify(payload), event);
  }

  complete(taskId: string, payload: unknown): void {
    const id = this.ensureTask(taskId);
    const record = this.tasks.get(id);
    if (!record) return;
    record.status = 'completed';
    record.updatedAt = Date.now();
    record.hub.publish(JSON.stringify(payload), 'done');
  }

  fail(taskId: string, message: string, details?: unknown): void {
    const id = this.ensureTask(taskId);
    const record = this.tasks.get(id);
    if (!record) return;
    record.status = 'failed';
    record.updatedAt = Date.now();
    record.hub.publish(
      JSON.stringify({ message, ...(details !== undefined ? { details } : {}) }),
      'error',
    );
  }

  attach(taskId: string, reply: FastifyReply, lastEventId = 0): boolean {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    const cleanup = record.hub.attach(reply, lastEventId);
    record.cleanups.add(cleanup);
    reply.raw.once('close', () => {
      record.cleanups.delete(cleanup);
    });
    return true;
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    for (const record of this.tasks.values()) {
      for (const cleanup of [...record.cleanups]) {
        cleanup();
      }
      record.cleanups.clear();
    }
    this.tasks.clear();
  }

  private evictOldest(): void {
    let oldest: TaskRecord | undefined;
    for (const record of this.tasks.values()) {
      if (!oldest || record.updatedAt < oldest.updatedAt) {
        oldest = record;
      }
    }
    if (!oldest) return;
    for (const cleanup of [...oldest.cleanups]) cleanup();
    this.tasks.delete(oldest.taskId);
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, record] of this.tasks.entries()) {
      if (record.status !== 'running' && record.updatedAt < cutoff && record.hub.clientCount === 0) {
        this.tasks.delete(id);
      }
    }
  }
}
