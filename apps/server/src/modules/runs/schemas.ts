import { z } from 'zod';

export const RUN_STATES = ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'canceled'] as const;
export type RunState = (typeof RUN_STATES)[number];

export const StartRunSchema = z
  .object({
    agentId: z.string().trim().min(1).max(128),
    /** 工作目录：项目 repoPath；缺省用临时目录（写代码片段/日志）。 */
    repoPath: z.string().trim().min(1).max(2000).optional(),
    /** 覆盖分支名；默认 `daex/<issue>-<slug>`。 */
    branch: z.string().trim().min(1).max(200).optional(),
    /** 超时，默认 30 分钟。 */
    timeoutMs: z.number().int().min(1_000).max(4 * 60 * 60_000).optional(),
    /** 传给适配器的任务描述（缺省用 issue 标题+描述）。 */
    prompt: z.string().max(100_000).optional(),
    /** 运行前要执行的命令（策略静态检查用；缺省只检查工作区路径）。 */
    commands: z.array(z.string().max(2000)).max(50).optional(),
    /**
     * TAN-11056：原会话的展示名；缺省用 issue.identifier。
     * 显式传入时默认按续接处理，避免同名会话被静默新建。
     */
    sessionKey: z.string().trim().min(1).max(200).optional(),
    /** new=允许新建/加载；resume=必须找到原连接，否则返回 rebind-required。 */
    sessionMode: z.enum(['new', 'resume']).optional(),
    /** 设备维度；与 agent/platform/account/cwd/sessionKey 共同组成唯一身份。 */
    deviceId: z.string().trim().max(128).optional(),
    /** vault 中账号凭据引用（不是密钥明文）。 */
    accountRef: z.string().trim().max(128).optional(),
    /** TAN-11214：本次 Run 选中的 AccountProfile；执行器据此注入独立 Profile 目录环境。 */
    accountProfileId: z.string().trim().min(1).max(128).optional(),
    /** 显式平台覆盖；缺省从 agent.platform_id / adapter_type 推导。 */
    platformId: z.string().trim().max(64).optional(),
    /** 显式模型；不填使用智能体已配置的模型。 */
    model: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type StartRunInput = z.infer<typeof StartRunSchema>;

export interface RunView {
  id: string;
  issueId: string | null;
  agentId: string;
  state: RunState;
  branch: string | null;
  workdir: string | null;
  exitCode: number | null;
  inputTokens: number;
  outputTokens: number;
  costMicroYuan: number;
  errorCode: string | null;
  errorMessage: string | null;
  logPath: string | null;
  diff: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface RunEventView {
  seq: number;
  type: string;
  payload: unknown;
  at: string;
}

export class RunServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR' | 'POLICY_DENIED';
  readonly details?: unknown;

  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR' | 'POLICY_DENIED',
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'RunServiceError';
    this.code = code;
    this.details = details;
  }
}
