/**
 * TAN-11195：把不同测试运行器的输出归一成结构化报告。
 *
 * 只做纯文本解析，不执行命令、不读文件；服务层负责把真实命令、退出码与耗时传进来。
 * 解析不到的字段保留 null，绝不用 0 或“通过”冒充未知状态。
 */

export type TestFailure = {
  test: string;
  message: string;
  stack?: string;
};

export type TestReportSummary = {
  command: string | null;
  exitCode: number | null;
  durationMs: number | null;
  total: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  status: 'passed' | 'failed' | 'unknown';
  failures: TestFailure[];
  outputExcerpt?: string;
  startedAt?: string;
  finishedAt?: string;
};

export type TestReportInput = {
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  text?: string | null;
  startedAt?: string;
  finishedAt?: string;
};

const countPatterns = [
  // node:test / tap 汇总：ℹ tests 5 / # tests 5
  { key: 'total', pattern: /(?:^|\n)\s*(?:ℹ|#)\s*tests\s+(\d+)\s*(?:\n|$)/i },
  { key: 'passed', pattern: /(?:^|\n)\s*(?:ℹ|#)\s*pass\s+(\d+)\s*(?:\n|$)/i },
  { key: 'failed', pattern: /(?:^|\n)\s*(?:ℹ|#)\s*fail\s+(\d+)\s*(?:\n|$)/i },
  { key: 'skipped', pattern: /(?:^|\n)\s*(?:ℹ|#)\s*(?:skipped|cancelled)\s+(\d+)\s*(?:\n|$)/i },
  // vitest / jest：Tests  2 failed | 8 passed (10)
  { key: 'total', pattern: /Tests?\s+(?:[\d]+\s+\w+\s*\|\s*)*\d+\s+\w+\s*\((\d+)\)/i },
  { key: 'passed', pattern: /Tests?\s+.*?(\d+)\s+passed/i },
  { key: 'failed', pattern: /Tests?\s+.*?(\d+)\s+failed/i },
] as const;

function firstNumber(text: string, pattern: RegExp): number | null {
  const match = pattern.exec(text);
  return match?.[1] ? Number(match[1]) : null;
}

function failureBlocks(text: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = text.split(/\r?\n/);
  const tap = /^(?:not ok|✖)\s+(?:\d+\s*-\s*)?(.+)$/;
  const vitestFail = /^\s*FAIL\s+(.+)$/;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const match = tap.exec(line) ?? vitestFail.exec(line);
    if (!match) continue;
    const test = (match[1] ?? '未命名用例').trim().slice(0, 300);
    const context: string[] = [];
    for (let next = index + 1; next < Math.min(lines.length, index + 24); next++) {
      const candidate = lines[next] ?? '';
      if (/^(?:not ok|✖|ok \d+|# (?:tests|pass|fail)|ℹ (?:tests|pass|fail)|FAIL\b)/.test(candidate)) break;
      if (candidate.trim()) context.push(candidate.trimEnd());
    }
    const joined = context.join('\n');
    const messageLine = context.find((candidate) =>
      /(?:Error|AssertionError|TypeError|RangeError|expected|actual|无法|失败|不匹配)/i.test(candidate));
    failures.push({
      test,
      message: (messageLine ?? joined.split('\n')[0] ?? '用例失败（未解析到错误信息）').slice(0, 500),
      ...(joined ? { stack: joined.slice(0, 1500) } : {}),
    });
    if (failures.length >= 20) break;
  }
  return failures;
}

export function buildTestReport(input: TestReportInput): TestReportSummary {
  const text = input.text ?? '';
  let total = firstNumber(text, countPatterns.find((item) => item.key === 'total')!.pattern);
  let passed = firstNumber(text, countPatterns.find((item) => item.key === 'passed')!.pattern);
  let failed = firstNumber(text, countPatterns.find((item) => item.key === 'failed')!.pattern);
  let skipped = firstNumber(text, countPatterns.find((item) => item.key === 'skipped')!.pattern);
  // 多个运行器/多次重试会输出多段汇总：按出现顺序取最后一段更接近最终结果。
  const last = (key: string): number | null => {
    const pattern = countPatterns.find((item) => item.key === key)!.pattern;
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const value = [...text.matchAll(new RegExp(pattern.source, flags))].at(-1)?.[1];
    return value === undefined ? null : Number(value);
  };
  total = last('total') ?? total;
  passed = last('passed') ?? passed;
  failed = last('failed') ?? failed;
  skipped = last('skipped') ?? skipped;
  if (total === null && (passed !== null || failed !== null)) {
    total = (passed ?? 0) + (failed ?? 0) + (skipped ?? 0);
  }
  const failures = failureBlocks(text);
  const exitCode = input.exitCode ?? null;
  const status = failed && failed > 0 ? 'failed'
    : exitCode !== null ? (exitCode === 0 ? 'passed' : 'failed')
      : failures.length ? 'failed' : 'unknown';
  // eslint-disable-next-line no-control-regex -- 清理终端 ANSI 颜色码
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '').trim();
  return {
    command: input.command?.trim() || null,
    exitCode,
    durationMs: input.durationMs ?? null,
    total,
    passed,
    failed,
    skipped,
    status,
    failures,
    ...(clean ? { outputExcerpt: clean.slice(-2000) } : {}),
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    ...(input.finishedAt ? { finishedAt: input.finishedAt } : {}),
  };
}

/** 从验证事件的简短 detail 构造报告；没有输出时也保留状态与耗时。 */
export function reportFromVerification(input: {
  status?: 'running' | 'passed' | 'failed';
  detail?: string;
  startedAt?: string;
  finishedAt?: string;
  command?: string | null;
}): TestReportSummary | null {
  if (!input.status && !input.detail) return null;
  const durationMs = input.startedAt && input.finishedAt
    ? Math.max(0, Date.parse(input.finishedAt) - Date.parse(input.startedAt))
    : null;
  const report = buildTestReport({
    command: input.command ?? null,
    exitCode: input.status === 'passed' ? 0 : input.status === 'failed' ? 1 : null,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    text: input.detail ?? '',
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    ...(input.finishedAt ? { finishedAt: input.finishedAt } : {}),
  });
  if (input.status === 'running') report.status = 'unknown';
  return report;
}
