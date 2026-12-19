import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, dirname } from 'node:path';
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_RULES,
  type PolicyConfig,
  type PolicyRequest,
  type PolicyResult,
  type PolicyRule,
} from './schemas.ts';

/**
 * 策略引擎：先按规则匹配（deny > ask > allow），再做路径边界兜底。
 *
 * 决策优先级：deny 一旦命中立即返回（不可被后续 allow 覆盖）；
 * 没有命中任何规则时：写操作默认 ask（保守），只读默认 allow。
 */
export class PolicyEngine {
  private readonly config: PolicyConfig;

  constructor(config: Partial<PolicyConfig> = {}) {
    this.config = {
      workspaceRoot: resolve(config.workspaceRoot ?? process.cwd()),
      rules: config.rules ?? DEFAULT_RULES,
      approvalTimeoutMs: config.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    };
  }

  get workspaceRoot(): string {
    return this.config.workspaceRoot;
  }

  get approvalTimeoutMs(): number {
    return this.config.approvalTimeoutMs;
  }

  get rules(): PolicyRule[] {
    return this.config.rules;
  }

  evaluate(request: PolicyRequest, options: { workspaceRoot?: string } = {}): PolicyResult {
    const root = options.workspaceRoot ? resolve(options.workspaceRoot) : this.config.workspaceRoot;
    const matched = this.matchRules(request);
    if (matched.length > 0) {
      const denied = matched.find((rule) => rule.action === 'deny');
      if (denied) return { decision: 'deny', ruleId: denied.id, reason: denied.reason };
      const ask = matched.find((rule) => rule.action === 'ask');
      if (ask) return { decision: 'ask', ruleId: ask.id, reason: ask.reason };
      const allow = matched[0]!;
      return { decision: 'allow', ruleId: allow.id, reason: allow.reason };
    }

    if (request.kind === 'path' && !request.readOnly) {
      const escape = this.checkWorkspaceBoundary(request.value, root);
      if (escape) return escape;
      // 工作区内写入即沙箱允许范围：默认放行（只有越界才 deny）。
      // 若要对特定目录更严格，加 path 规则（action: 'ask' | 'deny'）。
      return { decision: 'allow', ruleId: null, reason: `工作区内写入：${request.value}` };
    }

    if (request.kind === 'command') {
      return { decision: 'allow', ruleId: null, reason: '未命中危险命令规则' };
    }
    return { decision: 'allow', ruleId: null, reason: '未命中策略规则' };
  }

  /** 运行前静态检查：一批步骤里只要有一个 deny 就整体拒绝；有 ask 则整体需要审批。 */
  checkPlan(steps: PolicyRequest[]): {
    decision: 'allow' | 'ask' | 'deny';
    blocked: Array<{ step: PolicyRequest; result: PolicyResult }>;
  } {
    const results = steps.map((step) => ({ step, result: this.evaluate(step) }));
    const denied = results.filter((item) => item.result.decision === 'deny');
    if (denied.length > 0) return { decision: 'deny', blocked: denied };
    const asked = results.filter((item) => item.result.decision === 'ask');
    if (asked.length > 0) return { decision: 'ask', blocked: asked };
    return { decision: 'allow', blocked: [] };
  }

  private matchRules(request: PolicyRequest): PolicyRule[] {
    const matched: PolicyRule[] = [];
    for (const rule of this.config.rules) {
      if (rule.kind !== request.kind) continue;
      if (rule.kind === 'command' && rule.pattern) {
        if (new RegExp(rule.pattern, 'i').test(request.value)) matched.push(rule);
      } else if (rule.kind === 'tool' && rule.toolName === request.value) {
        matched.push(rule);
      } else if (rule.kind === 'path' && rule.pathPrefix) {
        if (this.withinPrefix(request.value, rule.pathPrefix)) matched.push(rule);
      }
    }
    return matched;
  }

  /** 路径规则用「相对工作区根的前缀」比较，绝对路径先归一化。 */
  private withinPrefix(value: string, prefix: string): boolean {
    const normalizedPrefix = prefix.replace(/^\.\//, '');
    if (isAbsolute(value)) {
      const rel = relative(this.config.workspaceRoot, value).split(sep).join('/');
      return rel === normalizedPrefix || rel.startsWith(`${normalizedPrefix}/`) || rel.startsWith(normalizedPrefix);
    }
    const normalized = value.replace(/^\.\//, '');
    return normalized === normalizedPrefix || normalized.startsWith(`${normalizedPrefix}/`) || normalized.startsWith(normalizedPrefix);
  }

  private checkWorkspaceBoundary(value: string, root: string): PolicyResult | null {
    const target = resolve(root, value);
    if (this.escapesFrom(root, target)) {
      return {
        decision: 'deny',
        ruleId: 'workspace-boundary',
        reason: `越界路径写入被拒绝：${value} 不在工作区 ${this.config.workspaceRoot} 内`,
      };
    }

    // 符号链接逃逸：只在「目标或最近存在的父目录在工作区内」时用 realpath 复核，
    // 否则（工作区本身还不存在，最近祖先可能是盘符根）会误判为越界。
    const real = realPathIfExists(target);
    if (real && this.escapesFrom(root, real.path) && !this.escapesFrom(root, real.existingAncestor)) {
      return {
        decision: 'deny',
        ruleId: 'workspace-boundary-symlink',
        reason: `符号链接越界被拒绝：${value} 实际指向 ${real.path}，不在工作区内`,
      };
    }
    return null;
  }

  private escapesFrom(root: string, target: string): boolean {
    const rel = relative(root, target);
    if (rel === '' || rel === '.') return false;
    return rel.startsWith('..') || isAbsolute(rel);
  }
}

/**
 * 目标存在（或父目录存在）时返回真实路径与「最近存在的祖先」。
 * 用于符号链接逃逸判定：祖先必须在工作区内，realpath 才有判定意义。
 */
function realPathIfExists(target: string): { path: string; existingAncestor: string } | null {
  let current = target;
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      return { path: realpathSync(current), existingAncestor: current };
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  return null;
}