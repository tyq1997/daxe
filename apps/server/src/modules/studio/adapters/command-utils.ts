import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  maxReloadLevel,
  type ReloadLevel,
  type StudioDiagnostic,
  type StudioFileChange,
} from '@daex/studio-core';
import { redactSecrets } from '../../../lib/security.ts';

/** 移除终端 ANSI 颜色/光标转义序列，确保日志与报错解析稳定。 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

/** 对日志行做基础密钥脱敏与截断。 */
export function sanitizeLogLine(line: string, maxLen = 4000): string {
  const cleaned = redactSecrets(stripAnsi(line)).replace(/\r$/, '');
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

const UNSAFE_SHELL_META_RE = /[;&|`$<>^\r\n\0]/;

/**
 * 安全拆分命令字符串为 `[command, ...args]`：
 * 支持单引号/双引号参数，拒绝控制字符与常见 Shell 注入元字符（不经过 `/bin/sh` 解析）。
 */
export function parseSafeCommandString(commandLine: string): { command: string; args: string[] } {
  const trimmed = commandLine.trim();
  if (!trimmed) {
    throw new Error('启动命令不能为空');
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error('启动命令存在未闭合的引号');
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error('启动命令不能为空');
  }

  for (const token of tokens) {
    if (UNSAFE_SHELL_META_RE.test(token)) {
      throw new Error(`启动命令包含不允许的字符或元字符：${token}`);
    }
  }

  return { command: tokens[0]!, args: tokens.slice(1) };
}

/**
 * 剥离 Vite CLI 参数中用户自带的 `--port`/`-p`/`--host`/`--strictPort` 选项，
 * 以便统一注入由运行时管理器分配的受控端口与主机，杜绝“按用户端口启动却等待分配端口导致超时”。
 */
export function stripVitePortAndHostArgs(args: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--port' || arg === '-p') {
      // 跳过紧随其后的端口值（若存在且非下一开关）
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (/^--port=/.test(arg) || /^-p=/.test(arg) || /^-p\d+$/.test(arg)) {
      continue;
    }
    if (arg === '--host') {
      // `--host` 可无值（布尔形式）或带主机名值
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (/^--host=/.test(arg)) {
      continue;
    }
    if (arg === '--strictPort' || arg === '--no-strictPort') {
      continue;
    }
    cleaned.push(arg);
  }
  return cleaned;
}

/**
 * 跨平台安全拉起子进程：
 * - 优先直接调用 `node` (`process.execPath`) 或独立可执行文件（`shell: false`）；
 * - Windows 下对 `pnpm`/`npm`/`yarn`/`bun`/`npx` 等 `.cmd` 封装脚本，经 `cmd.exe /d /s /c` 且参数已过安全白名单校验执行；
 * - POSIX 下使用 `detached: true` 建立独立进程组，便于 `kill(-pid)` 整树终止。
 */
export function spawnStudioChild(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
  },
): ChildProcess {
  let execCommand = command;
  let execArgs = [...args];

  if (execCommand === 'node') {
    execCommand = process.execPath;
  }

  const isWinCmdTool =
    process.platform === 'win32' &&
    (/^(?:pnpm|npm|yarn|bun|npx|vite)$/i.test(execCommand) || /\.(?:cmd|bat)$/i.test(execCommand));

  if (isWinCmdTool) {
    const comspec = process.env['ComSpec'] || 'cmd.exe';
    execArgs = ['/d', '/s', '/c', execCommand, ...execArgs];
    execCommand = comspec;
  }

  return spawn(execCommand, execArgs, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

/** 在项目目录下查找本地 `node_modules/vite/bin/vite.js` 入口脚本。 */
export function findLocalViteBinJs(serviceCwd: string, projectRoot?: string): string | null {
  const candidates = [join(serviceCwd, 'node_modules', 'vite', 'bin', 'vite.js')];
  if (projectRoot && projectRoot !== serviceCwd) {
    candidates.push(join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 构造按行切分输出流的回调包装器。 */
export function createLineSplitter(onLine: (line: string) => void): {
  push: (chunk: Buffer | string) => void;
  flush: () => void;
} {
  let remainder = '';
  return {
    push(chunk: Buffer | string) {
      remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = remainder.split(/\r?\n/);
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        onLine(line);
      }
    },
    flush() {
      if (remainder.length > 0) {
        onLine(remainder);
        remainder = '';
      }
    },
  };
}

function normalizeChangePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

const L3_DEPENDENCY_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  '.npmrc',
  'pnpm-workspace.yaml',
]);

const L2_CONFIG_FILE_RE =
  /^(?:vite\.config\.(?:[cm]?[jt]s)|vitest\.config\.(?:[cm]?[jt]s)|tailwind\.config\.(?:[cm]?[jt]s)|postcss\.config\.(?:[cm]?[jt]s)|tsconfig(?:\.[^/]+)?\.json|\.env(?:\.[^/]+)?|index\.html)$/;

const L4_FULL_BUILD_FILE_RE =
  /^(?:dockerfile(?:\.[^/]+)?|docker-compose\.ya?ml|makefile|cmakelists\.txt|cargo\.toml|wrangler\.toml|vercel\.json|netlify\.toml|nginx\.conf)$|\.wasm$/;

/**
 * Vite Web 项目四级文件变更分类器：
 * - CSS/TSX/JSX/TS/JS/Vue/Svelte/静态资源 → `L1_HMR`；
 * - `vite.config.*` / `.env*` / `tsconfig*.json` / `tailwind.config.*` / `postcss.config.*` / `index.html` / `.daxe/project.yaml` → `L2_RELOAD`；
 * - `package.json` / lockfile（`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`bun.lock*`） → `L3_REINSTALL_RESTART`；
 * - 构建镜像/原生工具链/WASM（`Dockerfile`、`Cargo.toml`、`Makefile`、`*.wasm`） → `L4_FULL_BUILD`。
 */
export function classifyViteWebFilePath(filePath: string): ReloadLevel {
  const normalized = normalizeChangePath(filePath).toLowerCase();
  if (!normalized) return 'L1_HMR';

  if (normalized === '.daxe/project.yaml' || normalized.endsWith('/.daxe/project.yaml')) {
    return 'L2_RELOAD';
  }

  const base = normalized.split('/').at(-1) ?? normalized;

  if (L3_DEPENDENCY_FILES.has(base)) {
    return 'L3_REINSTALL_RESTART';
  }
  if (L4_FULL_BUILD_FILE_RE.test(base) || L4_FULL_BUILD_FILE_RE.test(normalized)) {
    return 'L4_FULL_BUILD';
  }
  if (L2_CONFIG_FILE_RE.test(base)) {
    return 'L2_RELOAD';
  }
  return 'L1_HMR';
}

/** 批量文件变更取最高更新级别（`vite-web`）。 */
export function classifyViteWebChanges(changes: readonly StudioFileChange[]): ReloadLevel {
  if (changes.length === 0) return 'L1_HMR';
  return maxReloadLevel(changes.map((c) => classifyViteWebFilePath(c.path)));
}

/**
 * `generic-web` 文件变更分类器：
 * - 纯静态 HTML 目录模式下文件改动统一触发 `L2_RELOAD`（浏览器整页刷新）；
 * - `package.json`/lockfile 改动触发 `L3_REINSTALL_RESTART`；
 * - 常规 dev 命令模式同四级策略。
 */
export function classifyGenericWebChanges(
  changes: readonly StudioFileChange[],
  mode: 'static' | 'dev-command' = 'dev-command',
): ReloadLevel {
  if (changes.length === 0) return mode === 'static' ? 'L2_RELOAD' : 'L1_HMR';
  const levels = changes.map((c): ReloadLevel => {
    const baseLevel = classifyViteWebFilePath(c.path);
    if (mode === 'static' && baseLevel === 'L1_HMR') {
      return 'L2_RELOAD';
    }
    return baseLevel;
  });
  return maxReloadLevel(levels);
}

function relativizeDiagnosticFile(rawFile: string, projectRoot?: string): string {
  const cleaned = rawFile.trim().replace(/^file:\/\//i, '');
  if (!projectRoot) return cleaned.replace(/\\/g, '/');
  try {
    if (isAbsolute(cleaned)) {
      const rel = relative(projectRoot, cleaned);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return rel.split(sep).join('/');
      }
    }
  } catch {
    // 忽略路径归一化失败
  }
  return cleaned.replace(/\\/g, '/');
}

// TypeScript 错误格式 1：src/App.tsx(12,5): error TS2322: ...
const TS_PAREN_RE = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/i;
// TypeScript 错误格式 2：src/App.tsx:12:5 - error TS2322: ...
const TS_COLON_RE = /^(.+?):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d+):\s*(.+)$/i;
// esbuild / Vite 转换错误：/path/src/App.tsx:14:8: ERROR: Expected ";" ...
const ESBUILD_LOC_RE = /^(.+?):(\d+):(\d+):\s*(ERROR|WARNING):\s*(.+)$/;
// Vite 可选前置时间戳（如 `14:05:12 [vite] ...` 或 `2:05:12 PM [vite] ...`）
const VITE_TIMESTAMP_PREFIX_RE = /^\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?\s+/i;
// Vite Internal server error
const VITE_INTERNAL_ERR_RE = /^\[vite\]\s*Internal server error:\s*(.+)$/i;
// Vite plugin error header
const VITE_PLUGIN_ERR_RE = /^\[plugin:([^\]]+)\]\s*(.+)$/;
// Vite error location line: File: /path/src/App.tsx:12:4
const VITE_FILE_LOC_RE = /^(?:File|at)\s*:?\s*(.+?):(\d+):(\d+)\s*$/i;
// Failed to resolve import
const VITE_RESOLVE_RE = /^Failed to resolve import\s+"([^"]+)"\s+from\s+"([^"]+)"/i;
// JS SyntaxError / ReferenceError / TypeError printed directly
const JS_SYNTAX_ERR_RE = /^(SyntaxError|TypeError|ReferenceError):\s*(.+)$/;

function parsePositiveInt(raw: string): number | undefined {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

export interface CompilerOutputParserOptions {
  projectRoot?: string;
  serviceId?: string;
}

/**
 * 解析 Vite / esbuild / Rollup / TypeScript 实时标准输出与错误流，提炼结构化 `StudioDiagnostic`。
 */
export class CompilerOutputParser {
  private readonly projectRoot?: string;
  private readonly serviceId?: string;
  private pendingHeader: { source: StudioDiagnostic['source']; message: string; code?: string } | null = null;

  constructor(options: CompilerOutputParserOptions = {}) {
    this.projectRoot = options.projectRoot;
    this.serviceId = options.serviceId;
  }

  /**
   * 喂入单行日志：
   * - 若命中编译/TS/打包报错，返回解析后的 `StudioDiagnostic`；
   * - 若命中明确的编译恢复信号（如 `[vite] hmr update` / `[vite] page reload`），返回 `{ clearCompilerErrors: true }`。
   */
  feedLine(rawLine: string): {
    diagnostic?: StudioDiagnostic;
    clearCompilerErrors?: boolean;
  } {
    const rawTrimmed = stripAnsi(rawLine).trim();
    if (!rawTrimmed) return {};
    const line = rawTrimmed.replace(VITE_TIMESTAMP_PREFIX_RE, '');

    // Vite 成功完成 HMR 或页面重载时，清理旧的编译期报错。
    if (/^\[vite\]\s+(?:hmr update|page reload)\b/i.test(line)) {
      this.pendingHeader = null;
      return { clearCompilerErrors: true };
    }

    const nowIso = new Date().toISOString();

    const tsParen = TS_PAREN_RE.exec(line);
    if (tsParen) {
      this.pendingHeader = null;
      return {
        diagnostic: {
          id: randomUUID(),
          source: 'typescript',
          severity: tsParen[4]!.toLowerCase() === 'warning' ? 'warning' : 'error',
          file: relativizeDiagnosticFile(tsParen[1]!, this.projectRoot),
          line: Number.parseInt(tsParen[2]!, 10),
          column: Number.parseInt(tsParen[3]!, 10),
          code: tsParen[5]!,
          message: tsParen[6]!.trim(),
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const tsColon = TS_COLON_RE.exec(line);
    if (tsColon) {
      this.pendingHeader = null;
      return {
        diagnostic: {
          id: randomUUID(),
          source: 'typescript',
          severity: tsColon[4]!.toLowerCase() === 'warning' ? 'warning' : 'error',
          file: relativizeDiagnosticFile(tsColon[1]!, this.projectRoot),
          line: Number.parseInt(tsColon[2]!, 10),
          column: Number.parseInt(tsColon[3]!, 10),
          code: tsColon[5]!,
          message: tsColon[6]!.trim(),
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const esbuildLoc = ESBUILD_LOC_RE.exec(line);
    if (esbuildLoc) {
      const prev = this.pendingHeader;
      this.pendingHeader = null;
      const parsedLine = parsePositiveInt(esbuildLoc[2]!);
      const parsedCol = parsePositiveInt(esbuildLoc[3]!);
      return {
        diagnostic: {
          id: randomUUID(),
          source: prev?.source ?? 'compiler',
          severity: esbuildLoc[4] === 'WARNING' ? 'warning' : 'error',
          file: relativizeDiagnosticFile(esbuildLoc[1]!, this.projectRoot),
          ...(parsedLine !== undefined ? { line: parsedLine } : {}),
          ...(parsedCol !== undefined ? { column: parsedCol } : {}),
          ...(prev?.code ? { code: prev.code } : {}),
          message: esbuildLoc[5]!.trim(),
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const fileLoc = VITE_FILE_LOC_RE.exec(line);
    if (fileLoc && this.pendingHeader) {
      const prev = this.pendingHeader;
      this.pendingHeader = null;
      const parsedLine = parsePositiveInt(fileLoc[2]!);
      const parsedCol = parsePositiveInt(fileLoc[3]!);
      return {
        diagnostic: {
          id: randomUUID(),
          source: prev.source,
          severity: 'error',
          file: relativizeDiagnosticFile(fileLoc[1]!, this.projectRoot),
          ...(parsedLine !== undefined ? { line: parsedLine } : {}),
          ...(parsedCol !== undefined ? { column: parsedCol } : {}),
          ...(prev.code ? { code: prev.code } : {}),
          message: prev.message,
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const viteInternal = VITE_INTERNAL_ERR_RE.exec(line);
    if (viteInternal) {
      const message = viteInternal[1]!.trim();
      this.pendingHeader = { source: 'compiler', message };
      // Vite 6 常先打印 "Internal server error: Transform failed with N error:"，
      // 下一行才是带精确文件/行号的 esbuild ERROR 行，避免产两条冗余诊断。
      if (/^Transform failed with \d+ error/i.test(message)) {
        return {};
      }
      return {
        diagnostic: {
          id: randomUUID(),
          source: 'compiler',
          severity: 'error',
          message,
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const pluginErr = VITE_PLUGIN_ERR_RE.exec(line);
    if (pluginErr) {
      const pluginName = pluginErr[1]!.trim();
      const message = pluginErr[2]!.trim();
      this.pendingHeader = {
        source: pluginName.includes('typescript') ? 'typescript' : 'compiler',
        code: pluginName,
        message,
      };
      // 如果只是 "Transform failed with 1 error:" 引导行，等下一行具体位置再产出
      if (/^Transform failed with \d+ error/i.test(message)) {
        return {};
      }
      return {
        diagnostic: {
          id: randomUUID(),
          source: this.pendingHeader.source,
          severity: 'error',
          code: pluginName,
          message,
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const resolveErr = VITE_RESOLVE_RE.exec(line);
    if (resolveErr) {
      this.pendingHeader = null;
      return {
        diagnostic: {
          id: randomUUID(),
          source: 'bundler',
          severity: 'error',
          file: relativizeDiagnosticFile(resolveErr[2]!, this.projectRoot),
          message: line,
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    const jsSyntax = JS_SYNTAX_ERR_RE.exec(line);
    if (jsSyntax) {
      this.pendingHeader = null;
      return {
        diagnostic: {
          id: randomUUID(),
          source: 'compiler',
          severity: 'error',
          code: jsSyntax[1]!,
          message: `${jsSyntax[1]}: ${jsSyntax[2]!.trim()}`,
          serviceId: this.serviceId,
          timestamp: nowIso,
          count: 1,
        },
      };
    }

    return {};
  }
}
