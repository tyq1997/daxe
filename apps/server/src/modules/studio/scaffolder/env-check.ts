import { execFile } from 'node:child_process';
import type { PackageManager } from '@daex/studio-core';

export interface ToolProbeOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export type ToolExecFn = (
  tool: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ToolProbeOutput>;

export interface ToolEnvStatus {
  tool: 'node' | 'pnpm' | 'npm' | 'git';
  available: boolean;
  version: string | null;
  rawOutput: string | null;
  minVersion?: string;
  meetsMinVersion: boolean;
  hint?: string;
}

export interface StudioEnvCheckResult {
  ok: boolean;
  platform: string;
  arch: string;
  tools: {
    node: ToolEnvStatus;
    pnpm: ToolEnvStatus;
    npm: ToolEnvStatus;
    git: ToolEnvStatus;
  };
  recommendedPackageManager: Extract<PackageManager, 'pnpm' | 'npm'> | null;
  missingHints: string[];
  checkedAt: string;
}

export interface CheckStudioEnvOptions {
  minNodeVersion?: string;
  preferredPackageManager?: PackageManager;
  timeoutMs?: number;
  execTool?: ToolExecFn;
}

const DEFAULT_MIN_NODE_VERSION = '>=20.0.0';
const DEFAULT_TIMEOUT_MS = 5000;

const ALLOWED_TOOLS = new Set(['node', 'pnpm', 'npm', 'git']);

const INSTALL_HINTS: Readonly<Record<'node' | 'pnpm' | 'npm' | 'git', string>> = {
  node: '请安装 Node.js 20 LTS 或更高版本：https://nodejs.org/',
  pnpm: '可通过 `npm install -g pnpm` 或 `corepack enable pnpm` 安装 pnpm：https://pnpm.io/installation',
  npm: 'npm 通常随 Node.js 一同安装，请重新安装 Node.js LTS 版本。',
  git: '请安装 Git 命令行工具：https://git-scm.com/downloads',
};

const defaultExecTool: ToolExecFn = (tool, args, timeoutMs) =>
  new Promise<ToolProbeOutput>((resolveProbe) => {
    if (!ALLOWED_TOOLS.has(tool)) {
      resolveProbe({ ok: false, stdout: '', stderr: '', error: `不允许检测未知工具：${tool}` });
      return;
    }
    const isWinCmdTool = process.platform === 'win32' && (tool === 'pnpm' || tool === 'npm');
    const command = isWinCmdTool ? 'cmd.exe' : tool;
    const finalArgs = isWinCmdTool ? ['/d', '/s', '/c', tool, ...args] : [...args];

    execFile(
      command,
      finalArgs,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolveProbe({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
            error: error.message,
          });
          return;
        }
        resolveProbe({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
  });

/** 从 `--version` 输出提取主语义化版本号（如 `v24.18.0` -> `24.18.0`）。 */
export function parseSemverVersion(raw: string): string | null {
  const match = raw.match(/\b(?:v)?(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]+)?\b/);
  return match?.[1] ?? null;
}

function compareSemverCore(a: string, b: string): number {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 轻量校验实际版本是否满足最低版本表达式（支持 `>=20.0.0` / `20.10.0`）。 */
export function satisfiesMinVersion(actual: string | null, minSpec: string): boolean {
  if (!actual) return false;
  const cleanedSpec = minSpec.trim().replace(/^>=\s*/, '').replace(/^v/i, '');
  const minVersion = parseSemverVersion(cleanedSpec);
  if (!minVersion) return true;
  return compareSemverCore(actual, minVersion) >= 0;
}

async function probeTool(
  execTool: ToolExecFn,
  tool: 'node' | 'pnpm' | 'npm' | 'git',
  timeoutMs: number,
  minVersion?: string,
): Promise<ToolEnvStatus> {
  const result = await execTool(tool, ['--version'], timeoutMs);
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const version = result.ok ? parseSemverVersion(combined) : null;
  const available = result.ok && version !== null;
  const meetsMinVersion = available
    ? minVersion
      ? satisfiesMinVersion(version, minVersion)
      : true
    : false;

  let hint: string | undefined;
  if (!available) {
    hint = INSTALL_HINTS[tool];
  } else if (minVersion && !meetsMinVersion) {
    hint = `${tool} 当前版本为 ${version}，低于要求 ${minVersion}。${INSTALL_HINTS[tool]}`;
  }

  return {
    tool,
    available,
    version,
    rawOutput: combined || null,
    ...(minVersion ? { minVersion } : {}),
    meetsMinVersion,
    ...(hint ? { hint } : {}),
  };
}

/** 检测本机 Node / pnpm / npm / Git 版本与缺失提示。 */
export async function checkStudioEnvironment(
  options: CheckStudioEnvOptions = {},
): Promise<StudioEnvCheckResult> {
  const execTool = options.execTool ?? defaultExecTool;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minNodeVersion = options.minNodeVersion ?? DEFAULT_MIN_NODE_VERSION;

  const [node, pnpm, npm, git] = await Promise.all([
    probeTool(execTool, 'node', timeoutMs, minNodeVersion),
    probeTool(execTool, 'pnpm', timeoutMs),
    probeTool(execTool, 'npm', timeoutMs),
    probeTool(execTool, 'git', timeoutMs),
  ]);

  let recommendedPackageManager: Extract<PackageManager, 'pnpm' | 'npm'> | null = null;
  if (options.preferredPackageManager === 'npm' && npm.available) {
    recommendedPackageManager = 'npm';
  } else if (pnpm.available) {
    recommendedPackageManager = 'pnpm';
  } else if (npm.available) {
    recommendedPackageManager = 'npm';
  }

  const missingHints: string[] = [];
  if (!node.meetsMinVersion && node.hint) missingHints.push(node.hint);
  if (!pnpm.available && !npm.available) {
    missingHints.push('未检测到 pnpm 或 npm，无法自动安装依赖。');
    missingHints.push(INSTALL_HINTS.pnpm);
  } else if (!pnpm.available && pnpm.hint) {
    missingHints.push(`（可选）${pnpm.hint}`);
  }
  if (!git.available && git.hint) missingHints.push(`（可选）${git.hint}`);

  const ok = node.meetsMinVersion && recommendedPackageManager !== null;

  return {
    ok,
    platform: process.platform,
    arch: process.arch,
    tools: { node, pnpm, npm, git },
    recommendedPackageManager,
    missingHints,
    checkedAt: new Date().toISOString(),
  };
}
