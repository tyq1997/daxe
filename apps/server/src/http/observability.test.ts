import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../app.ts';
import { MetricsRegistry, normalizeRoute } from '../lib/metrics.ts';

const AUTH = 'metrics-token';

/**
 * 最小 Prometheus 文本校验（对应 promlint 的 duplicate 检查）：
 * - 同一 metric 的 HELP/TYPE 只能出现一次；
 * - 同一 name+labels 的样本只能出现一次。
 * 返回重复项列表（空 = 合法）。
 */
function duplicateMetricDiagnostics(text: string): string[] {
  const helpSeen = new Set<string>();
  const typeSeen = new Set<string>();
  const samples = new Map<string, number>();
  const problems: string[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('# HELP ')) {
      const name = line.split(' ')[2] ?? '';
      if (helpSeen.has(name)) problems.push(`duplicate HELP ${name}`);
      helpSeen.add(name);
      continue;
    }
    if (line.startsWith('# TYPE ')) {
      const name = line.split(' ')[2] ?? '';
      if (typeSeen.has(name)) problems.push(`duplicate TYPE ${name}`);
      typeSeen.add(name);
      continue;
    }
    if (line.startsWith('#')) continue;

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+/.exec(line);
    if (!match) {
      problems.push(`unparsable sample: ${line.slice(0, 80)}`);
      continue;
    }
    const key = `${match[1]}${match[2] ?? ''}`;
    const count = (samples.get(key) ?? 0) + 1;
    samples.set(key, count);
    if (count > 1) problems.push(`duplicate sample ${key}`);
  }

  return problems;
}

test('metrics：计数/直方图/Prometheus 文本格式', () => {
  const registry = new MetricsRegistry();
  registry.counter('daex_http_requests_total', 'HTTP 请求数', { method: 'GET', route: '/api/x', status: '200' });
  registry.counter('daex_http_requests_total', 'HTTP 请求数', { method: 'GET', route: '/api/x', status: '200' });
  assert.equal(registry.counterValue('daex_http_requests_total', { method: 'GET', route: '/api/x', status: '200' }), 2);

  registry.observe('daex_http_request_duration_seconds', '耗时', 0.03, { route: '/api/x' });
  registry.observe('daex_http_request_duration_seconds', '耗时', 0.3, { route: '/api/x' });
  const histogram = registry.histogram('daex_http_request_duration_seconds', { route: '/api/x' });
  assert.equal(histogram?.count, 2);
  assert.equal(histogram?.counts.at(-1), 2, '+Inf 桶等于总次数');

  const text = registry.render();
  assert.match(text, /# TYPE daex_http_requests_total counter/);
  assert.match(text, /daex_http_requests_total\{method="GET",route="\/api\/x",status="200"\} 2/);
  assert.match(text, /daex_http_request_duration_seconds_bucket\{route="\/api\/x",le="0.05"\} 1/);
  assert.match(text, /daex_process_uptime_seconds/);
});

test('normalizeRoute：UUID/数字 id 收敛，避免高基数', () => {
  assert.equal(
    normalizeRoute('/api/issues/11111111-2222-3333-4444-555555555555?x=1'),
    '/api/issues/:id',
  );
  assert.equal(normalizeRoute('/api/runs/42'), '/api/runs/:n');
  assert.equal(normalizeRoute('/health'), '/health');
});

test('HTTP：request-id 透传/生成，限流 429，/metrics 文本', async (t) => {
  const registry = new MetricsRegistry();
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    observability: { registry, rateLimit: { windowMs: 60_000, max: 2 } },
  });
  t.after(() => void app.close());

  const first = await app.inject({ method: 'GET', url: '/api/issues', headers: { 'x-daex-token': AUTH } });
  assert.equal(first.statusCode, 200, first.body);
  assert.ok(first.headers['x-request-id'], '应生成 x-request-id');

  const passthrough = await app.inject({
    method: 'GET',
    url: '/api/issues',
    headers: { 'x-daex-token': AUTH, 'x-request-id': 'req-fixed-1' },
  });
  assert.equal(passthrough.headers['x-request-id'], 'req-fixed-1');

  const limited = await app.inject({ method: 'GET', url: '/api/issues', headers: { 'x-daex-token': AUTH } });
  assert.equal(limited.statusCode, 429, limited.body);
  assert.equal(limited.json().error.code, 'RATE_LIMITED');
  assert.ok(limited.headers['retry-after']);

});

test('HTTP：/metrics 需 METRICS_TOKEN，500 计数可被采集', async (t) => {
  const registry = new MetricsRegistry();
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      METRICS_TOKEN: 'scrape-token',
      DAEX_ENABLE_DEBUG_ROUTES: '1',
    },
    observability: { registry, rateLimit: false },
  });
  t.after(() => void app.close());

  const boom = await app.inject({ method: 'POST', url: '/debug/boom', headers: { 'x-daex-token': AUTH } });
  assert.equal(boom.statusCode, 500, boom.body);

  const denied = await app.inject({ method: 'GET', url: '/metrics' });
  assert.equal(denied.statusCode, 401);

  const ok = await app.inject({
    method: 'GET',
    url: '/metrics',
    headers: { 'x-daex-token': 'scrape-token' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.match(ok.body, /daex_http_requests_total\{method="POST",route="\/debug\/boom",status="500"\} 1/);
  assert.match(ok.body, /daex_errors_total\{code="5xx",route="\/debug\/boom"\} 1/);
});

test('/metrics 输出无重复样本/HELP（Prometheus 可解析）', async (t) => {
  const registry = new MetricsRegistry();
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    observability: { registry, rateLimit: false, dbPath: 'C:/nonexistent/daex.db' },
  });
  t.after(() => void app.close());

  // 打一点流量，确保 histogram/counter 都有样本
  await app.inject({ method: 'GET', url: '/health' });
  await app.inject({ method: 'GET', url: '/api/issues?limit=1', headers: { 'x-daex-token': AUTH } });

  const res = await app.inject({ method: 'GET', url: '/metrics' });
  assert.equal(res.statusCode, 200, res.body);

  assert.deepEqual(duplicateMetricDiagnostics(res.body), []);
  assert.match(res.body, /daex_process_uptime_seconds/);
  // RSS 来自 gauge（/metrics 里写入），只能出现一次
  const rssSamples = res.body
    .split('\n')
    .filter((line) => line.startsWith('daex_process_resident_memory_bytes '));
  assert.equal(rssSamples.length, 1, `RSS 样本应只有 1 条，实际 ${rssSamples.length}`);
  const rssHelp = res.body.split('\n').filter((line) => line.startsWith('# HELP daex_process_resident_memory_bytes'));
  assert.equal(rssHelp.length, 1, 'RSS HELP 应只有 1 条');
});

test('重复样本检测器本身有效（负例自检）', () => {
  const broken = [
    '# HELP m a',
    '# TYPE m gauge',
    'm{x="1"} 1',
    'm{x="1"} 2',
    '# HELP m a',
  ].join('\n');
  const problems = duplicateMetricDiagnostics(broken);
  assert.ok(problems.some((item) => item.includes('duplicate sample')));
  assert.ok(problems.some((item) => item.includes('duplicate HELP')));
});
