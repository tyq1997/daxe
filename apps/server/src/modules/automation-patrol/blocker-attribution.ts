import type { Blocker, FailureCode } from './contracts.ts';
import { blockedOutputReason } from './blocked-output.ts';
import { isGitTransportFailure } from './recovery.ts';
import { redactSecrets } from '../secrets/crypto.ts';

/**
 * TAN-11199：轮巡阻塞的「面向用户」归因层。
 *
 * 轮巡原始失败信息通常是执行器 stderr、Git 合并输出或会话尾部的缩写，技术性强且
 * 每条格式都不同。这里只做确定性的分类/摘要/证据提取，不读写数据库、不调用模型，
 * 保证主轮巡循环可以同步调用；未知长尾错误仍会保留原始日志并给出兜底动作。
 */

export const BLOCKER_CATEGORIES = [
  'quota_exceeded',
  'dependency_missing',
  'auth_expired',
  'baseline_failure',
  'merge_conflict',
  'turn_timeout',
  'mcp_disconnected',
  'git_repository',
  'archive_verify',
  'unknown',
] as const;
export type BlockerCategory = (typeof BLOCKER_CATEGORIES)[number];

export const BLOCKER_CATEGORY_LABELS: Record<BlockerCategory, string> = {
  quota_exceeded: '额度不足 / 限流',
  dependency_missing: '依赖 / 环境缺失',
  auth_expired: '登录 / 鉴权过期',
  baseline_failure: '基线验证失败',
  merge_conflict: 'Git 合并冲突',
  turn_timeout: '单轮超时 / 卡死',
  mcp_disconnected: 'MCP 失效',
  git_repository: 'Git 仓库异常',
  archive_verify: '原平台归档校验',
  unknown: '未归类错误',
};

export type BlockerActionKind = 'recovery' | 'navigate' | 'details' | 'form';
export const BLOCKER_RECOVERY_ACTIONS = [
  'retry',
  'switch-model',
  'retry-quota',
  'repair-baseline',
  'repair-merge',
  'reconnect-mcp',
  'cancel-recovery',
] as const;
export type BlockerRecoveryAction = (typeof BLOCKER_RECOVERY_ACTIONS)[number];
export type BlockerSuggestedAction = {
  /** 稳定动作 id；recovery 动作由服务端执行，其余在界面本地完成。 */
  id: string;
  label: string;
  kind: BlockerActionKind;
  primary?: boolean;
  description?: string;
};

export type BlockerRawLogRef = {
  kind: 'patrol-log';
  patrolId?: string;
  issueId?: string;
  at?: string;
  action: string;
  lineCount: number;
};

export type BlockerAttribution = {
  category: BlockerCategory;
  categoryLabel: string;
  /** 1~2 句面向用户的白话原因。 */
  summary: string;
  /** 最多 3 行关键报错片段，已脱敏。 */
  rootCauseEvidence: string[];
  /** 按优先级排序；第一个 primary 动作为首选按钮。 */
  suggestedActions: BlockerSuggestedAction[];
  rawLogRef: BlockerRawLogRef;
};

