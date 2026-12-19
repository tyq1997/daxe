/** 命令/路径/工具策略：可配置的 allow / ask / deny。 */

export type PolicyDecision = 'allow' | 'ask' | 'deny';
export type PolicyKind = 'command' | 'path' | 'tool';

export interface PolicyRule {
  id: string;
  kind: PolicyKind;
  /** 人类可读说明，审批弹窗直接展示。 */
  reason: string;
  action: PolicyDecision;
  /** kind=command：正则（对命令全文匹配，大小写不敏感）。 */
  pattern?: string;
  /** kind=path：允许/禁止的路径前缀（相对工作区根）。 */
  pathPrefix?: string;
  /** kind=tool：工具名精确匹配。 */
  toolName?: string;
}

export interface PolicyConfig {
  /** 工作区根目录：所有写操作必须落在它下面（越界即 deny）。 */
  workspaceRoot: string;
  rules: PolicyRule[];
  /** 审批超时（毫秒），超时按 deny 处理。 */
  approvalTimeoutMs: number;
}

export interface PolicyRequest {
  kind: PolicyKind;
  /** command：完整命令行；path：目标路径；tool：工具名。 */
  value: string;
  /** 只读操作（如 cat/ls）可跳过写边界检查。 */
  readOnly?: boolean;
}

export interface PolicyResult {
  decision: PolicyDecision;
  ruleId: string | null;
  reason: string;
}

/** 默认策略：危险命令 ask，越界写入 deny，常见只读放行。 */
export const DEFAULT_RULES: PolicyRule[] = [
  {
    id: 'danger-rm-rf',
    kind: 'command',
    pattern: '\\brm\\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\\b',
    action: 'ask',
    reason: '递归强制删除（rm -rf）',
  },
  {
    id: 'danger-git-push-force',
    kind: 'command',
    pattern: '\\bgit\\s+push\\b.*(--force|-f)\\b',
    action: 'ask',
    reason: '强制推送会改写远端历史',
  },
  {
    id: 'danger-publish',
    kind: 'command',
    pattern: '\\b(npm|pnpm|yarn)\\s+publish\\b|\\bdocker\\s+push\\b',
    action: 'ask',
    reason: '发布/推送产物到外部仓库',
  },
  {
    id: 'danger-drop-database',
    kind: 'command',
    pattern: '\\bdrop\\s+(table|database)\\b',
    action: 'ask',
    reason: '销毁数据库对象',
  },
  {
    id: 'deny-secrets-write',
    kind: 'path',
    pathPrefix: '.git/config',
    action: 'deny',
    reason: '不允许改写 git 配置（可能被利用做凭据外带）',
  },
  {
    id: 'deny-env-write',
    kind: 'path',
    pathPrefix: '.env',
    action: 'deny',
    reason: '不允许写入 .env（密钥应走保险库）',
  },
  {
    id: 'allow-readonly-tools',
    kind: 'tool',
    toolName: 'read_file',
    action: 'allow',
    reason: '只读工具',
  },
];

export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;