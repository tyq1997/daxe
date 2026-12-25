/**
 * Daxe Studio 部署与服务器配置（默认本地部署）+ 代码仓库管理与一键推送服务。
 *
 * 持久化策略：
 * - 每项目配置写入 `<workspacePath>/.daxe/studio-deploy.local.json`，并自动确保 `.daxe/*.local.json`
 *   被写入项目 `.gitignore`，防止任何服务器地址/私钥路径误提交进代码仓库；
 * - 本地部署默认使用独立静态 HTTP 服务器（`127.0.0.1:<port>`）托管构建产物目录（默认 `dist`），
 *   同时可选将产物镜像同步到本机指定目录（如本地 Nginx/IIS 站点目录）；
 * - 远程 SSH 与自定义命令部署均复用构建流程，并返回结构化日志与最近部署历史。
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';

export const DeployModeSchema = z.enum(['local', 'ssh', 'custom']);
export type StudioDeployMode = z.infer<typeof DeployModeSchema>;

export const StudioDeployConfigSchema = z
  .object({
    mode: DeployModeSchema.default('local'),
    buildBeforeDeploy: z.boolean().default(true),
    buildCommand: z.string().trim().max(240).default(''),
    outputDir: z.string().trim().min(1).max(240).default('dist'),
    local: z
      .object({
        host: z.string().trim().min(1).max(64).default('127.0.0.1'),
        port: z.coerce.number().int().min(0).max(65535).default(0),
        exportDir: z.string().trim().max(512).default(''),
      })
      .default({ host: '127.0.0.1', port: 0, exportDir: '' }),
    ssh: z
      .object({
        host: z.string().trim().max(255).default(''),
        port: z.coerce.number().int().min(1).max(65535).default(22),
        username: z.string().trim().max(120).default('root'),
        remotePath: z.string().trim().max(512).default('/var/www/html'),
        privateKeyPath: z.string().trim().max(512).default(''),
        postDeployCommand: z.string().trim().max(500).default(''),
        publicUrl: z.string().trim().max(512).default(''),
      })
      .default({
        host: '',
        port: 22,
        username: 'root',
        remotePath: '/var/www/html',
        privateKeyPath: '',
        postDeployCommand: '',
        publicUrl: '',
      }),
    custom: z
      .object({
        command: z.string().trim().max(600).default(''),
        publicUrl: z.string().trim().max(512).default(''),
      })
      .default({ command: '', publicUrl: '' }),
  })
  .default({
    mode: 'local',
    buildBeforeDeploy: true,
    buildCommand: '',
    outputDir: 'dist',
    local: { host: '127.0.0.1', port: 0, exportDir: '' },
    ssh: {
      host: '',
      port: 22,
      username: 'root',
      remotePath: '/var/www/html',
      privateKeyPath: '',
      postDeployCommand: '',
      publicUrl: '',
    },
    custom: { command: '', publicUrl: '' },
  });

export type StudioDeployConfig = z.infer<typeof StudioDeployConfigSchema>;

export const StudioRepoAuthTypeSchema = z.enum(['system', 'token', 'ssh_key']);
export type StudioRepoAuthType = z.infer<typeof StudioRepoAuthTypeSchema>;

export const StudioRepoConfigPatchSchema = z
  .object({
    remoteName: z.string().trim().min(1).max(64).default('origin'),
    remoteUrl: z.string().trim().max(1024).default(''),
    branch: z.string().trim().min(1).max(120).default('main'),
    userName: z.string().trim().max(120).optional(),
    userEmail: z.string().trim().max(160).optional(),
    defaultCommitMessage: z.string().trim().max(240).optional(),
    authType: StudioRepoAuthTypeSchema.optional(),
    authUsername: z.string().trim().max(160).optional(),
    authToken: z.string().trim().max(512).optional(),
    clearAuthToken: z.boolean().optional(),
    sshKeyPath: z.string().trim().max(512).optional(),
    switchBranch: z.boolean().optional(),
    initIfMissing: z.boolean().default(true),
  })
  .strict();

export type StudioRepoConfigPatch = z.infer<typeof StudioRepoConfigPatchSchema>;

export const StudioRepoPushBodySchema = z
  .object({
    commitMessage: z.string().trim().max(300).optional(),
    remoteName: z.string().trim().min(1).max(64).optional(),
    branch: z.string().trim().min(1).max(120).optional(),
    autoCommit: z.boolean().default(true),
    setUpstream: z.boolean().default(true),
  })
  .strict();

export type StudioRepoPushBody = z.infer<typeof StudioRepoPushBodySchema>;

export const StudioDeployRunBodySchema = z
  .object({
    mode: DeployModeSchema.optional(),
    skipBuild: z.boolean().optional(),
  })
  .strict();

export type StudioDeployRunBody = z.infer<typeof StudioDeployRunBodySchema>;

export interface StudioDeployRecord {
  id: string;
  mode: StudioDeployMode;
  targetLabel: string;
  ok: boolean;
  url?: string;
  exportDir?: string;
  outputDir: string;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  message: string;
  logs: string[];
}

export interface StudioLocalDeployRuntime {
  running: boolean;
  url: string;
  port: number;
  host: string;
  outputDir: string;
  startedAt: string;
}

export interface StudioDeployState {
  config: StudioDeployConfig;
  localRuntime: StudioLocalDeployRuntime | null;
  history: StudioDeployRecord[];
}

export interface StudioRepoStatus {
  isGitRepo: boolean;
  branch: string;
  branches: string[];
  remoteName: string;
  remoteUrl: string;
  provider: 'github' | 'gitee' | 'gitlab' | 'custom' | 'none';
  dirtyCount: number;
  stagedCount: number;
  untrackedCount: number;
  changedFiles: Array<{ status: string; path: string }>;
  ahead: number;
  behind: number;
  lastCommit: {
    sha: string;
    shortSha: string;
    message: string;
    date: string;
    author: string;
  } | null;
  userName: string;
  userEmail: string;
  defaultCommitMessage: string;
  targetBranch?: string;
  authType?: StudioRepoAuthType;
  authUsername?: string;
  hasAuthToken?: boolean;
  sshKeyPath?: string;
}

export interface StudioRepoPushResult {
  ok: boolean;
  committed: boolean;
  commitSha?: string;
  branch: string;
  remoteName: string;
  remoteUrl: string;
  pushed: boolean;
  message: string;
  output: string[];
  status: StudioRepoStatus;
}

interface PersistedDeployRepoFile {
  version: 1;
  deploy: StudioDeployConfig;
  repoPrefs?: {
    remoteName?: string;
    targetBranch?: string;
    defaultCommitMessage?: string;
    authType?: StudioRepoAuthType;
    authUsername?: string;
    authToken?: string;
    sshKeyPath?: string;
  };
  history?: StudioDeployRecord[];
}

const LOCAL_CONFIG_REL_PATH = '.daxe/studio-deploy.local.json';
const GITIGNORE_ENTRY = '.daxe/*.local.json';

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function sanitizeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_COMMON_DIR'];
  return env;
}

function execProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; shell?: boolean; env?: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env ? { ...sanitizeEnv(), ...options.env } : sanitizeEnv(),
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: options.shell ?? false,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code as number)
            : 1;
        const combinedErr =
          (stderr || '').trim() ||
          (stdout || '').trim() ||
          ((error as { killed?: boolean }).killed ? `命令执行超时：${command} ${args.join(' ')}` : error.message);
        resolvePromise({
          ok: false,
          stdout: stdout ?? '',
          stderr: combinedErr,
          exitCode: code,
        });
      },
    );
  });
}

async function resolveGitRoot(workspacePath: string): Promise<string | null> {
  if (existsSync(join(workspacePath, '.git'))) return resolve(workspacePath);
  const res = await execProcess('git', ['rev-parse', '--show-toplevel'], {
    cwd: workspacePath,
    timeoutMs: 8_000,
  });
  if (!res.ok) return null;
  const top = res.stdout.trim();
  return top ? resolve(top) : null;
}

function formatGitSshCommand(keyPath: string): string {
  const normalized = keyPath.trim().replace(/\\/g, '/').replace(/"/g, '\\"');
  return `ssh -i "${normalized}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
}

function runShellCommand(
  cmd: string,
  cwd: string,
  timeoutMs = 180_000,
): Promise<{ ok: boolean; logs: string[]; exitCode: number | null }> {
  return new Promise((resolvePromise) => {
    const logs: string[] = [];
    const child = spawn(cmd, {
      cwd,
      env: sanitizeEnv(),
      shell: true,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      logs.push(`[timeout] 命令执行超过 ${Math.round(timeoutMs / 1000)}s 已中止`);
    }, timeoutMs);

    const pushChunk = (buf: Buffer) => {
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (const line of lines) {
        if (line.trim()) logs.push(line);
      }
      if (logs.length > 300) logs.splice(0, logs.length - 300);
    };

    child.stdout?.on('data', pushChunk);
    child.stderr?.on('data', pushChunk);
    child.on('error', (err) => {
      clearTimeout(timer);
      logs.push(err.message);
      resolvePromise({ ok: false, logs, exitCode: 1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, logs, exitCode: code });
    });
  });
}

function detectProvider(url: string): StudioRepoStatus['provider'] {
  const lower = url.trim().toLowerCase();
  if (!lower) return 'none';
  if (lower.includes('github.com')) return 'github';
  if (lower.includes('gitee.com')) return 'gitee';
  if (lower.includes('gitlab')) return 'gitlab';
  return 'custom';
}

function ensureLocalConfigIgnored(workspacePath: string): void {
  try {
    const giPath = join(workspacePath, '.gitignore');
    const existing = existsSync(giPath) ? readFileSync(giPath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const toAdd: string[] = [];
    if (!lines.includes(GITIGNORE_ENTRY)) toAdd.push(GITIGNORE_ENTRY);
    if (!lines.includes('node_modules') && !lines.includes('node_modules/')) {
      toAdd.push('node_modules');
    }
    if (toAdd.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(giPath, `${existing}${prefix}${toAdd.join('\n')}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function detectBuildCommand(workspacePath: string, configured: string): string {
  if (configured.trim()) return configured.trim();
  const pkgPath = join(workspacePath, 'package.json');
  if (!existsSync(pkgPath)) return '';
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
      packageManager?: string;
    };
    if (!pkg.scripts?.['build']) return '';
    if (existsSync(join(workspacePath, 'pnpm-lock.yaml')) || pkg.packageManager?.startsWith('pnpm')) {
      return 'pnpm run build';
    }
    if (existsSync(join(workspacePath, 'yarn.lock')) || pkg.packageManager?.startsWith('yarn')) {
      return 'yarn build';
    }
    if (existsSync(join(workspacePath, 'bun.lock')) || existsSync(join(workspacePath, 'bun.lockb'))) {
      return 'bun run build';
    }
    return 'npm run build';
  } catch {
    return '';
  }
}

function resolveSafeSubdir(workspacePath: string, relDir: string): string {
  const clean = relDir.trim() || 'dist';
  if (isAbsolute(clean) || clean.includes('..')) {
    throw appError('VALIDATION_ERROR', `产物目录必须是工作区内的安全相对路径：${relDir}`);
  }
  const root = resolve(workspacePath);
  const full = resolve(root, clean);
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw appError('VALIDATION_ERROR', `产物目录越界：${relDir}`);
  }
  return full;
}

interface ActiveLocalServer {
  server: Server;
  runtime: StudioLocalDeployRuntime;
}

/** Studio 项目级部署服务器与代码仓库管理器。 */
export class StudioDeployRepoService {
  private readonly localServers = new Map<string, ActiveLocalServer>();

