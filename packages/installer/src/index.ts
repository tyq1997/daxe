/**
 * DSH 安装助手（TAN-9895 / TAN-10075 返工）。
 * DSH 官方 npm 包：`@deepseek-ai/dsh`（bin: `dsh`）。
 * 安装后用 `dsh --version` 做健康检查；远程设备另需本仓库 `daex-device` CLI
 * （packages/device-agent），见 docs/agent-integration/dsh.md。
 */

export type InstallPlatform = 'windows' | 'posix';

export interface InstallPlanInput {
  platform: InstallPlatform;
  serverUrl: string;
  deviceName: string;
  /** npm 包名（默认 @deepseek-ai/dsh@0.2.2-rc.5）；测试/私有源可覆盖。 */
  packageSpec?: string;
  installDir?: string;
}

export interface InstallPlan {
  platform: InstallPlatform;
  steps: string[];
  commands: string[];
  healthcheck: string;
  rollback: string[];
  retryHint: string;
}

export interface HealthResult {
  ok: boolean;
  version: string | null;
  agents: string[];
  error?: string;
}

export type HealthExec = (command: string, args: string[]) => Promise<{ stdout: string }>;

const DSH_PACKAGE = '@deepseek-ai/dsh';
const DSH_VERSION = '0.2.2-rc.5';

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 生成跨平台安装计划：Node 检查 → npm 安装 DSH → dsh --version。 */
export function buildDshInstallPlan(input: InstallPlanInput): InstallPlan {
  const serverUrl = input.serverUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(serverUrl)) throw new Error('serverUrl 必须是 http(s) 地址');
  if (!input.deviceName.trim()) throw new Error('deviceName 不能为空');
  const pkg = input.packageSpec ?? `${DSH_PACKAGE}@${DSH_VERSION}`;

  if (input.platform === 'windows') {
    const dir = input.installDir ?? '%USERPROFILE%\\.dsh';
    return {
      platform: 'windows',
      steps: ['确认 Node.js ≥ 22', `从 npm 安装 DSH（${DSH_PACKAGE}）`, '健康检查 dsh --version'],
      commands: ['node --version', `npm install -g ${pkg}`, 'dsh --version'],
      healthcheck: 'dsh --version',
      rollback: [
        `npm uninstall -g ${DSH_PACKAGE}`,
        `Remove-Item -Recurse -Force ${psQuote(dir)} -ErrorAction SilentlyContinue`,
      ],
      retryHint:
        '若安装失败：以管理员身份重开 PowerShell，确认 npm 源可访问后重试；包不存在时按 https://github.com/deepseek-ai/deepseek-harness 官方 README 安装。',
    };
  }

  const dir = input.installDir ?? '$HOME/.dsh';
  const quotedServer = shQuote(serverUrl);
  void quotedServer;
  return {
    platform: 'posix',
    steps: ['确认 Node.js ≥ 22', `从 npm 安装 DSH（${DSH_PACKAGE}）`, '健康检查 dsh --version'],
    commands: ['node --version', `npm install -g ${pkg}`, 'dsh --version'],
    healthcheck: 'dsh --version',
    rollback: [`npm uninstall -g ${DSH_PACKAGE}`, `rm -rf ${dir}`],
    retryHint:
      '若权限不足：使用 nvm 或 `npm config set prefix ~/.local`；包不存在时按官方 README 安装。',
  };
}

/** 解析健康检查输出：优先 JSON（{ok,version,agents}），否则按 `dsh --version` 文本解析版本。 */
export function parseHealthOutput(stdout: string): HealthResult {
  const trimmed = stdout.trim();
  if (trimmed && !trimmed.startsWith('{')) {
    const version = /\d+\.\d+[^\s]*/.exec(trimmed)?.[0] ?? null;
    return version
      ? { ok: true, version, agents: ['dsh'] }
      : { ok: false, version: null, agents: [], error: '无法解析 dsh --version 输出' };
  }
  try {
    const parsed = JSON.parse(stdout) as { ok?: unknown; version?: unknown; agents?: unknown };
    const agents = Array.isArray(parsed.agents) ? parsed.agents.map(String) : [];
    return {
      ok: parsed.ok === true,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      agents,
    };
  } catch {
    return { ok: false, version: null, agents: [], error: '健康检查输出不是合法 JSON' };
  }
}

/** 执行 `dsh --version`，带超时；失败返回 ok=false + 原因。 */
export async function runHealthCheck(exec: HealthExec, timeoutMs = 5000): Promise<HealthResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('HEALTH_TIMEOUT')), timeoutMs);
    });
    const result = await Promise.race([exec('dsh', ['--version']), timeout]);
    return parseHealthOutput(result.stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      version: null,
      agents: [],
      error: message === 'HEALTH_TIMEOUT' ? `健康检查超过 ${timeoutMs}ms` : message,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface AgentInstallGuide {
  platformId: string;
  label: string;
  installCommands: string[];
  loginCommand: string | null;
  healthcheck: string;
  docUrl: string;
}

const INSTALL_GUIDES: Record<string, Omit<AgentInstallGuide, 'platformId'>> = {
  'deepseek-harness': {
    label: 'DSH (DeepSeek Harness)',
    installCommands: [`npm install -g ${DSH_PACKAGE}@${DSH_VERSION}`],
    loginCommand: 'dsh login',
    healthcheck: 'dsh --version',
    docUrl: 'https://github.com/deepseek-ai/deepseek-harness',
  },
  codex: {
    label: 'Codex CLI',
    installCommands: ['npm install -g @openai/codex'],
    loginCommand: 'codex login',
    healthcheck: 'codex --version',
    docUrl: 'https://github.com/openai/codex',
  },
  claude: {
    label: 'Claude Code',
    installCommands: ['npm install -g @anthropic-ai/claude-code'],
    loginCommand: 'claude login',
    healthcheck: 'claude --version',
    docUrl: 'https://docs.anthropic.com/en/docs/claude-code',
  },
  workbuddy: {
    label: 'WorkBuddy',
    installCommands: ['请安装 WorkBuddy 桌面客户端或 CodeBuddy CLI'],
    loginCommand: '请在 WorkBuddy 客户端内完成扫码或账号登录',
    healthcheck: 'codebuddy --version',
    docUrl: 'https://www.daxe.online/docs/workbuddy',
  },
  'anti-gravity': {
    label: '反重力（AntiGravity）',
    installCommands: ['请安装 AntiGravity 桌面端并启用 agy CLI'],
    loginCommand: '请在 AntiGravity 客户端完成账号登录',
    healthcheck: 'agy --version',
    docUrl: 'https://www.daxe.online/docs/antigravity',
  },
  grok: {
    label: 'Grok Build',
    installCommands: ['npm install -g @xai/grok-cli'],
    loginCommand: 'grok login',
    healthcheck: 'grok --version',
    docUrl: 'https://docs.x.ai/',
  },
};

/** 返回各主流智能体平台的安装、登录与健康检查指引。 */
export function buildAgentInstallGuide(platformId: string): AgentInstallGuide | null {
  const key = platformId === 'dsh' ? 'deepseek-harness' : platformId === 'antigravity' ? 'anti-gravity' : platformId;
  const entry = INSTALL_GUIDES[key];
  return entry ? { platformId: key, ...entry } : null;
}