// eslint-disable-next-line no-control-regex -- 执行器输出可能带终端颜色控制符。
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const DECLARATION = /^\s*(?:[-*+]\s+)?(?:\*\*)?(?:BLOCKED|阻塞)(?:\*\*)?[：:]\s*(?:\*\*)?\s*/i;
const ERROR_LINE = /(?:\berror\b|\bfailed\b|\bfatal\b|exception|traceback|ERR_|\bE[A-Z]{2,}\b|\b(?:401|403|404|429|5\d\d)\b|not found|cannot |unable |refused|timeout|timed out|conflict|quota|额度|超时|失败|错误|冲突|缺失|耗尽|断开|拒绝|未授权|未登录|过期)/i;
const NOISE_LINE = /^(?:at\s|❯|---|\.\.\.|#\s*$|(?:stdout|stderr)\s*:?\s*$)/i;

const CATEGORY_RULES: Array<{ category: Exclude<BlockerCategory, 'unknown'>; pattern: RegExp }> = [
  {
    category: 'archive_verify',
    pattern: /原平台归档|会话归档|归档校验|归档状态|暂未提供可验证的会话归档|archive[_ -]?(?:verify|confirmed)|manualArchive|not archived/i,
  },
  {
    category: 'mcp_disconnected',
    pattern: /\bMCP\b|model context protocol|mcp[_ -]?(?:server|tool|connect)|tool .{0,40}(?:not found|unavailable|disconnected)|tools? (?:unavailable|disconnected)|(?:mcp|工具).{0,12}(?:连接|断开|不可用|失效)/i,
  },
  {
    category: 'auth_expired',
    pattern: /\b401\b|unauthorized|invalid[_ -]?(?:api.?key|token|credential)|token (?:expired|invalid|revoked)|session (?:expired|invalid)|login required|not logged in|未登录|登录.{0,16}(?:过期|失效|失败|required)|凭据.{0,10}(?:过期|失效|缺失)|认证失败|鉴权失败|授权.{0,10}(?:过期|失效)/i,
  },
  {
    category: 'quota_exceeded',
    pattern: /\b429\b|rate[ _-]?limit|too many requests|quota|额度|限流|请求(?:过于)?频繁|insufficient[_ -]?(?:quota|balance)|余额不足|用量.{0,10}(?:用尽|耗尽)/i,
  },
  {
    category: 'merge_conflict',
    pattern: /merge conflict|conflict \(content\)|automatic merge failed|合并冲突|合并.{0,10}冲突|CONFLICT.*(?:merge|rebase)|rebase.{0,20}(?:conflict|冲突)|修复冲突/i,
  },
  {
    category: 'baseline_failure',
    pattern: /基线|baseline|dev 基线|既有失败|lint exited with code|verify exited with code|仓库既有.*(?:失败|错误)/i,
  },
  {
    category: 'dependency_missing',
    pattern: /missing (?:dependency|dependencies|module|package)|cannot find module|module not found|command not found|ENOENT|依赖.{0,12}(?:缺失|安装失败|未安装|解析失败)|缺少.{0,12}依赖|环境.{0,10}(?:缺失|不完整|未安装)|pnpm install.{0,30}(?:failed|error)|npm install.{0,30}(?:failed|error)|No such file or directory.*(?:node_modules|package\.json)/i,
  },
  {
    category: 'turn_timeout',
    pattern: /timed? ?out|timeout|超时|卡死|无进展|stalled|deadline exceeded|ETIMEDOUT|no (?:progress|response)|未收到可核实的会话回执|长时间没有/i,
  },
];

const CODE_FALLBACK: Partial<Record<FailureCode, Exclude<BlockerCategory, 'unknown'>>> = {
  'quota-exhausted': 'quota_exceeded',
  'rate-limited': 'quota_exceeded',
  'credentials-missing': 'auth_expired',
  'dependency-waiting': 'dependency_missing',
  'execution-stalled': 'turn_timeout',
  'session-interrupted': 'turn_timeout',
  'session-unrecoverable': 'turn_timeout',
};

function clip(value: string, max: number) {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function cleanLines(value: string) {
  return redactSecrets(String(value ?? '').replace(ANSI, '').replace(/\r\n?/g, '\n'))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 去掉模型常写的 `BLOCKED: ` 前缀，摘要里不再重复“阻塞”二字。 */
function normalizedReason(reason: string) {
  const normalized = redactSecrets(String(reason ?? '').replace(ANSI, '').replace(/\r\n?/g, '\n'));
  // 只去掉首行的声明前缀，保留后续错误堆栈，避免把多行证据截成一行。
  return (blockedOutputReason(reason) ? normalized.replace(DECLARATION, '') : normalized).trim();
}

export function classifyBlockerCategory(input: { reason: string; code?: FailureCode | string }): BlockerCategory {
  const text = normalizedReason(input.reason);
  if (isGitTransportFailure(text)) return 'git_repository';
  if (input.code === 'repository-invalid' || input.code === 'repository-protected' ||
      /(?:找到|识别到)多个仓库地址|(?:'origin'|origin) does not appear to be a git repository|no such remote.{0,6}origin|^Git 操作失败（(?:clone|fetch|fsck|remote)）/i.test(text)) return 'git_repository';
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(text)) return rule.category;
  }
  const fromCode = input.code ? CODE_FALLBACK[input.code as FailureCode] : undefined;
  return fromCode ?? 'unknown';
}

/**
 * 提取最多 3 行关键证据：优先选择末段真正报错的行（错误堆栈/HTTP 状态/冲突路径），
 * 完全匹配不到时退化为原始输出最后 3 行，避免把整段日志塞给用户。
 */
export function blockerEvidence(reason: string, limit = 3): string[] {
  const lines = cleanLines(reason);
  if (!lines.length) return [];
  const errors = lines.filter((line) => ERROR_LINE.test(line) && !NOISE_LINE.test(line));
  const picked = (errors.length ? errors : lines).slice(-limit);
  return [...new Set(picked.map((line) => clip(line, 320)))].slice(-limit);
}

function modelHint(text: string) {
  return /(?:model|模型)\s*[=:：]\s*["'`]?([^\s,，)）\]"']+)/i.exec(text)?.[1]
    ?? /(?:free tier|免费版?|免费模型)[^,，。\n]{0,32}/i.exec(text)?.[0]?.trim();
}

function dependencyHint(text: string) {
  return /cannot find module\s+['"`]?([^'"`\s]+)/i.exec(text)?.[1]
    ?? /command not found[：:]?\s*([^\s]+)/i.exec(text)?.[1]
    ?? /(?:missing|缺少)\s*(?:dependency|依赖)[：:]?\s*([^\s,，。]+)/i.exec(text)?.[1];
}

function conflictHint(text: string) {
  return /Merge conflict in\s+([^\n]+)/i.exec(text)?.[1]?.trim()
    ?? /CONFLICT \([^)]*\):\s*(?:Merge conflict in\s+)?([^\n]+)/i.exec(text)?.[1]?.trim();
}

function timeoutHint(text: string) {
  return /(?:超过|after)\s*(\d+)\s*(?:分钟|minutes?)/i.exec(text)?.[1];
}

function mcpHint(text: string) {
  return /(?:tool|工具)\s*['"`]?([\w.-]+)['"`]?\s*(?:not found|unavailable|不可用|失效)/i.exec(text)?.[1];
}

function summaryFor(category: BlockerCategory, reason: string) {
  const text = normalizedReason(reason);
  const model = modelHint(text);
  switch (category) {
    case 'quota_exceeded':
      return `执行线路返回额度不足或限流${/429/.test(text) ? '（HTTP 429）' : ''}${model ? `（${clip(model, 40)}）` : ''}，自动轮巡已暂停该事项继续重试，避免空转。`;
    case 'dependency_missing': {
      const dependency = dependencyHint(text);
      return `执行环境缺少所需依赖或命令${dependency ? `（${clip(dependency, 60)}）` : ''}，任务在安装或启动阶段中断。`;
    }
    case 'auth_expired':
      return '智能体登录或访问凭据已过期/缺失，自动轮巡无法继续使用当前账号。';
    case 'baseline_failure':
      return `代码已通过本事项验证，但合并前仓库基线验证失败${/lint/i.test(text) ? '（既有 lint 错误）' : ''}，需要先修复基线再合入。`;
    case 'git_repository':
      if (isGitTransportFailure(text))
        return '执行设备与 Git 仓库的连接中断。请检查该设备到仓库的网络并重试原阶段。';
      if (/(?:找到|识别到)多个仓库地址/.test(text))
        return '项目资料包含多个候选仓库。请在轮巡配置选择明确的目标仓库，再提交恢复说明。';
      if (/origin.*(?:does not appear|缺失)|no such remote|not a git repository/i.test(text))
        return '本地仓库缺少有效的 origin，可能是上次克隆中断。Daxe 将按项目绑定重新检查并保留原目录。';
      if (/超时|early EOF|disconnect|schannel|could not resolve host/i.test(text))
        return '下载仓库时连接超时或中断。请确认网络可访问项目远端，再重新拉取 dev。';
      return '仓库未通过检查。请核对项目地址、访问权限和 dev 分支，再重新检测。';
    case 'merge_conflict': {
      const file = conflictHint(text);
      return `交付与 dev 分支存在 Git 合并冲突${file ? `（${clip(file, 60)}）` : ''}，需要先解决冲突再合并。`;
    }
    case 'turn_timeout': {
      const minutes = timeoutHint(text);
      return `执行会话${minutes ? `超过 ${minutes} 分钟` : '长时间'}没有有效进展或单轮超时，已判定为卡死并暂停，可续接原会话继续。`;
    }
    case 'mcp_disconnected': {
      const tool = mcpHint(text);
      return `MCP 工具连接中断或不可用${tool ? `（${clip(tool, 40)}）` : ''}，执行智能体无法继续调用所需能力。`;
    }
    case 'archive_verify':
      return '原平台会话归档状态尚未确认，收尾校验未通过，需要人工确认归档后继续收尾。';
    default: {
      const first = blockerEvidence(text, 1)[0];
      return `执行过程中出现未归类的错误${first ? `（${clip(first, 100)}）` : ''}，已保留原始日志，建议核对后重试。`;
    }
  }
}

type ActionTemplate = Omit<BlockerSuggestedAction, 'primary'> & { primary?: boolean };

const ACTIONS: Record<BlockerCategory, ActionTemplate[]> = {
  quota_exceeded: [
    { id: 'switch-model', label: '切换备用模型并立即重试', kind: 'recovery', primary: true,
      description: '自动选择该智能体下另一条已授权模型线路，并恢复当前事项。' },
    { id: 'retry-quota', label: '充值后重试', kind: 'recovery', description: '清除额度冷却并恢复所有额度阻塞事项。' },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
    { id: 'cancel-recovery', label: '暂缓自动恢复', kind: 'recovery' },
  ],
  dependency_missing: [
    { id: 'show-dependency', label: '查看缺失依赖与修复命令', kind: 'details', primary: true },
    { id: 'retry', label: '修复依赖后重试', kind: 'recovery' },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
  ],
  auth_expired: [
    { id: 'open-agent-settings', label: '前往智能体重新登录', kind: 'navigate', primary: true },
    { id: 'retry', label: '已重新登录，重试', kind: 'recovery' },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
  ],
  baseline_failure: [
    { id: 'repair-baseline', label: '一键派单修复基线', kind: 'recovery', primary: true,
      description: '保留原交付，修复 dev 基线后自动恢复待合并事项。' },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
  ],
  git_repository: [
    { id: 'retry', label: '一键修复仓库并重试', kind: 'recovery', primary: true,
      description: '按原绑定复查托管仓库，保留已有工作树。需要修改外部仓库或授权时会停止。' },
  ],
  merge_conflict: [
    { id: 'repair-merge', label: '派发冲突修复任务', kind: 'recovery', primary: true,
      description: '从原会话继续处理冲突，验证通过后重新进入合并。' },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
  ],
  turn_timeout: [
    { id: 'retry', label: '续接会话继续执行', kind: 'recovery', primary: true },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
    { id: 'cancel-recovery', label: '暂缓自动恢复', kind: 'recovery' },
  ],
  mcp_disconnected: [
    { id: 'reconnect-mcp', label: '重连 MCP 并恢复', kind: 'recovery', primary: true },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
  ],
  archive_verify: [
    { id: 'open-session', label: '打开复核会话并确认归档', kind: 'navigate', primary: true },
    { id: 'form', label: '填写归档确认说明', kind: 'form' },
  ],
  unknown: [
    { id: 'retry', label: '重试当前阶段', kind: 'recovery', primary: true },
    { id: 'open-session', label: '打开对应会话', kind: 'navigate' },
    { id: 'form', label: '填写人工处理说明', kind: 'form' },
  ],
};

export function blockerActions(category: BlockerCategory): BlockerSuggestedAction[] {
  return ACTIONS[category].map((action) => ({ ...action }));
}

/** 未归类的错误无法自动修复时，动作仍保留；调用方按 kind 决定能否执行。 */
export function isRecoveryAction(action: BlockerSuggestedAction) {
  return action.kind === 'recovery';
}

export function attributeBlocker(
  blocker: Pick<Blocker, 'reason' | 'suggestion' | 'at' | 'code' | 'mode' | 'attempts' | 'nextRetryAt' | 'manualArchiveKey'>,
  context: { patrolId?: string; issueId?: string } = {},
): BlockerAttribution {
  const category = classifyBlockerCategory({ reason: blocker.reason, code: blocker.code });
  const reason = normalizedReason(blocker.reason);
  const summary = summaryFor(category, reason);
  const evidence = blockerEvidence(blocker.reason);
  return {
    category,
    categoryLabel: BLOCKER_CATEGORY_LABELS[category],
    summary,
    rootCauseEvidence: evidence,
    suggestedActions: category === 'git_repository' && /(?:找到|识别到)多个仓库地址/.test(reason)
      ? [{ id: 'form', label: '选择仓库后提交处理说明', kind: 'form', primary: true }]
      : blockerActions(category),
    rawLogRef: {
      kind: 'patrol-log',
      ...(context.patrolId ? { patrolId: context.patrolId } : {}),
      ...(context.issueId ? { issueId: context.issueId } : {}),
      ...(blocker.at ? { at: blocker.at } : {}),
      action: '遇到阻塞',
      lineCount: cleanLines(blocker.reason).length,
    },
  };
}

/**
 * 可选异步摘要：未知/长尾错误可以追加一次轻量模型摘要，超时或失败时原样返回规则摘要。
 * 调用方用 void 发起即可，主轮巡循环不需要 await；这里不做任何网络/数据库访问。
 */
export async function attributeBlockerWithSummary(
  blocker: Pick<Blocker, 'reason' | 'suggestion' | 'at' | 'code' | 'mode' | 'attempts' | 'nextRetryAt' | 'manualArchiveKey'>,
  context: { patrolId?: string; issueId?: string },
  summarize: (input: { reason: string; evidence: string[]; category: BlockerCategory }) => Promise<string | undefined>,
  timeoutMs = 2_500,
): Promise<BlockerAttribution> {
  const base = attributeBlocker(blocker, context);
  if (base.category !== 'unknown') return base;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(250, timeoutMs));
      timer.unref?.();
    });
    const summary = await Promise.race([
      summarize({ reason: blocker.reason, evidence: base.rootCauseEvidence, category: base.category }),
      timedOut,
    ]);
    if (typeof summary === 'string' && summary.trim()) return { ...base, summary: clip(summary, 240) };
  } catch { /* 异步摘要失败不应影响阻塞处理 */ }
  finally { if (timer) clearTimeout(timer); }
  return base;
}

/**
 * 任务视图/MCP 共用的阻塞投影：旧字段原样保留，新字段追加，
 * 旧客户端读取 reason/suggestion 不受影响。
 */
export function blockerView(blocker: Blocker, context: { patrolId?: string; issueId?: string } = {}) {
  return {
    reason: blocker.reason,
    suggestion: blocker.suggestion,
    at: blocker.at,
    manualArchive: Boolean(blocker.manualArchiveKey),
    code: blocker.code,
    mode: blocker.mode,
    attempts: blocker.attempts,
    nextRetryAt: blocker.nextRetryAt,
    ...attributeBlocker(blocker, context),
  };
}

/**
 * 从当前执行配置中选择备用模型：排除当前模型与空值，优先保持用户配置顺序。
 * 返回 undefined 时调用方应提示“没有可切换的备用模型”，不要静默沿用失败线路。
 */
export function chooseFallbackModel(candidates: Array<string | undefined | null>, current?: string): string | undefined {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const model = typeof candidate === 'string' ? candidate.trim() : '';
    if (!model || model === current || seen.has(model)) continue;
    seen.add(model);
    return model;
  }
  return undefined;
}
