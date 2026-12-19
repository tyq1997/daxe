import { createHash } from 'node:crypto';
import type { BaselineDiagnosis, MergeDiagnosis, MergeFailureEvidence, MergeFailureStage } from './contracts.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import {
  PatrolBlock, PatrolMergeTestFailure, repositoryKey, verifyMergedProject, withRepositoryWorktree,
} from './repository.ts';

/**
 * TAN-11161：合并验证失败时，用同一验证入口在独立 worktree 校验同一 dev SHA。
 * 只有“候选失败完全被基线失败解释”时才判定为基线问题；其余情况仍按交付回归返修。
 * 诊断结果按 仓库 + 基线 SHA + 环境 缓存，同批事项共用一次基线运行。
 */

// eslint-disable-next-line no-control-regex -- 测试器输出可能带终端颜色控制符，比较前必须剥离。
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

const TEST_HEADERS = [
  /^not ok\s+\d+\s*-\s*(.+?)(?:\s+#.*)?$/,
  /^[✖×]\s+(.+?)(?:\s+\(?[\d.]+\s*m?s\)?)?$/,
  /^●\s+(.+)$/,
];
const ERROR_START = /^(?:(?:[A-Za-z_$][\w$]*)?Error\b|error\b|AssertionError\b|expected\b|Expected\b|Received\b|expect\(|actual\b|actual:|→)/;
const ERROR_META = /^(?:(?:duration_ms|type|location|failureType|code|operator|stack|generatedMessage)\b|(?:expected|actual):|at\s|---|\.\.\.|✔|✓|#|ok\s+\d+)/;

export function stripAnsi(value: string) {
  return value.replace(ANSI, '');
}

/**
 * 规范化错误文本：去掉临时路径、行列号、耗时、哈希与内存地址，保留测试名和断言内容。
 * 候选与基线必须使用同一函数，否则不同机器/目录会制造假回归。
 */
export function normalizeFailureText(value: string) {
  let text = stripAnsi(value).replace(/\r\n?/g, '\n');
  text = text
    .replace(/[A-Za-z]:[\\/][^\s:'"`<>|]+/g, '<path>')
    .replace(/file:\/\/\/[^\s)'"`]+/g, '<path>')
    .replace(/(^|[\s("'`])(\/(?:[\w.@+-]+\/)+[\w.@+-]+)/g, '$1<path>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<time>')
    .replace(/:\d+:\d+\b/g, ':<line>:<column>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<addr>')
    .replace(/\b(?=[a-f0-9]*[a-f])[a-f0-9]{24,64}\b/gi, '<hash>');
  return text.replace(/\s+/g, ' ').trim();
}

function failureHeader(line: string) {
  if (/^✖ (?:failing tests:|(?:apps|scripts|tests|packages)\/\S+\.test\.[cm]?[jt]sx?\s*)$/.test(line)) return;
  for (const pattern of TEST_HEADERS) {
    const match = pattern.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  const fail = /^FAIL\s+(.+)$/.exec(line);
  if (!fail?.[1]) return;
  const name = fail[1].trim();
  // Jest/Vitest 的 FAIL 行可能只包含文件路径；没有用例名时不能当成测试名。
  if (!name.includes(' > ') && /\.(?:[cm]?[jt]sx?|tsx?)$/i.test(name)) return;
  return name;
}

function commandFromDetail(detail: string) {
  return /（([^）]+)）：/.exec(detail)?.[1]?.trim() ?? '';
}

function failureStage(stage: MergeFailureStage | undefined, detail: string): MergeFailureStage {
  if (stage) return stage;
  return detail.includes('依赖安装失败') ? 'install' : 'verify';
}

/**
 * 从常见测试器（node:test/TAP、Vitest、Jest、npm/pnpm 脚本输出）提取用例名与规范化错误。
 * 解析失败时保留整段规范化摘要，比较时退化为整体相等，绝不把未知失败当成基线。
 */
export function parseFailureEvidence(detail: string,
  options: { stage?: MergeFailureStage; command?: string } = {}): MergeFailureEvidence {
  const clean = redactSecrets(stripAnsi(detail).replace(/\r\n?/g, '\n')).trim();
  const lines = clean.split('\n');
  const headers: Array<{ index: number; name: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const name = failureHeader((lines[index] ?? '').trim());
    if (name) headers.push({ index, name });
  }
  const testNames: string[] = [];
  const errors: MergeFailureEvidence['errors'] = [];
  for (let position = 0; position < headers.length; position++) {
    const header = headers[position]!;
    const testName = normalizeFailureText(header.name);
    testNames.push(testName);
    const end = headers[position + 1]?.index ?? lines.length;
    const collected: string[] = [];
    let inBlock = false;
    for (let index = header.index + 1; index < Math.min(end, header.index + 42); index++) {
      const raw = lines[index] ?? '';
      const line = raw.trim();
      if (!line) {
        if (inBlock) inBlock = false;
        continue;
      }
      if (/^error:\s*\|?-?/.test(line)) { inBlock = true; continue; }
      if (inBlock) {
        if (/^\s{0,3}(?:\.{3}|-{3})\s*$/.test(raw)) { inBlock = false; continue; }
        if (/^\s{0,3}\w+:\s/.test(raw) && !/^\s{4,}/.test(raw)) { inBlock = false; continue; }
        if (collected.length < 8) collected.push(line);
        continue;
      }
      if (ERROR_META.test(line)) continue;
      if (ERROR_START.test(line) || /\b(?:expected|actual|received)\b/i.test(line) || /!==|===|→/.test(line)) {
        if (collected.length < 8 && !/^(?:at\s|❯)/.test(line)) collected.push(line);
      }
    }
    if (collected.length) {
      const text = collected.join('\n');
      errors.push({ test: testName, text, signature: normalizeFailureText(text) });
    }
  }

  if (!errors.length) {
    // 没有用例头时只接受明确的错误块，避免把成功输出或版本横幅当成失败证据。
    const blocks = [...clean.matchAll(/^\s*error:\s*\|?-?\s*\n((?:^\s{4,}.*\n?)+)/gm)]
      .map((match) => normalizeFailureText(match[1] ?? ''))
      .filter(Boolean)
      .slice(-5);
    const explicit = lines
      .map((line) => line.trim())
      .filter((line) => ERROR_START.test(line) && !ERROR_META.test(line))
      .map(normalizeFailureText)
      .filter(Boolean)
      .slice(-5);
    // 本仓 verify 先跑 typecheck/lint；把编译器错误码与规则错误也做成可比较签名，
    // 避免整段构建输出里无关行变化导致误判为候选回归。
    const diagnostics = lines.flatMap((line) => {
      const manifest = /\b(ERR_PNPM_(?:OUTDATED_LOCKFILE|BROKEN_LOCKFILE|NO_LOCKFILE|LOCKFILE_CONFIG_MISMATCH|INVALID_PACKAGE_JSON|WORKSPACE_PKG_NOT_FOUND)\b.*)/.exec(line);
      if (manifest) return [normalizeFailureText(manifest[1]!)];
      const typescript = /error (TS\d+):\s*(.+)$/.exec(line.trim());
      if (typescript) return [normalizeFailureText(typescript[1] + ': ' + typescript[2])];
      const lint = /^\s*\d+:\d+\s+error\s{2,}(.+)$/.exec(line);
      return lint?.[1] ? [normalizeFailureText('lint: ' + lint[1])] : [];
    }).filter(Boolean);
    for (const signature of [...new Set([...blocks, ...explicit, ...diagnostics])]) {
      if (signature) errors.push({ test: '', text: signature, signature });
    }
  }

  const uniqueTests = [...new Set(testNames.filter(Boolean))];
  const signature = normalizeFailureText(errors.length
    ? errors.map(({ signature }) => signature).join('\n')
    : clean.slice(-4000));
  return {
    stage: failureStage(options.stage, clean),
    command: options.command?.trim() || commandFromDetail(clean),
    testNames: uniqueTests,
    errors,
    signature,
    evidence: clean.length <= 1600 ? clean : clean.slice(0, 500) + '\n…\n' + clean.slice(-1080),
  };
}

export function parseMergeFailure(error: PatrolMergeTestFailure): MergeFailureEvidence {
  return parseFailureEvidence(error.diagnosticOutput ?? error.message, { stage: error.stage, command: error.command });
}

/** pnpm 的 Scope / Lockfile 横幅和进程退出码都不能证明代码有错。 */
export function inconclusiveInstall(evidence?: MergeFailureEvidence) {
  return evidence?.stage === 'install' && !evidence.testNames.length && !evidence.errors.length;
}

/**
 * 候选失败与基线失败的对照：所有候选用例/错误都必须能在基线找到，才归因为基线；
 * 只要出现一个基线没有的用例或规范化错误，就是本次交付引入的回归。
 */
export function compareMergeFailure(candidate: MergeFailureEvidence, baseline: BaselineDiagnosis) {
  const baselineEvidence = baseline.evidence;
  const baselineTests = new Set(baselineEvidence?.testNames ?? []);
  const baselineSignatures = new Set((baselineEvidence?.errors ?? []).map(({ signature }) => signature));
  const matchedTests = candidate.testNames.filter((test) => baselineTests.has(test));
  const candidateOnlyTests = candidate.testNames.filter((test) => !baselineTests.has(test));
  const matchedErrors = candidate.errors.filter(({ signature }) => baselineSignatures.has(signature));
  const candidateOnlyErrors = candidate.errors.filter(({ signature }) => !baselineSignatures.has(signature));
  const hasParsedFailure = candidate.testNames.length > 0 || candidate.errors.length > 0;
  const sameOverall = Boolean(baselineEvidence?.signature && candidate.signature === baselineEvidence.signature);
  const baselineHasErrors = (baselineEvidence?.errors.length ?? 0) > 0;
  // 基线有错误正文而候选没解析出来时，不能只凭用例同名就归因基线；必须整段摘要一致。
  const errorsCovered = candidate.errors.length > 0
    ? matchedErrors.length > 0
    : sameOverall || !baselineHasErrors;
  const explained = hasParsedFailure
    ? candidateOnlyTests.length === 0 && candidateOnlyErrors.length === 0 && errorsCovered
    : sameOverall;
  const uncertain = inconclusiveInstall(candidate) || inconclusiveInstall(baselineEvidence);
  const verdict: MergeDiagnosis['verdict'] = uncertain || baseline.outcome === 'environment' ? 'environment'
    : baseline.outcome === 'red' && candidate.stage === baselineEvidence?.stage && explained ? 'baseline' : 'candidate';
  return {
    verdict,
    matchedTests,
    candidateOnlyTests,
    matchedErrors: matchedErrors.length,
    baselineOnlyErrors: (baselineEvidence?.errors ?? []).filter(({ signature }) =>
      !candidate.errors.some((error) => error.signature === signature)).length,
  };
}

/** 没有用例名时按整段失败摘要聚合；同一仓库同类错误只会得到一条修复记录。 */
export function baselineIssueGroups(evidence: MergeFailureEvidence | undefined) {
  if (!evidence || inconclusiveInstall(evidence)) return [] as Array<{ signature: string; text: string; tests: string[] }>;
  const groups = new Map<string, { text: string; tests: Set<string> }>();
  for (const error of evidence.errors) {
    const signature = error.signature || normalizeFailureText(error.text);
    if (!signature) continue;
    const group = groups.get(signature) ?? { text: error.text, tests: new Set<string>() };
    if (error.test) group.tests.add(error.test);
    groups.set(signature, group);
  }
  if (!groups.size) {
    for (const test of evidence.testNames) {
      const signature = 'test:' + normalizeFailureText(test);
      if (signature !== 'test:') groups.set(signature, { text: test, tests: new Set([test]) });
    }
  }
  if (!groups.size && evidence.signature) {
    groups.set(evidence.signature, { text: evidence.evidence, tests: new Set<string>() });
  }
  return [...groups].map(([signature, group]) => ({
    signature: signature.slice(0, 4000),
    text: group.text.slice(0, 4000),
    tests: [...group.tests],
  }));
}

function environmentKey(command: string) {
  return createHash('sha256').update(JSON.stringify([
    'diagnostic-output-v2', process.platform, process.arch, process.version, process.env['CI'] === 'true',
    process.env['npm_config_user_agent'] ?? '', command,
  ])).digest('hex').slice(0, 16);
}

export function diagnosisKey(repository: string, base: string, command: string, files?: string[]) {
  const environment = environmentKey(command + '\n' + JSON.stringify(files ?? []));
  return {
    key: createHash('sha256').update(repository + '\n' + base + '\n' + environment).digest('hex'),
    environment,
  };
}

const baselineRuns = new Map<string, Promise<BaselineDiagnosis>>();

/** 测试或人工恢复时清空进程内缓存；持久化记录仍保留在数据库中。 */
export function clearMergeDiagnosisCache() {
  baselineRuns.clear();
}

/** 只让指定诊断失效，用于同 SHA 的环境恢复重试。 */
export function forgetMergeDiagnosis(key: string) {
  baselineRuns.delete(key);
}

async function runBaseline(input: {
  repo: string;
  root: string;
  base: string;
  repository: string;
  key: string;
  environment: string;
  files?: string[];
  verify: (path: string, base: string, signal?: AbortSignal, files?: string[]) => Promise<unknown>;
  signal?: AbortSignal;
  now: () => Date;
}): Promise<BaselineDiagnosis> {
  const at = input.now().toISOString();
  try {
    await withRepositoryWorktree(input.repo, input.root, input.base,
      (path) => input.verify(path, input.base, input.signal, input.files));
    return { key: input.key, repositoryKey: input.repository, base: input.base,
      environment: input.environment, outcome: 'green', cached: false, at };
  } catch (error) {
    input.signal?.throwIfAborted();
    const evidence = error instanceof PatrolMergeTestFailure ? parseMergeFailure(error)
      : parseFailureEvidence(error instanceof Error ? error.message : String(error));
    const environment = error instanceof PatrolBlock || inconclusiveInstall(evidence);
    return {
      key: input.key, repositoryKey: input.repository, base: input.base,
      environment: input.environment, outcome: environment ? 'environment' : 'red',
      evidence,
      cached: false, at,
    };
  }
}

export async function diagnoseMergeFailure(input: {
  repo: string;
  root: string;
  base: string;
  candidate: PatrolMergeTestFailure;
  verify?: (path: string, base: string, signal?: AbortSignal, files?: string[]) => Promise<unknown>;
  restore?: (repository: string, environment: string, key: string) => BaselineDiagnosis | undefined;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<MergeDiagnosis> {
  const repository = await repositoryKey(input.repo);
  const candidate = parseMergeFailure(input.candidate);
  const files = input.candidate.failedFiles;
  const identity = diagnosisKey(repository, input.base, candidate.command, files);
  // 无可比证据时不再跑第二次安装，也不覆盖同 SHA 已有的有效基线诊断。
  if (inconclusiveInstall(candidate)) {
    const at = (input.now ?? (() => new Date()))().toISOString();
    const baseline: BaselineDiagnosis = { key: identity.key, repositoryKey: repository, base: input.base,
      environment: identity.environment, outcome: 'environment', cached: false, at };
    return { ...compareMergeFailure(candidate, baseline), base: input.base, repositoryKey: repository,
      key: identity.key, command: candidate.command, candidate, baseline, baselineIssues: [], at };
  }
  let pending = baselineRuns.get(identity.key);
  if (!pending) {
    const restored = input.restore?.(repository, identity.environment, identity.key);
    if (restored?.outcome === 'red' && !inconclusiveInstall(restored.evidence)) pending = Promise.resolve(restored);
  }
  const cached = Boolean(pending);
  if (!pending) {
    pending = runBaseline({ repo: input.repo, root: input.root, base: input.base, repository,
      key: identity.key, environment: identity.environment, files,
      verify: input.verify ?? ((path, base, signal, diagnosticFiles) => verifyMergedProject(path, base, signal, { diagnosticFiles })),
      signal: input.signal, now: input.now ?? (() => new Date()) });
    baselineRuns.set(identity.key, pending);
    if (baselineRuns.size > 128) baselineRuns.delete(baselineRuns.keys().next().value!);
    void pending.catch(() => {
      if (baselineRuns.get(identity.key) === pending) baselineRuns.delete(identity.key);
    });
  }
  const baseline = { ...await pending, cached };
  if (baseline.outcome === 'environment') baselineRuns.delete(identity.key);
  const compared = compareMergeFailure(candidate, baseline);
  return {
    ...compared, targeted: Boolean(files?.length),
    base: input.base,
    repositoryKey: repository,
    key: identity.key,
    command: candidate.command,
    candidate,
    baseline,
    baselineIssues: [],
    at: (input.now ?? (() => new Date()))().toISOString(),
  };
}
