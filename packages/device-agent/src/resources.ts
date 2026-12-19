import { availableParallelism, cpus, freemem, totalmem } from 'node:os';

export type HostResources = { cores: number; totalMiB: number; freeMiB: number; busy: number };
let prior: { idle: number; total: number } | undefined;
let lastBusy = 0;

export function sampleHost(): HostResources | undefined {
  try {
    const times = cpus().reduce((sum, cpu) => ({
      idle: sum.idle + cpu.times.idle,
      total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
    }), { idle: 0, total: 0 });
    if (prior && times.total > prior.total) lastBusy = 1 - (times.idle - prior.idle) / (times.total - prior.total);
    prior = times;
    const total = Math.min(totalmem(), process.constrainedMemory?.() || Infinity);
    const free = Math.min(freemem(), process.availableMemory?.() ?? Infinity, total);
    return { cores: availableParallelism(), totalMiB: Math.floor(total / 1048576), freeMiB: Math.floor(free / 1048576),
      busy: Math.max(0, Math.min(1, lastBusy)) };
  } catch { return undefined; }
}