  private configPath(workspacePath: string): string {
    return join(resolve(workspacePath), LOCAL_CONFIG_REL_PATH);
  }

  private readPersisted(workspacePath: string): PersistedDeployRepoFile {
    const file = this.configPath(workspacePath);
    if (!existsSync(file)) {
      return {
        version: 1,
        deploy: StudioDeployConfigSchema.parse({}),
        repoPrefs: { remoteName: 'origin', defaultCommitMessage: '' },
        history: [],
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedDeployRepoFile>;
      return {
        version: 1,
        deploy: StudioDeployConfigSchema.parse(parsed.deploy ?? {}),
        repoPrefs: parsed.repoPrefs ?? { remoteName: 'origin', defaultCommitMessage: '' },
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, 15) : [],
      };
    } catch {
      return {
        version: 1,
        deploy: StudioDeployConfigSchema.parse({}),
        repoPrefs: { remoteName: 'origin', defaultCommitMessage: '' },
        history: [],
      };
    }
  }

  private writePersisted(workspacePath: string, data: PersistedDeployRepoFile): void {
    const file = this.configPath(workspacePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    ensureLocalConfigIgnored(workspacePath);
  }

  getDeployState(projectId: string, workspacePath: string): StudioDeployState {
    const data = this.readPersisted(workspacePath);
    const active = this.localServers.get(projectId) ?? null;
    return {
      config: data.deploy,
      localRuntime: active ? active.runtime : null,
      history: data.history ?? [],
    };
  }

  updateDeployConfig(
    projectId: string,
    workspacePath: string,
    patch: unknown,
  ): StudioDeployState {
    const parsed = StudioDeployConfigSchema.parse(patch ?? {});
    const data = this.readPersisted(workspacePath);
    data.deploy = parsed;
    this.writePersisted(workspacePath, data);
    return this.getDeployState(projectId, workspacePath);
  }

  async stopLocalDeploy(projectId: string): Promise<void> {
    const active = this.localServers.get(projectId);
    if (!active) return;
    this.localServers.delete(projectId);
    await new Promise<void>((resolvePromise) => {
      active.server.close(() => resolvePromise());
      // 强制清理 keep-alive 连接，避免关闭阻塞
      active.server.closeAllConnections?.();
    });
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.localServers.keys()];
    await Promise.all(ids.map((id) => this.stopLocalDeploy(id)));
  }

