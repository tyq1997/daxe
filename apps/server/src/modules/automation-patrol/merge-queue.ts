export interface MergePriority {
  downstream: number;
  criticalPath: number;
}

export function compareMergePriority(a?: MergePriority, b?: MergePriority) {
  return (b?.downstream ?? 0) - (a?.downstream ?? 0) ||
    (b?.criticalPath ?? 0) - (a?.criticalPath ?? 0);
}

type Waiter = { priority?: MergePriority; queued: number; admit: () => void };
const queues = new Map<string, Waiter[]>();

export function mergeInProgress(key: string) {
  return queues.has(key);
}

// Network and checkout timings reorder submissions after the scan. Prioritize at
// actual admission too. Never preempt a running merge or starve older deliveries.
export async function withMergeSlot<T>(key: string, priority: MergePriority | undefined,
  signal: AbortSignal | undefined, run: () => Promise<T>) {
  signal?.throwIfAborted();
  const waiting = queues.get(key);
  const queue = waiting ?? [];
  if (!waiting) queues.set(key, queue);
  else await new Promise<void>((resolve, reject) => {
    const abort = () => {
      const index = queue.indexOf(entry);
      if (index !== -1) queue.splice(index, 1);
      reject(signal?.reason);
    };
    const entry = { priority, queued: Date.now(), admit: () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    } };
    queue.push(entry);
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    const cutoff = Date.now() - 60 * 60_000;
    queue.sort((a, b) => a.queued <= cutoff || b.queued <= cutoff
      ? a.queued - b.queued : compareMergePriority(a.priority, b.priority));
    const next = queue.shift();
    if (next) next.admit();
    else queues.delete(key);
  }
}
