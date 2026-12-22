import { resolve } from 'node:path';

/**
 * TAN-11164：按仓库 + 变更文件预估轮巡重叠，只对「同仓同一文件」的高风险组合错峰。
 *
 * 三条边界：
 * 1. 预估只用于排队，不代替真实 Git 合并、测试和冲突返修；等待超限即放行。
 * 2. 仓库地址先规范化，跨仓库同名文件绝不算重叠。
 * 3. 事项没有声明目标文件/模块时不按整仓加锁，避免信息不足把整仓串行化。
 */
export const DEFAULT_OVERLAP_WAIT_MS = 30 * 60_000;

export type OverlapUnknown = 'repository' | 'files';
export type OverlapRisk = 'none' | 'medium' | 'high';
export type OverlapDecision = 'admit' | 'stagger' | 'forced';

export type ChangeSurface = {
  teamId: string;
  issueId: string;
  identifier: string;
  repository: string | null;
  files: string[];
  directories: string[];
  modules: string[];
  coreFiles: string[];
  unknown: OverlapUnknown[];
  evidence: string;
};

export type OverlapHolder = {
  teamId: string;
  issueId: string;
  identifier: string;
  repository: string;
  files: string[];
  directories: string[];
  modules: string[];
  coreFiles: string[];
  since: number;
};

export type OverlapVerdict = {
  decision: OverlapDecision;
  risk: OverlapRisk;
  repository: string | null;
  sharedFiles: string[];
  sharedModules: string[];
  sharedCoreFiles: string[];
  holders: Array<{ issueId: string; identifier: string; files: string[] }>;
  reason: string;
  reevaluate: string;
  waitedMs: number;
  waitLimitMs: number;
  firstWait: boolean;
  /** 预估结论不是正确性判定；真实合并与测试仍是最终闸门。 */
  predictedOnly: true;
  unknown: OverlapUnknown[];
};