  private async startLocalStaticServer(
    projectId: string,
    outputAbsDir: string,
    host: string,
    requestedPort: number,
  ): Promise<StudioLocalDeployRuntime> {
    await this.stopLocalDeploy(projectId);

    const server = createServer((req, res) => {
      const reqUrl = (req.url ?? '/').split('?')[0] ?? '/';
      let decoded = '/';
      try {
        decoded = decodeURIComponent(reqUrl);
      } catch {
        decoded = '/';
      }
      const cleanRel = normalize(decoded).replace(/^([\\/]+|\.\.[\\/])+/, '');
      let filePath = resolve(outputAbsDir, cleanRel || 'index.html');
      if (!filePath.startsWith(outputAbsDir)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      if (existsSync(filePath) && statSync(filePath).isDirectory()) {
        filePath = join(filePath, 'index.html');
      }
      if (!existsSync(filePath)) {
        // SPA 路由回退到 index.html
        const fallback = join(outputAbsDir, 'index.html');
        if (existsSync(fallback)) {
          filePath = fallback;
        } else {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
      }
      const ext = extname(filePath).toLowerCase();
      res.setHeader('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      createReadStream(filePath).pipe(res);
    });

    const boundPort = await new Promise<number>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolvePromise(addr.port);
        } else {
          reject(new Error('无法获取本地部署服务端口'));
        }
      });
    });

    const runtime: StudioLocalDeployRuntime = {
      running: true,
      url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort}`,
      port: boundPort,
      host,
      outputDir: outputAbsDir,
      startedAt: new Date().toISOString(),
    };
    this.localServers.set(projectId, { server, runtime });
    return runtime;
  }

  /** 测试 SSH 远程服务器连通性（本地部署直接返回就绪）。 */
  async testDeployConnection(
    workspacePath: string,
    overrideConfig?: unknown,
  ): Promise<{ ok: boolean; message: string; output: string }> {
    const config = overrideConfig
      ? StudioDeployConfigSchema.parse(overrideConfig)
      : this.readPersisted(workspacePath).deploy;

    if (config.mode === 'local') {
      const exportDir = config.local.exportDir.trim();
      if (exportDir && !isAbsolute(exportDir)) {
        return { ok: false, message: '本地导出目录必须为绝对路径', output: exportDir };
      }
      return {
        ok: true,
        message: `本地部署环境就绪（绑定 ${config.local.host}:${config.local.port || '自动端口'}）`,
        output: `workspace=${workspacePath}`,
      };
    }

    if (config.mode === 'custom') {
      if (!config.custom.command.trim()) {
        return { ok: false, message: '请先填写自定义部署命令', output: '' };
      }
      return { ok: true, message: '自定义部署命令已配置', output: config.custom.command };
    }

    // SSH 连通性测试
    const { host, port, username, privateKeyPath } = config.ssh;
    if (!host.trim()) {
      return { ok: false, message: '请填写远程服务器地址（Host）', output: '' };
    }
    const sshArgs = [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=6',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-p',
      String(port),
    ];
    if (privateKeyPath.trim()) {
      sshArgs.push('-i', privateKeyPath.trim(), '-o', 'IdentitiesOnly=yes');
    }
    sshArgs.push(`${username || 'root'}@${host.trim()}`, 'echo daxe-ssh-ok');

    const res = await execProcess('ssh', sshArgs, { cwd: workspacePath, timeoutMs: 12_000 });
    return {
      ok: res.ok,
      message: res.ok ? `SSH 连通正常（${username}@${host}:${port}）` : 'SSH 连接失败，请检查主机、端口或密钥配置',
      output: (res.stdout || res.stderr).trim(),
    };
  }

  /** 一键构建并部署（默认本地部署；支持 SSH 与自定义命令）。 */
  async runDeploy(
    projectId: string,
    workspacePath: string,
    body: StudioDeployRunBody = {},
  ): Promise<{ record: StudioDeployRecord; state: StudioDeployState }> {
    const data = this.readPersisted(workspacePath);
    const config = data.deploy;
    const mode = body.mode ?? config.mode;
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const logs: string[] = [];

    const finish = (partial: {
      ok: boolean;
      targetLabel: string;
      message: string;
      url?: string;
      exportDir?: string;
    }): { record: StudioDeployRecord; state: StudioDeployState } => {
      const record: StudioDeployRecord = {
        id: randomUUID(),
        mode,
        targetLabel: partial.targetLabel,
        ok: partial.ok,
        ...(partial.url ? { url: partial.url } : {}),
        ...(partial.exportDir ? { exportDir: partial.exportDir } : {}),
        outputDir: config.outputDir,
        durationMs: Math.max(1, Date.now() - startedMs),
        startedAt,
        finishedAt: new Date().toISOString(),
        message: partial.message,
        logs: logs.slice(-120),
      };
      data.history = [record, ...(data.history ?? [])].slice(0, 15);
      this.writePersisted(workspacePath, data);
      return { record, state: this.getDeployState(projectId, workspacePath) };
    };

    const shouldBuild = body.skipBuild === true ? false : config.buildBeforeDeploy;
    if (shouldBuild) {
      const buildCmd = detectBuildCommand(workspacePath, config.buildCommand);
      if (buildCmd) {
        logs.push(`[build] $ ${buildCmd}`);
        const built = await runShellCommand(buildCmd, workspacePath, 180_000);
        logs.push(...built.logs);
        if (!built.ok) {
          return finish({
            ok: false,
            targetLabel: mode === 'local' ? '本地部署' : mode === 'ssh' ? `SSH ${config.ssh.host}` : '自定义部署',
            message: `构建失败（退出码 ${built.exitCode ?? 1}），已中止部署`,
          });
        }
      } else {
        logs.push('[build] 未检测到 build 脚本，直接部署当前静态目录');
      }
    }

    const outputAbsDir =
      existsSync(resolveSafeSubdir(workspacePath, config.outputDir))
        ? resolveSafeSubdir(workspacePath, config.outputDir)
        : existsSync(join(workspacePath, 'index.html'))
          ? resolve(workspacePath)
          : resolveSafeSubdir(workspacePath, config.outputDir);

    if (mode === 'local') {
      if (!existsSync(outputAbsDir)) {
        return finish({
          ok: false,
          targetLabel: '本地部署',
          message: `构建产物目录不存在：${config.outputDir}，请确认构建命令已输出产物`,
        });
      }
      const exportDir = config.local.exportDir.trim();
      if (exportDir) {
        if (!isAbsolute(exportDir)) {
          return finish({
            ok: false,
            targetLabel: '本地部署',
            message: `本地导出目录必须为绝对路径：${exportDir}`,
          });
        }
        mkdirSync(exportDir, { recursive: true });
        rmSync(exportDir, { recursive: true, force: true });
        mkdirSync(exportDir, { recursive: true });
        cpSync(outputAbsDir, exportDir, { recursive: true });
        logs.push(`[local] 已将构建产物同步至本地目录：${exportDir}`);
      }
      try {
        const runtime = await this.startLocalStaticServer(
          projectId,
          outputAbsDir,
          config.local.host || '127.0.0.1',
          config.local.port || 0,
        );
        logs.push(`[local] 本地部署服务已启动：${runtime.url} -> ${outputAbsDir}`);
        return finish({
          ok: true,
          targetLabel: `本地服务器 (${runtime.url})`,
          url: runtime.url,
          ...(exportDir ? { exportDir } : {}),
          message: `本地部署成功：${runtime.url}`,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logs.push(`[local] 启动失败：${msg}`);
        return finish({
          ok: false,
          targetLabel: '本地部署',
          message: `本地部署服务启动失败：${msg}`,
        });
      }
    }

    if (mode === 'custom') {
      const cmd = config.custom.command.trim();
      if (!cmd) {
        return finish({
          ok: false,
          targetLabel: '自定义部署',
          message: '请先配置自定义部署命令',
        });
      }
      logs.push(`[custom] $ ${cmd}`);
      const res = await runShellCommand(cmd, workspacePath, 240_000);
      logs.push(...res.logs);
      return finish({
        ok: res.ok,
        targetLabel: '自定义部署命令',
        ...(config.custom.publicUrl ? { url: config.custom.publicUrl } : {}),
        message: res.ok ? '自定义部署命令执行成功' : `自定义部署命令失败（退出码 ${res.exitCode ?? 1}）`,
      });
    }

    // SSH / SCP 远程部署
    const { host, port, username, remotePath, privateKeyPath, postDeployCommand, publicUrl } =
      config.ssh;
    if (!host.trim() || !remotePath.trim()) {
      return finish({
        ok: false,
        targetLabel: 'SSH 服务器',
        message: '请先填写远程服务器 Host 与目标部署目录',
      });
    }
    if (!existsSync(outputAbsDir)) {
      return finish({
        ok: false,
        targetLabel: `SSH ${host}`,
        message: `构建产物目录不存在：${config.outputDir}`,
      });
    }

    const sshBase = [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'StrictHostKeyChecking=accept-new',
    ];
    const target = `${username || 'root'}@${host.trim()}`;
    const sshKeyArgs = privateKeyPath.trim()
      ? ['-i', privateKeyPath.trim(), '-o', 'IdentitiesOnly=yes']
      : [];
    const safeRemotePath = remotePath.trim().replace(/'/g, `'\\''`);

    logs.push(`[ssh] 确保远端目录存在：${remotePath}`);
    const mkdirRes = await execProcess(
      'ssh',
      [...sshBase, '-p', String(port), ...sshKeyArgs, target, `mkdir -p '${safeRemotePath}'`],
      { cwd: workspacePath, timeoutMs: 30_000 },
    );
    if (!mkdirRes.ok) {
      logs.push(mkdirRes.stderr || 'mkdir 失败');
      return finish({
        ok: false,
        targetLabel: `SSH ${host}`,
        message: `连接远程服务器失败：${(mkdirRes.stderr || '请检查 SSH 密钥与地址').trim()}`,
      });
    }

    logs.push(`[scp] 上传 ${config.outputDir}/ -> ${target}:${remotePath}`);
    const scpRes = await execProcess(
      'scp',
      [
        ...sshBase,
        '-P',
        String(port),
        ...sshKeyArgs,
        '-r',
        join(outputAbsDir, '.'),
        `${target}:${remotePath.trim()}`,
      ],
      { cwd: workspacePath, timeoutMs: 180_000 },
    );
    if (scpRes.stdout.trim()) logs.push(scpRes.stdout.trim());
    if (!scpRes.ok) {
      logs.push(scpRes.stderr || 'scp 上传失败');
      return finish({
        ok: false,
        targetLabel: `SSH ${host}`,
        message: `上传构建产物失败：${(scpRes.stderr || 'scp 退出异常').trim()}`,
      });
    }

    if (postDeployCommand.trim()) {
      logs.push(`[ssh] 执行发布后命令：${postDeployCommand.trim()}`);
      const postRes = await execProcess(
        'ssh',
        [...sshBase, '-p', String(port), ...sshKeyArgs, target, postDeployCommand.trim()],
        { cwd: workspacePath, timeoutMs: 60_000 },
      );
      if (postRes.stdout.trim()) logs.push(postRes.stdout.trim());
      if (!postRes.ok) {
        logs.push(postRes.stderr || '发布后命令失败');
        return finish({
          ok: false,
          targetLabel: `SSH ${host}`,
          message: `产物已上传，但发布后命令失败：${(postRes.stderr || '').trim()}`,
        });
      }
    }

    return finish({
      ok: true,
      targetLabel: `SSH ${target}:${remotePath}`,
      ...(publicUrl ? { url: publicUrl } : {}),
      message: `已成功部署至 ${target}:${remotePath}`,
    });
  }

  /* ==================== 代码仓库状态 / 配置 / 一键推送 ==================== */

  async getRepoStatus(workspacePath: string): Promise<StudioRepoStatus> {
    const persisted = this.readPersisted(workspacePath);
    const remoteName = persisted.repoPrefs?.remoteName || 'origin';
    const defaultCommitMessage = persisted.repoPrefs?.defaultCommitMessage || '';
    const authType: StudioRepoAuthType = persisted.repoPrefs?.authType ?? 'system';
    const authUsername = persisted.repoPrefs?.authUsername || '';
    const hasAuthToken = Boolean(persisted.repoPrefs?.authToken);
    const sshKeyPath = persisted.repoPrefs?.sshKeyPath || '';
    const targetBranch = persisted.repoPrefs?.targetBranch || '';
    const gitRoot = await resolveGitRoot(workspacePath);
    const isGitRepo = Boolean(gitRoot);

    if (!isGitRepo) {
      return {
        isGitRepo: false,
        branch: targetBranch || 'main',
        branches: [],
        remoteName,
        remoteUrl: '',
        provider: 'none',
        dirtyCount: 0,
        stagedCount: 0,
        untrackedCount: 0,
        changedFiles: [],
        ahead: 0,
        behind: 0,
        lastCommit: null,
        userName: '',
        userEmail: '',
        defaultCommitMessage,
        ...(targetBranch ? { targetBranch } : {}),
        authType,
        authUsername,
        hasAuthToken,
        sshKeyPath,
      };
    }

    const [
      branchRes,
      branchesRes,
      remoteRes,
      statusRes,
      logRes,
      userNameRes,
      userEmailRes,
      aheadBehindRes,
    ] = await Promise.all([
      execProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspacePath, timeoutMs: 10_000 }),
      execProcess('git', ['branch', '--format=%(refname:short)'], { cwd: workspacePath, timeoutMs: 10_000 }),
      execProcess('git', ['remote', 'get-url', remoteName], { cwd: workspacePath, timeoutMs: 10_000 }),
      execProcess('git', ['status', '--porcelain=v1', '--', '.'], { cwd: workspacePath, timeoutMs: 15_000 }),
      execProcess('git', ['log', '-1', '--format=%H%n%h%n%s%n%aI%n%an'], { cwd: workspacePath, timeoutMs: 10_000 }),
      execProcess('git', ['config', 'user.name'], { cwd: workspacePath, timeoutMs: 5_000 }),
      execProcess('git', ['config', 'user.email'], { cwd: workspacePath, timeoutMs: 5_000 }),
      execProcess('git', ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { cwd: workspacePath, timeoutMs: 10_000 }),
    ]);

    const rawBranch = branchRes.ok ? branchRes.stdout.trim() : '';
    const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : 'main';
    const branches = branchesRes.ok
      ? branchesRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
    const remoteUrl = remoteRes.ok ? remoteRes.stdout.trim() : '';

    const changedFiles: Array<{ status: string; path: string }> = [];
    let dirtyCount = 0;
    let stagedCount = 0;
    let untrackedCount = 0;
    if (statusRes.ok) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const code = line.slice(0, 2);
        const filePath = line.slice(3).trim();
        if (!filePath) continue;
        dirtyCount += 1;
        if (code === '??') untrackedCount += 1;
        else if (code[0] && code[0] !== ' ') stagedCount += 1;
        if (changedFiles.length < 50) {
          changedFiles.push({ status: code.trim() || 'M', path: filePath });
        }
      }
    }

    let lastCommit: StudioRepoStatus['lastCommit'] = null;
    if (logRes.ok && logRes.stdout.trim()) {
      const [sha = '', shortSha = '', message = '', date = '', author = ''] = logRes.stdout.trim().split('\n');
      if (sha) {
        lastCommit = { sha, shortSha, message, date, author };
      }
    }

    let ahead = 0;
    let behind = 0;
    if (aheadBehindRes.ok && aheadBehindRes.stdout.trim()) {
      const parts = aheadBehindRes.stdout.trim().split(/\s+/);
      behind = Number(parts[0]) || 0;
      ahead = Number(parts[1]) || 0;
    }

    return {
      isGitRepo: true,
      branch,
      branches,
      remoteName,
      remoteUrl,
      provider: detectProvider(remoteUrl),
      dirtyCount,
      stagedCount,
      untrackedCount,
      changedFiles,
      ahead,
      behind,
      lastCommit,
      userName: userNameRes.ok ? userNameRes.stdout.trim() : '',
      userEmail: userEmailRes.ok ? userEmailRes.stdout.trim() : '',
      defaultCommitMessage,
      ...(targetBranch ? { targetBranch } : {}),
      authType,
      authUsername,
      hasAuthToken,
      sshKeyPath,
    };
  }

  async updateRepoConfig(
    workspacePath: string,
    patch: StudioRepoConfigPatch,
  ): Promise<StudioRepoStatus> {
    let gitRoot = await resolveGitRoot(workspacePath);
    if (!gitRoot && patch.initIfMissing) {
      const initRes = await execProcess('git', ['init', '-b', patch.branch], {
        cwd: workspacePath,
        timeoutMs: 15_000,
      });
      if (!initRes.ok) {
        await execProcess('git', ['init'], { cwd: workspacePath, timeoutMs: 15_000 });
      }
      gitRoot = await resolveGitRoot(workspacePath);
    }

    ensureLocalConfigIgnored(workspacePath);

    if (gitRoot) {
      // 配置远程仓库 URL
      const remoteName = patch.remoteName.trim() || 'origin';
      const existingRemote = await execProcess('git', ['remote', 'get-url', remoteName], {
        cwd: workspacePath,
        timeoutMs: 8_000,
      });
      if (patch.remoteUrl.trim()) {
        const args = existingRemote.ok
          ? ['remote', 'set-url', remoteName, patch.remoteUrl.trim()]
          : ['remote', 'add', remoteName, patch.remoteUrl.trim()];
        const res = await execProcess('git', args, { cwd: workspacePath, timeoutMs: 8_000 });
        if (!res.ok) {
          throw appError('VALIDATION_ERROR', `设置远程仓库地址失败：${res.stderr.trim()}`);
        }
      } else if (existingRemote.ok) {
        await execProcess('git', ['remote', 'remove', remoteName], {
          cwd: workspacePath,
          timeoutMs: 8_000,
        });
      }

      // 切换或重命名分支（当显式设置 switchBranch=false 时仅保存推送目标分支，不切换工作树）
      const targetBranch = patch.branch.trim();
      if (targetBranch && patch.switchBranch !== false) {
        const currentBranchRes = await execProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: workspacePath,
          timeoutMs: 8_000,
        });
        const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout.trim() : '';
        const hasCommit = (
          await execProcess('git', ['rev-parse', '--verify', 'HEAD'], {
            cwd: workspacePath,
            timeoutMs: 8_000,
          })
        ).ok;
        if (!hasCommit) {
          await execProcess('git', ['symbolic-ref', 'HEAD', `refs/heads/${targetBranch}`], {
            cwd: workspacePath,
            timeoutMs: 8_000,
          });
        } else if (currentBranch !== targetBranch) {
          const branchExists = (
            await execProcess('git', ['show-ref', '--verify', `refs/heads/${targetBranch}`], {
              cwd: workspacePath,
              timeoutMs: 8_000,
            })
          ).ok;
          const switchArgs = branchExists
            ? ['checkout', targetBranch]
            : ['checkout', '-b', targetBranch];
          const switchRes = await execProcess('git', switchArgs, {
            cwd: workspacePath,
            timeoutMs: 10_000,
          });
          if (!switchRes.ok) {
            throw appError('CONFLICT', `切换分支 ${targetBranch} 失败：${switchRes.stderr.trim()}`);
          }
        }
      }

      if (patch.userName !== undefined && patch.userName.trim()) {
        await execProcess('git', ['config', 'user.name', patch.userName.trim()], {
          cwd: workspacePath,
          timeoutMs: 8_000,
        });
      }
      if (patch.userEmail !== undefined && patch.userEmail.trim()) {
        await execProcess('git', ['config', 'user.email', patch.userEmail.trim()], {
          cwd: workspacePath,
          timeoutMs: 8_000,
        });
      }
    }

    const persisted = this.readPersisted(workspacePath);
    const prevPrefs = persisted.repoPrefs ?? {};
    const nextToken = patch.clearAuthToken
      ? ''
      : patch.authToken !== undefined && patch.authToken.trim()
        ? patch.authToken.trim()
        : (prevPrefs.authToken ?? '');
    persisted.repoPrefs = {
      remoteName: patch.remoteName.trim() || 'origin',
      targetBranch: patch.branch.trim() || prevPrefs.targetBranch || '',
      defaultCommitMessage: patch.defaultCommitMessage?.trim() ?? prevPrefs.defaultCommitMessage ?? '',
      authType: patch.authType ?? prevPrefs.authType ?? 'system',
      authUsername:
        patch.authUsername !== undefined ? patch.authUsername.trim() : (prevPrefs.authUsername ?? ''),
      ...(nextToken ? { authToken: nextToken } : {}),
      sshKeyPath:
        patch.sshKeyPath !== undefined ? patch.sshKeyPath.trim() : (prevPrefs.sshKeyPath ?? ''),
    };
    this.writePersisted(workspacePath, persisted);

    return this.getRepoStatus(workspacePath);
  }

  /** 一键提交当前改动并推送到配置的远程仓库。 */
  async pushRepo(
    workspacePath: string,
    body: StudioRepoPushBody,
  ): Promise<StudioRepoPushResult> {
    const output: string[] = [];
    const persisted = this.readPersisted(workspacePath);
    const current = await this.getRepoStatus(workspacePath);
    const remoteName = body.remoteName?.trim() || current.remoteName || 'origin';
    const branch = body.branch?.trim() || current.targetBranch || current.branch || 'main';

    if (!current.isGitRepo) {
      throw appError('VALIDATION_ERROR', '当前项目尚未初始化 Git 仓库，请先在「代码仓库」中配置并保存');
    }
    const remoteCheck = await execProcess('git', ['remote', 'get-url', remoteName], {
      cwd: workspacePath,
      timeoutMs: 8_000,
    });
    const remoteUrl = remoteCheck.ok ? remoteCheck.stdout.trim() : '';
    if (!remoteUrl) {
      throw appError('VALIDATION_ERROR', `尚未配置远程仓库（${remoteName}），请先填写代码仓库地址`);
    }

    ensureLocalConfigIgnored(workspacePath);

    let committed = false;
    let commitSha: string | undefined;

    if (body.autoCommit !== false) {
      const addRes = await execProcess(
        'git',
        ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'add', '-A', '--', '.'],
        { cwd: workspacePath, timeoutMs: 30_000 },
      );
      if (!addRes.ok) {
        throw appError('INTERNAL', `git add 失败：${addRes.stderr.trim()}`);
      }
      const stagedCheck = await execProcess('git', ['diff', '--cached', '--quiet'], {
        cwd: workspacePath,
        timeoutMs: 10_000,
      });
      if (!stagedCheck.ok) {
        const msg =
          body.commitMessage?.trim() ||
          current.defaultCommitMessage ||
          `chore: studio update ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
        const commitArgs = [
          // 禁用后台自动 gc/maintenance，避免 Windows 下子进程继承管道导致 execFile 等待超时
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          ...(current.userName ? [] : ['-c', 'user.name=Daxe Studio']),
          ...(current.userEmail ? [] : ['-c', 'user.email=studio@daxe.local']),
          'commit',
          '-m',
          msg,
        ];
        const commitRes = await execProcess('git', commitArgs, { cwd: workspacePath, timeoutMs: 60_000 });
        if (commitRes.stdout.trim()) output.push(commitRes.stdout.trim());
        if (!commitRes.ok) {
          output.push(commitRes.stderr.trim());
          return {
            ok: false,
            committed: false,
            branch,
            remoteName,
            remoteUrl,
            pushed: false,
            message: `提交失败：${commitRes.stderr.trim()}`,
            output,
            status: await this.getRepoStatus(workspacePath),
          };
        }
        committed = true;
        const shaRes = await execProcess('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: workspacePath,
          timeoutMs: 8_000,
        });
        if (shaRes.ok) commitSha = shaRes.stdout.trim();
      } else {
        output.push('工作区无新的未提交改动，直接推送最新提交');
      }
    }

    const authType = persisted.repoPrefs?.authType ?? 'system';
    const authToken = persisted.repoPrefs?.authToken?.trim() || '';
    const authUsername = persisted.repoPrefs?.authUsername?.trim() || current.userName || 'git';
    const sshKeyPath = persisted.repoPrefs?.sshKeyPath?.trim() || '';

    const authGitArgs: string[] = [];
    const pushEnv: NodeJS.ProcessEnv = {};
    if (authType === 'token' && authToken && /^https?:\/\//i.test(remoteUrl)) {
      const basic = Buffer.from(`${authUsername}:${authToken}`, 'utf8').toString('base64');
      authGitArgs.push('-c', `http.extraHeader=Authorization: Basic ${basic}`);
    } else if (authType === 'ssh_key' && sshKeyPath) {
      pushEnv['GIT_SSH_COMMAND'] = formatGitSshCommand(sshKeyPath);
    }

    const pushArgs = body.setUpstream
      ? ['push', '-u', remoteName, `HEAD:${branch}`]
      : ['push', remoteName, `HEAD:${branch}`];
    output.push(`$ git ${pushArgs.join(' ')}`);
    const pushRes = await execProcess('git', [...authGitArgs, ...pushArgs], {
      cwd: workspacePath,
      timeoutMs: 120_000,
      ...(Object.keys(pushEnv).length > 0 ? { env: pushEnv } : {}),
    });
    if (pushRes.stdout.trim()) output.push(pushRes.stdout.trim());
    if (pushRes.stderr.trim()) output.push(pushRes.stderr.trim());

    const freshStatus = await this.getRepoStatus(workspacePath);
    if (!pushRes.ok) {
      return {
        ok: false,
        committed,
        ...(commitSha ? { commitSha } : {}),
        branch,
        remoteName,
        remoteUrl,
        pushed: false,
        message: `推送失败：${(pushRes.stderr || pushRes.stdout || '请检查仓库权限与网络').trim().split('\n')[0]}`,
        output,
        status: freshStatus,
      };
    }

    return {
      ok: true,
      committed,
      ...(commitSha ? { commitSha } : {}),
      branch,
      remoteName,
      remoteUrl,
      pushed: true,
      message: committed
        ? `已提交（${commitSha ?? 'HEAD'}）并推送至 ${remoteName}/${branch}`
        : `已推送至 ${remoteName}/${branch}`,
      output,
      status: freshStatus,
    };
  }
}
