/**
 * Prometheus 指标（TAN-9887 / M6-4）：零依赖实现，避免为几个计数器引入 prom-client。
 *
 * 指标：
 * - `daex_http_requests_total{method,route,status}` 计数器
 * - `daex_http_request_duration_seconds_bucket{route,le}` 直方图（P95 用）
 * - `daex_errors_total{code}` 5xx/错误码计数
 * - `daex_process_resident_memory_bytes` / `daex_process_uptime_seconds`
 * - `daex_db_documents` 等业务 gauge 由调用方 setGauge 写入
 */

export const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labelsToText(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}`;
}

interface HistogramState {
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly histograms = new Map<string, { help: string; values: Map<string, HistogramState> }>();
  private readonly gauges = new Map<string, { help: string; values: Map<string, number> }>();
  readonly startedAt = Date.now();

  counter(name: string, help: string, labels: Record<string, string> = {}, value = 1): void {
    const entry = this.counters.get(name) ?? { help, values: new Map<string, number>() };
    const key = labelsToText(labels);
    entry.values.set(key, (entry.values.get(key) ?? 0) + value);
    this.counters.set(name, entry);
  }

  gauge(name: string, help: string, value: number, labels: Record<string, string> = {}): void {
    const entry = this.gauges.get(name) ?? { help, values: new Map<string, number>() };
    entry.values.set(labelsToText(labels), value);
    this.gauges.set(name, entry);
  }

  observe(name: string, help: string, seconds: number, labels: Record<string, string> = {}): void {
    const entry = this.histograms.get(name) ?? {
      help,
      values: new Map<string, HistogramState>(),
    };
    const key = labelsToText(labels);
    const state = entry.values.get(key) ?? {
      buckets: LATENCY_BUCKETS,
      counts: new Array(LATENCY_BUCKETS.length).fill(0),
      sum: 0,
      count: 0,
    };
    for (let index = 0; index < LATENCY_BUCKETS.length; index += 1) {
      if (seconds <= LATENCY_BUCKETS[index]!) state.counts[index]! += 1;
    }
    state.sum += seconds;
    state.count += 1;
    entry.values.set(key, state);
    this.histograms.set(name, entry);
  }

  /** 直方图快照（测试/断言用）。 */
  histogram(name: string, labels: Record<string, string> = {}): HistogramState | undefined {
    return this.histograms.get(name)?.values.get(labelsToText(labels));
  }

  counterValue(name: string, labels: Record<string, string> = {}): number {
    return this.counters.get(name)?.values.get(labelsToText(labels)) ?? 0;
  }

  /** Prometheus 文本格式（text/plain; version=0.0.4）。 */
  render(): string {
    const lines: string[] = [];

    for (const [name, entry] of this.counters) {
      lines.push(`# HELP ${name} ${entry.help}`, `# TYPE ${name} counter`);
      for (const [labels, value] of entry.values) lines.push(`${name}${labels} ${value}`);
    }

    for (const [name, entry] of this.histograms) {
      lines.push(`# HELP ${name} ${entry.help}`, `# TYPE ${name} histogram`);
      for (const [labels, state] of entry.values) {
        const base = labels === '' ? '' : labels.slice(0, -1);
        for (let index = 0; index < state.buckets.length; index += 1) {
          const le = state.buckets[index]!;
          const suffix = base === '' ? `{le="${le}"}` : `${base},le="${le}"}`;
          lines.push(`${name}_bucket${suffix} ${state.counts[index]}`);
        }
        const infSuffix = base === '' ? '{le="+Inf"}' : `${base},le="+Inf"}`;
        lines.push(`${name}_bucket${infSuffix} ${state.count}`);
        lines.push(`${name}_sum${labels} ${state.sum}`);
        lines.push(`${name}_count${labels} ${state.count}`);
      }
    }

    for (const [name, entry] of this.gauges) {
      lines.push(`# HELP ${name} ${entry.help}`, `# TYPE ${name} gauge`);
      for (const [labels, value] of entry.values) lines.push(`${name}${labels} ${value}`);
    }

    const uptime = (Date.now() - this.startedAt) / 1000;
    lines.push(
      '# HELP daex_process_uptime_seconds 进程启动时长',
      '# TYPE daex_process_uptime_seconds gauge',
      `daex_process_uptime_seconds ${uptime.toFixed(3)}`,
    );
    return `${lines.join('\n')}\n`;
  }

  reset(): void {
    this.counters.clear();
    this.histograms.clear();
    this.gauges.clear();
  }
}

/** 进程级单例（app 与测试共用；测试可 reset）。 */
export const metrics = new MetricsRegistry();

/** 归一化路由标签：把 UUID/数字 id 收敛，避免高基数。 */
export function normalizeRoute(url: string): string {
  const path = url.split('?')[0] ?? '/';
  return path
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:n');
}