const codeExtensions = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'json', 'jsonl', 'md', 'mdx',
  'txt', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'sql', 'css', 'scss',
  'less', 'html', 'vue', 'svelte', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'gradle', 'xml', 'sh', 'bash', 'ps1', 'bat', 'cmd', 'lock', 'snap', 'proto',
  'graphql', 'gql', 'prisma', 'dart', 'swift', 'php', 'cs', 'csv',
]);
const coreBasenames = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'yarn.lock', 'npm-shrinkwrap.json', 'tsconfig.json', 'tsconfig.base.json',
  'turbo.json', '.npmrc', 'schema.ts', 'contracts.ts',
]);
const rootFiles = new Set(['dockerfile', 'makefile', 'procfile']);
const pathPattern =
  /(?:^|[\s(（[【"'`*:：，,、])((?:\.{0,2}\/)?(?:[\w.@+-]+\/)+[\w.@+.-]*\/?)(?=$|[\s)）]】"'`*，,。;；:：<>#?])/g;
const moduleLabel = /(?:模块划分|涉及模块|所属模块|模块)\s*[:：]\s*(.+)$/i;
const coreLabel = /核心|共享|公共|契约/;
const headingPattern = /^\s*(#{1,6})\s+(.+?)\s*$/;
const referenceHeadingPattern =
  /(?:UI\s*与交互设计|设计基准|设计参考|设计规范|参考资料|参考文档|参考设计|背景与参考|前置参考|Design\s+Ref(?:erence)?s?|References?)/i;
const prototypeReferenceLinePattern = /^\s*(?:[-*+]\s+)?(?:\*\*离线原型\*\*|离线原型)(?:\s|[:：]|$)/;
const explicitTargetLinePattern = /(?:目标文件|已知变更路径|变更文件|修改文件|改动文件|涉及文件)\s*[:：]/;
const referenceDocPrefixPattern = /^docs\/(?:design|ui-reference|adr|rfc|specs|patrol-dashboard)\//;
const readOnlyIntroPattern =
  /(?:严格按(?:照)?|按照|按设计稿|遵循|严格符合|符合|对照|参考|查阅|详见|参见|见|复用|沿用|只读|禁止修改|不要修改|无需修改|read-only|reference|according to|follow(?:ing)?|reuse|see)\s*$/i;
const readOnlyListIntroPattern =
  /(?:严格按(?:照)?|按照|遵循|符合|对照|参考|查阅|详见|复用|沿用|只读)\s+[^，,。；;]*(?:和|与|、|及|and)\s*$/i;
const readOnlyDocLabelPattern =
  /(?:设计总纲|模块详细规范|可视化交互原型|设计规范|参考文档|参考资料|设计稿|原型文件|已提前定稿|无需重新设计)/;
const writeIntentPattern =
  /(?:目标文件|已知变更路径|变更文件|修改文件|改动文件|修改|编辑|更新|改造|扩展|新增|新建|创建|写入|输出|生成|补充|编写|完善|重写|重构|修复|删除|重命名|edit|update|modify|create|add|write|extend|delete)/i;
const docWriteSuffixPattern =
  /^\s*[`"'》」】)）]?\s*(?:中|里|内)?\s*(?:修改|编辑|更新|改造|扩展|新增|新建|创建|写入|输出|补充|编写|删除)/;
const maxPaths = 200;

const normalizeRemotePath = (value: string) => {
  const path = value
    .replace(/^\/+/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return path || null;
};

/**
 * 规范化仓库身份：同一远端的 HTTPS/SSH 写法、同一本机路径的大小写与分隔符都应得到同一键。
 * 这里只做地址层面的规范化，不访问 Git；真正的仓库身份仍由 repositoryKey 在合并时核对。
 */
export function normalizeRepositoryAddress(address: string | null | undefined): string | null {
  const raw = address?.trim();
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) {
    return 'path:' + resolve(raw).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  }
  const scp = /^(?:[^@/\s]+@)?([\w.-]+):(.+)$/.exec(raw);
  if (scp && !raw.includes('://')) {
    const path = normalizeRemotePath(scp[2]!);
    return path ? `git:${scp[1]!.toLowerCase()}/${path}` : null;
  }
  if (/^(?:https?|ssh|git):\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol) || !url.hostname) return null;
      const path = normalizeRemotePath(url.pathname);
      if (!path) return null;
      return `git:${url.hostname.toLowerCase()}${url.port ? ':' + url.port : ''}/${path}`;
    } catch {
      return null;
    }
  }
  return 'path:' + resolve(raw).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
};

const stripToken = (value: string) =>
  value
    .replace(/^[\s(（[【"'`*]+/, '')
    .replace(/[\s)）]】"'`*，,。;；:：<>]+$/, '')
    .replace(/#[^/\s]+$/, '');

const clauseBefore = (line: string, tokenStart: number) => {
  const prefix = line.slice(0, tokenStart);
  const boundary = Math.max(
    prefix.lastIndexOf('。'),
    prefix.lastIndexOf('；'),
    prefix.lastIndexOf(';'),
    prefix.lastIndexOf('，'),
    prefix.lastIndexOf(','),
    prefix.lastIndexOf('（'),
    prefix.lastIndexOf('('),
    prefix.lastIndexOf('\n'),
  );
  return prefix.slice(boundary + 1).replace(/[`"'《「【(\s：:]+$/, '');
};

const isReadOnlyMention = (
  line: string,
  tokenStart: number,
  tokenEnd: number,
  normalizedPath: string,
  inReferenceSection: boolean,
) => {
  if (inReferenceSection && !explicitTargetLinePattern.test(line)) return true;
  const before = clauseBefore(line, tokenStart);
  if (readOnlyIntroPattern.test(before)) return true;
  if (!writeIntentPattern.test(before) && readOnlyListIntroPattern.test(before)) return true;
  if (referenceDocPrefixPattern.test(normalizedPath)) {
    if (explicitTargetLinePattern.test(line)) return false;
    if (readOnlyDocLabelPattern.test(line)) return true;
    const after = line.slice(tokenEnd, tokenEnd + 32);
    if (writeIntentPattern.test(before) || docWriteSuffixPattern.test(after)) return false;
    return true;
  }
  return false;
};

const classifyPath = (token: string): { kind: 'file'; value: string; core: boolean } |
  { kind: 'directory'; value: string } | null => {
  const cleaned = stripToken(token);
  if (!cleaned) return null;
  if (/^(?:https?|ssh|git|file):/i.test(cleaned) || cleaned.startsWith('//')) return null;
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('/') || cleaned.startsWith('../')) return null;
  const value = cleaned
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '');
  const trailing = value.endsWith('/');
  const trimmed = value.replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 300) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2 || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  const normalized = segments.join('/').toLowerCase();
  if (trailing) return { kind: 'directory', value: normalized };
  const last = segments.at(-1)!.toLowerCase();
  const dot = last.lastIndexOf('.');
  const extension = dot >= 0 ? last.slice(dot + 1) : '';
  if (codeExtensions.has(extension) || coreBasenames.has(last) || rootFiles.has(last)) {
    return { kind: 'file', value: normalized, core: coreBasenames.has(last) || rootFiles.has(last) };
  }
  return { kind: 'directory', value: normalized };
};

export function extractChangePaths(text: string) {
  const files = new Set<string>();
  const directories = new Set<string>();
  const modules = new Set<string>();
  const coreFiles = new Set<string>();
  let referenceHeadingLevel: number | null = null;
  const add = (
    token: string,
    core: boolean,
    line: string,
    tokenStart: number,
    tokenEnd: number,
    inReferenceSection: boolean,
  ) => {
    const classified = classifyPath(token);
    if (!classified) return;
    if (isReadOnlyMention(line, tokenStart, tokenEnd, classified.value, inReferenceSection)) return;
    if (classified.kind === 'file') {
      files.add(classified.value);
      if (core || classified.core) coreFiles.add(classified.value);
    } else {
      directories.add(classified.value);
      const last = classified.value.split('/').at(-1);
      if (last) modules.add(last);
    }
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replaceAll('\\', '/');
    const heading = headingPattern.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (referenceHeadingPattern.test(heading[2]!)) {
        referenceHeadingLevel = level;
        continue;
      }
      if (referenceHeadingLevel !== null && level <= referenceHeadingLevel) {
        referenceHeadingLevel = null;
      }
    }
    const inReferenceSection = referenceHeadingLevel !== null || prototypeReferenceLinePattern.test(line);
    const core = coreLabel.test(line);
    for (const match of line.matchAll(pathPattern)) {
      if (!match[1] || match.index === undefined) continue;
      const offset = match[0].indexOf(match[1]);
      const start = match.index + (offset >= 0 ? offset : 0);
      add(match[1], core, line, start, start + match[1].length, inReferenceSection);
    }
    for (const match of line.matchAll(/`([^`\n]{1,300})`/g)) {
      if (!match[1] || match.index === undefined) continue;
      add(match[1], core, line, match.index, match.index + match[0].length, inReferenceSection);
    }
    if (inReferenceSection) continue;
    const labeled = moduleLabel.exec(line);
    if (labeled) {
      for (const token of labeled[1]!.split(/[,，、;；\s]+/)) {
        const name = stripToken(token).toLowerCase();
        if (name.length >= 2 && name.length <= 80 && !name.includes('/') && !/[：:]/.test(name)) {
          modules.add(name);
        }
      }
    }
  }
  return {
    files: [...files].slice(0, maxPaths),
    directories: [...directories].slice(0, maxPaths),
    modules: [...modules].slice(0, maxPaths),
    coreFiles: [...coreFiles].slice(0, maxPaths),
  };
}

export type SurfaceInput = {
  teamId: string;
  issueId: string;
  identifier: string;
  title?: string;
  description?: string | null;
  repository?: string | null;
  /** 已知变更路径，例如合并冲突清单或上一轮工作树 diff；与正文提取结果取并集。 */
  knownFiles?: string[];
  knownModules?: string[];
};

export function changeSurface(input: SurfaceInput): ChangeSurface {
  const text = [input.title ?? '', input.description ?? ''].join('\n');
  const extracted = extractChangePaths(text);
  const files = new Set(extracted.files);
  const directories = new Set(extracted.directories);
  const modules = new Set(extracted.modules);
  const coreFiles = new Set(extracted.coreFiles);
  for (const token of input.knownFiles ?? []) {
    const classified = classifyPath(token);
    if (classified?.kind === 'file') files.add(classified.value);
    else if (classified?.kind === 'directory') directories.add(classified.value);
  }
  for (const module of input.knownModules ?? []) {
    const name = module.trim().toLowerCase();
    if (name.length >= 2 && name.length <= 80 && !name.includes('/')) modules.add(name);
  }
  const repository = normalizeRepositoryAddress(input.repository);
  const unknown: OverlapUnknown[] = [];
  if (!repository) unknown.push('repository');
  if (!files.size && !directories.size && !modules.size && !coreFiles.size) unknown.push('files');
  return {
    teamId: input.teamId,
    issueId: input.issueId,
    identifier: input.identifier,
    repository,
    files: [...files].slice(0, maxPaths),
    directories: [...directories].slice(0, maxPaths),
    modules: [...modules].slice(0, maxPaths),
    coreFiles: [...coreFiles].slice(0, maxPaths),
    unknown,
    evidence: files.size
      ? `声明/已知文件 ${files.size} 个`
      : directories.size
        ? `只声明目录 ${directories.size} 个`
        : '未声明变更路径',
  };
}

const parentDirectory = (file: string) => {
  const slash = file.lastIndexOf('/');
  return slash > 0 ? file.slice(0, slash) : undefined;
};

const commonDirectory = (left: string, right: string) => {
  const a = left.split('/');
  const b = right.split('/');
  const common: string[] = [];
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) break;
    common.push(a[index]!);
  }
  return { value: common.join('/'), depth: common.length };
};

/** 同模块/同目录只作为低风险提示；真正排队只认同一文件。 */
export function sharedModules(
  left: Pick<ChangeSurface, 'files' | 'directories' | 'modules'>,
  right: Pick<ChangeSurface, 'files' | 'directories' | 'modules'>,
) {
  const shared = new Set<string>();
  for (const module of left.modules) {
    if (right.modules.includes(module)) shared.add('module:' + module);
    for (const directory of right.directories) {
      if (directory.split('/').includes(module)) shared.add('module:' + module);
    }
    for (const file of right.files) {
      if (parentDirectory(file)?.split('/').includes(module)) shared.add('module:' + module);
    }
  }
  for (const directory of left.directories) {
    for (const other of right.directories) {
      if (directory === other) shared.add(directory);
    }
    for (const file of right.files) {
      if (file.startsWith(directory + '/')) shared.add(directory);
    }
  }
  for (const file of left.files) {
    const directory = parentDirectory(file);
    if (!directory) continue;
    for (const other of right.directories) {
      if (directory === other || directory.startsWith(other + '/')) shared.add(other);
    }
    for (const otherFile of right.files) {
      const other = parentDirectory(otherFile);
      if (!other) continue;
      if (directory === other) shared.add(directory);
      else {
        const common = commonDirectory(directory, other);
        // 只共享 apps/server/src/modules 这类容器目录时不算模块重叠。
        if (common.depth > 4) shared.add(common.value);
      }
    }
  }
  return [...shared].sort();
}

const intersect = (left: string[], right: string[]) => {
  const values = new Set(right);
  return left.filter((value) => values.has(value)).sort();
};

const unique = (values: string[]) => [...new Set(values)].sort();

export class OverlapCoordinator {
  private readonly claims = new Map<string, OverlapHolder>();
  private readonly waits = new Map<string, {
    firstAt: number;
    teamId: string;
    issueId: string;
    identifier: string;
    repository: string | null;
    reason: string;
    reevaluate: string;
    sharedFiles: string[];
  }>();
  /** 每事项只提示一次；按团队清理，避免 A 队扫描误删 B 队的记录。 */
  private readonly advisories = new Map<string, { teamId: string; key: string }>();
  private readonly now: () => number;
  readonly waitLimitMs: number;

  constructor(options: { now?: () => number; waitLimitMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.waitLimitMs = Math.max(0, options.waitLimitMs ?? DEFAULT_OVERLAP_WAIT_MS);
  }

  /**
   * 只读评估：返回排队、放行或强制放行。
   * 强制放行后仍由真实 Git 合并、完整验证与冲突返修决定是否算交付。
   */
  evaluate(surface: ChangeSurface): OverlapVerdict {
    const base = {
      repository: surface.repository,
      sharedFiles: [] as string[],
      sharedModules: [] as string[],
      sharedCoreFiles: [] as string[],
      holders: [] as OverlapVerdict['holders'],
      waitedMs: 0,
      waitLimitMs: this.waitLimitMs,
      firstWait: false,
      predictedOnly: true as const,
      unknown: surface.unknown,
    };
    if (!surface.repository) {
      return {
        ...base,
        decision: 'admit',
        risk: 'none',
        reason: '仓库地址未知，无法判断是否同仓重叠；不按整仓加锁。',
        reevaluate: '配置仓库地址后，下一轮扫描按同仓文件重新评估。',
      };
    }
    if (!surface.files.length && !surface.directories.length && !surface.modules.length &&
      !surface.coreFiles.length) {
      return {
        ...base,
        decision: 'admit',
        risk: 'none',
        reason: '事项未声明目标文件或模块，信息不足；不按整仓加锁。',
        reevaluate: '事项补充目标文件/模块后，下一轮扫描重新评估。',
      };
    }
    const claims = [...this.claims.values()].filter((claim) => claim.issueId !== surface.issueId);
    const comparable = claims.filter((claim) => claim.repository === surface.repository);
    const fileSet = new Set(surface.files);
    const coreSet = new Set(surface.coreFiles);
    const blocking = comparable.filter((claim) =>
      claim.files.some((file) => fileSet.has(file)) || claim.coreFiles.some((file) => coreSet.has(file)));
    const modules = comparable.flatMap((claim) => sharedModules(surface, claim));
    const sharedModulesList = unique(modules);
    if (blocking.length) {
      const sharedFiles = unique(blocking.flatMap((claim) => intersect(surface.files, claim.files)));
      const sharedCoreFiles = unique(blocking.flatMap((claim) => intersect(surface.coreFiles, claim.coreFiles)));
      const holders = blocking.map((claim) => ({
        issueId: claim.issueId,
        identifier: claim.identifier,
        files: intersect(surface.files, claim.files),
      }));
      const waiting = this.waits.get(surface.issueId);
      const waitedMs = waiting ? Math.max(0, this.now() - waiting.firstAt) : 0;
      const forced = waitedMs >= this.waitLimitMs;
      const minutes = Math.max(1, Math.round(this.waitLimitMs / 60_000));
      const waited = waitedMs < 60_000 ? `${waitedMs} 毫秒` : `${Math.round(waitedMs / 60_000)} 分钟`;
      const detail = sharedFiles.length ? sharedFiles.slice(0, 6).join('、') : sharedCoreFiles.slice(0, 6).join('、');
      return {
        ...base,
        decision: forced ? 'forced' : 'stagger',
        risk: 'high',
        sharedFiles,
        sharedModules: sharedModulesList,
        sharedCoreFiles,
        holders,
        waitedMs,
        firstWait: !waiting && !forced,
        reason: forced
          ? `错峰等待 ${waited} 已达上限，放行；重叠路径 ${detail}。` +
            '真实 Git 合并、测试与冲突返修仍是最终判定。'
          : `同仓变更文件重叠：${detail}；当前由 ${blocking.map((claim) =>
            claim.identifier).join('、')} 持有。`,
        reevaluate: `持有事项执行结束、合并完成或失败会立即释放；每轮扫描与名额释放事件都会重评；` +
          `最长等待 ${minutes} 分钟，超限放行并交由真实合并测试判定。`,
      };
    }
    if (sharedModulesList.length) {
      return {
        ...base,
        decision: 'admit',
        risk: 'medium',
        sharedModules: sharedModulesList,
        reason: `同仓模块/目录重叠（${sharedModulesList.slice(0, 6).join('、')}），但未共享具体文件；` +
          '按低风险继续并发。',
        reevaluate: '若后续补充目标文件并命中同一文件，下一轮扫描转为高风险错峰。',
      };
    }
    return {
      ...base,
      decision: 'admit',
      risk: 'none',
      reason: '无同仓文件或模块重叠。',
      reevaluate: '事项目标文件变化时，下一轮扫描重新评估。',
    };
  }

  /** 第一次进入等待时返回 true，供服务层只记一次“让行”日志。 */
  markWaiting(surface: ChangeSurface, verdict: OverlapVerdict) {
    if (verdict.decision !== 'stagger' || this.waits.has(surface.issueId)) return false;
    this.waits.set(surface.issueId, {
      firstAt: this.now(),
      teamId: surface.teamId,
      issueId: surface.issueId,
      identifier: surface.identifier,
      repository: surface.repository,
      reason: verdict.reason,
      reevaluate: verdict.reevaluate,
      sharedFiles: verdict.sharedFiles,
    });
    return true;
  }

  /** 同一模块提示只记一次，避免每轮扫描刷日志。 */
  noteAdvisory(surface: ChangeSurface, verdict: OverlapVerdict) {
    const key = verdict.sharedModules.join('|');
    const previous = this.advisories.get(surface.issueId);
    if (!key || previous?.teamId === surface.teamId && previous.key === key) return false;
    this.advisories.set(surface.issueId, { teamId: surface.teamId, key });
    return true;
  }

  /** 信息不足（仓库或变更路径未知）只提示一次，不因此给整仓加锁。 */
  noteUnknown(surface: ChangeSurface) {
    if (!surface.unknown.length) return false;
    const key = 'unknown:' + surface.unknown.join('|');
    const previous = this.advisories.get(surface.issueId);
    if (previous?.teamId === surface.teamId && previous.key === key) return false;
    this.advisories.set(surface.issueId, { teamId: surface.teamId, key });
    return true;
  }

  claim(surface: ChangeSurface) {
    this.waits.delete(surface.issueId);
    if (!surface.repository) return undefined;
    if (!surface.files.length && !surface.directories.length && !surface.modules.length &&
      !surface.coreFiles.length) return undefined;
    const holder: OverlapHolder = {
      teamId: surface.teamId,
      issueId: surface.issueId,
      identifier: surface.identifier,
      repository: surface.repository,
      files: surface.files,
      directories: surface.directories,
      modules: surface.modules,
      coreFiles: surface.coreFiles,
      since: this.now(),
    };
    this.claims.set(surface.issueId, holder);
    return holder;
  }

  release(issueId: string) {
    const holder = this.claims.get(issueId);
    this.claims.delete(issueId);
    this.waits.delete(issueId);
    return holder;
  }

  /** 只清理本团队里已经不在本轮轮巡范围内的等待与提示；不触碰其他团队和执行中的占用。 */
  prune(keep: Set<string>, teamId?: string) {
    for (const [issueId, wait] of this.waits) {
      if (!keep.has(issueId) && (!teamId || wait.teamId === teamId)) this.waits.delete(issueId);
    }
    for (const [issueId, advisory] of this.advisories) {
      if (!keep.has(issueId) && (!teamId || advisory.teamId === teamId)) this.advisories.delete(issueId);
    }
  }

  snapshot(teamId?: string) {
    const inTeam = (value: { teamId: string }) => !teamId || value.teamId === teamId;
    const at = this.now();
    return {
      advisoryOnly: true as const,
      waitLimitMs: this.waitLimitMs,
      claims: [...this.claims.values()].filter(inTeam).map((claim) => ({
        issueId: claim.issueId,
        identifier: claim.identifier,
        repository: claim.repository,
        files: claim.files,
        directories: claim.directories,
        modules: claim.modules,
        since: new Date(claim.since).toISOString(),
        heldMs: Math.max(0, at - claim.since),
      })),
      waiting: [...this.waits.values()].filter(inTeam).map((wait) => ({
        issueId: wait.issueId,
        identifier: wait.identifier,
        firstAt: new Date(wait.firstAt).toISOString(),
        waitedMs: Math.max(0, at - wait.firstAt),
        waitLimitMs: this.waitLimitMs,
        repository: wait.repository,
        sharedFiles: wait.sharedFiles,
        reason: wait.reason,
        reevaluate: wait.reevaluate,
      })),
    };
  }
}
