/**
 * 远程 Agent 探测（TAN-9893 / M8-2）：探测已安装客户端、版本、登录态与能力。
 * 纯函数 + 注入 exec，5s 超时、并发、结果缓存由调用方负责。
 */

export const AGENT_KINDS = [
  'dsh',
  'codex',
  'claude',
  'gemini',
  'coze',
  'workbuddy',
  'antigravity',
  'external',
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export interface AgentProbe {
  kind: AgentKind;
  installed: boolean;
  version: string | null;
  login: 'logged-in' | 'logged-out' | 'unknown';
  models: string[];
  concurrency: number;
  /** ok=可用；missing=未安装；logged-out=未登录；timeout=超时；offline/paused=配置侧状态。 */
  status: 'ok' | 'missing' | 'logged-out' | 'timeout' | 'error' | 'offline' | 'paused';
  error?: string;
}

export type ProbeExec = (
  command: string,
  args: string[],
) => Promise<{ stdout: string; stderr?: string }>;

const COMMANDS: Array<{
  kind: AgentKind;
  command: string;
  args: string[];
  models: string[];
  concurrency: number;
}> = [
  { kind: 'dsh', command: 'dsh', args: ['--version'], models: [], concurrency: 4 },
  { kind: 'codex', command: 'codex', args: ['--version'], models: ['gpt-5'], concurrency: 2 },
  {
    kind: 'claude',
    command: 'claude',
    args: ['--version'],
    models: ['claude-sonnet'],
    concurrency: 2,
  },
  {
    kind: 'gemini',
    command: 'gemini',
    args: ['--version'],
    models: ['gemini-2.5'],
    concurrency: 1,
  },
  { kind: 'coze', command: 'coze', args: ['--version'], models: [], concurrency: 1 },
  { kind: 'workbuddy', command: 'workbuddy', args: ['--version'], models: [], concurrency: 1 },
  { kind: 'antigravity', command: 'agy', args: ['--version'], models: [], concurrency: 1 },
];

export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/** 解析版本输出（取第一个 x.y.z，缺省整行）。 */
export function parseVersion(output: string): string | null {
  const match = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/.exec(output);
  return match?.[0] ?? (output.trim() || null);
}

/** ENOENT/command not found → missing；其它失败 → error。 */
function classifyError(error: unknown): Pick<AgentProbe, 'status' | 'error'> {
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT|not found|不是内部或外部命令|command not found/i.test(message)) {
    return { status: 'missing', error: '未安装' };
  }
  return { status: 'error', error: message };
}

export async function probeOne(
  kind: AgentKind,
  exec: ProbeExec,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<AgentProbe> {
  const spec = COMMANDS.find((item) => item.kind === kind);
  if (!spec) {
    // external 等远程类型没有本机 CLI 探针；由桌面库配置快照上报，不能伪造为已安装。
    return {
      kind,
      installed: false,
      version: null,
      login: 'unknown',
      models: [],
      concurrency: 1,
      status: 'missing',
      error: '该类型无本机 CLI 探针，请使用桌面库配置快照',
    };
  }
  const base: AgentProbe = {
    kind,
    installed: false,
    version: null,
    login: 'unknown',
    models: spec.models,
    concurrency: spec.concurrency,
    status: 'missing',
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('PROBE_TIMEOUT')), timeoutMs);
    });
    const result = await Promise.race([exec(spec.command, spec.args), timeout]);
    const stdout = result.stdout ?? '';
    const version = parseVersion(stdout);
    const loggedOut = /login|logged out|未登录|unauthorized/i.test(
      `${stdout} ${result.stderr ?? ''}`,
    );
    return {
      ...base,
      installed: true,
      version,
      login: loggedOut ? 'logged-out' : 'logged-in',
      status: loggedOut ? 'logged-out' : 'ok',
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'PROBE_TIMEOUT') {
      return { ...base, installed: true, status: 'timeout', error: `探测超过 ${timeoutMs}ms` };
    }
    return { ...base, ...classifyError(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 并发探测全部 Agent；任一失败不影响其它（不阻塞、不抛出）。 */
export async function probeAgents(
  exec: ProbeExec,
  options: { timeoutMs?: number } = {},
): Promise<AgentProbe[]> {
  return Promise.all(COMMANDS.map((item) => probeOne(item.kind, exec, options.timeoutMs)));
}

export interface ProbeCache {
  get(key: string): AgentProbe[] | undefined;
  set(key: string, value: AgentProbe[]): void;
}

export class MemoryProbeCache implements ProbeCache {
  private readonly store = new Map<string, { at: number; value: AgentProbe[] }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(ttlMs = 30_000, now: () => number = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.now = now;
  }
  get(key: string): AgentProbe[] | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key: string, value: AgentProbe[]): void {
    this.store.set(key, { at: this.now(), value });
  }
}
