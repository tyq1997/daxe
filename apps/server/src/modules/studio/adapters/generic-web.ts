import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { extname, join, resolve } from 'node:path';
import {
  type ExecutionContext,
  type PreviewTarget,
  type ReloadLevel,
  type RuntimePhase,
  type StudioAdapter,
  type StudioAdapterDetectInput,
  type StudioAdapterDetectResult,
  type StudioAdapterHooks,
  type StudioAdapterStartResult,
  type StudioDiagnostic,
  type StudioFileChange,
  type StudioRuntimeStatus,
} from '@daex/studio-core';
import { resolveWithinRoot } from '../../../lib/security.ts';
import {
  DEFAULT_LOCAL_HOST,
  PortAllocator,
  waitForPortClosed,
  waitForPortListening,
} from '../ports.ts';
import { killProcessTreeByPid, type ProcessTreeTracker } from '../process-tree.ts';
import { isSensitiveWorkspacePath } from '../workspace-files.ts';
import {
  classifyGenericWebChanges,
  CompilerOutputParser,
  createLineSplitter,
  parseSafeCommandString,
  sanitizeLogLine,
  spawnStudioChild,
} from './command-utils.ts';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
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
  '.wasm': 'application/wasm',
};

interface GenericSessionHandle {
  ctx: ExecutionContext;
  hooks?: StudioAdapterHooks;
  mode: 'static' | 'dev-command';
  child: ChildProcess | null;
  pid: number | null;
  staticServer: Server | null;
  staticSockets: Set<Socket>;
  watcher: FSWatcher | null;
  watchDebounce: ReturnType<typeof setTimeout> | null;
  upstreamPort: number;
  host: string;
  phase: RuntimePhase;
  startedAt: string;
  lastActiveAt: string;
  previewTarget: PreviewTarget | null;
  diagnostics: StudioDiagnostic[];
  stopping: boolean;
}

export interface GenericWebAdapterOptions {
  portAllocator?: PortAllocator;
  processTracker?: ProcessTreeTracker;
  startupTimeoutMs?: number;
  /** 静态托管目录发生文件变更时的回调（由 RuntimeManager 通知 PreviewProxy 触发浏览器刷新）。 */
  onStaticChange?: (sessionId: string, changedFile: string) => void;
}

function readPackageJson(cwd: string): Record<string, unknown> | null {
  const pkgPath = join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function detectPackageManager(cwd: string): 'pnpm' | 'npm' | 'yarn' | 'bun' {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun';
  return 'npm';
}

/**
 * `generic-web` 兜底 Web 适配器：
 * - 模式 A（`dev-command`）：若 `.daxe/project.yaml` 配置了 `commands.dev` 或 `package.json` 含 `scripts.dev`，
 *   自动分配空闲端口并通过 `PORT` / `HOST` 启动命令，完整托管进程树；
 * - 模式 B（`static`）：纯静态 HTML 目录无需外部工具，内置安全静态文件服务器 + 文件变更监控自动刷新。
 */
export class GenericWebAdapter implements StudioAdapter {
  readonly id = 'generic-web';
  readonly name = 'Generic / Static Web';
  readonly description = '兜底支持任意 npm run dev 前端服务或纯静态 HTML 目录（内置静态托管与变更刷新）';
  readonly projectTypes = ['web', 'custom'] as const;
  readonly previewKind = 'web' as const;

  private readonly ports: PortAllocator;
  private readonly processTracker?: ProcessTreeTracker;
  private readonly startupTimeoutMs: number;
  private onStaticChange?: (sessionId: string, changedFile: string) => void;
  private readonly sessions = new Map<string, GenericSessionHandle>();

  constructor(options: GenericWebAdapterOptions = {}) {
    this.ports = options.portAllocator ?? new PortAllocator();
    this.processTracker = options.processTracker;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 25_000;
    this.onStaticChange = options.onStaticChange;
  }

  /** 允许 RuntimeManager 在构造后挂载静态文件变更通知回调。 */
  setStaticChangeListener(listener: (sessionId: string, changedFile: string) => void): void {
    this.onStaticChange = listener;
  }

  /** 判断指定会话当前是否运行于内置静态托管模式。 */
  isStaticMode(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.mode === 'static';
  }

  async detect(input: StudioAdapterDetectInput): Promise<StudioAdapterDetectResult> {
    const normalized = input.files.map((f) => f.replace(/\\/g, '/').toLowerCase());
    const pkg = input.packageJson as
      | { scripts?: Record<string, string> }
      | null
      | undefined;

    const hasDevScript = typeof pkg?.scripts?.['dev'] === 'string' && pkg.scripts['dev'].trim().length > 0;
    const hasHtml = normalized.some((f) => f === 'index.html' || f.endsWith('.html') || f === 'public/index.html');

    if (!hasDevScript && !hasHtml) {
      return { matched: false, confidence: 0 };
    }

    if (hasDevScript) {
      const pm = normalized.includes('pnpm-lock.yaml')
        ? 'pnpm'
        : normalized.includes('yarn.lock')
          ? 'yarn'
          : normalized.includes('bun.lock') || normalized.includes('bun.lockb')
            ? 'bun'
            : 'npm';
      return {
        matched: true,
        confidence: 0.65,
        reason: '检测到 package.json 包含 dev 启动脚本',
        suggestedService: {
          id: 'web',
          role: 'frontend',
          adapter: this.id,
          cwd: '.',
          packageManager: pm,
          commands: { dev: `${pm === 'npm' ? 'npm run' : pm} dev` },
        },
      };
    }

    return {
      matched: true,
      confidence: 0.72,
      reason: '检测到静态 HTML 页面，启用内置静态文件托管与变更刷新',
      suggestedService: {
        id: 'web',
        role: 'static',
        adapter: this.id,
        cwd: '.',
        packageManager: 'none',
        commands: {},
      },
    };
  }

  classifyChange(changes: readonly StudioFileChange[], ctx?: ExecutionContext): ReloadLevel {
    const session = ctx ? this.sessions.get(ctx.sessionId) : undefined;
    const mode = session?.mode ?? (ctx ? this.resolveMode(ctx) : 'dev-command');
    return classifyGenericWebChanges(changes, mode);
  }

  async start(ctx: ExecutionContext, hooks?: StudioAdapterHooks): Promise<StudioAdapterStartResult> {
    const existing = this.sessions.get(ctx.sessionId);
    if (existing && existing.phase === 'ready' && !existing.stopping) {
      return {
        phase: existing.phase,
        previewTarget: existing.previewTarget,
        pid: existing.pid,
        upstreamPort: existing.upstreamPort,
      };
    }

    const mode = this.resolveMode(ctx);
    const host = ctx.service.host || DEFAULT_LOCAL_HOST;
    const upstreamPort = await this.ports.allocate({
      preferredPort: ctx.preferredPort ?? ctx.service.port,
      host,
      exclude: ctx.proxyPort ? new Set([ctx.proxyPort]) : undefined,
    });

    const nowIso = new Date().toISOString();
    const handle: GenericSessionHandle = {
      ctx,
      hooks,
      mode,
      child: null,
      pid: null,
      staticServer: null,
      staticSockets: new Set<Socket>(),
      watcher: null,
      watchDebounce: null,
      upstreamPort,
      host,
      phase: 'starting',
      startedAt: nowIso,
      lastActiveAt: nowIso,
      previewTarget: null,
      diagnostics: [],
      stopping: false,
    };
    this.sessions.set(ctx.sessionId, handle);
    hooks?.onPhaseChange?.(
      'starting',
      mode === 'static'
        ? `正在端口 ${upstreamPort} 启动内置静态托管服务`
        : `正在端口 ${upstreamPort} 启动 Web 开发命令`,
    );

    try {
      if (mode === 'static') {
        await this.startStaticServer(handle);
      } else {
        await this.startDevCommand(handle);
      }

      const proxyUrl = ctx.proxyPort
        ? `http://${DEFAULT_LOCAL_HOST}:${ctx.proxyPort}`
        : `http://${host}:${upstreamPort}`;

      const previewTarget: PreviewTarget = {
        kind: 'web',
        sessionId: ctx.sessionId,
        serviceId: ctx.serviceId,
        url: proxyUrl,
        upstreamUrl: `http://${host}:${upstreamPort}`,
        ...(ctx.proxyPort ? { proxyPort: ctx.proxyPort } : {}),
        upstreamPort,
        ...(ctx.sessionNonce ? { sessionNonce: ctx.sessionNonce } : {}),
        route: ctx.config.preview.defaultRoute ?? '/',
        capabilities: {
          supportsInspector: true,
          supportsScreenshot: true,
          supportsHmr: false,
          supportsViewportSwitch: true,
          supportsAnnotations: true,
        },
      };

      handle.phase = 'ready';
      handle.previewTarget = previewTarget;
      handle.lastActiveAt = new Date().toISOString();
      hooks?.onPhaseChange?.(
        'ready',
        mode === 'static'
          ? `静态托管已就绪（上游端口 ${upstreamPort}）`
          : `开发服务已就绪（上游端口 ${upstreamPort}）`,
      );

      return {
        phase: 'ready',
        previewTarget,
        pid: handle.pid,
        upstreamPort,
      };
    } catch (error) {
      handle.phase = 'error';
      await this.terminateHandle(handle, true);
      this.sessions.delete(ctx.sessionId);
      throw error;
    }
  }

  async stop(ctx: ExecutionContext): Promise<void> {
    const handle = this.sessions.get(ctx.sessionId);
    if (!handle) return;
    handle.stopping = true;
    handle.phase = 'stopping';
    handle.hooks?.onPhaseChange?.('stopping', '正在停止 Web 预览服务');
    await this.terminateHandle(handle, true);
    handle.phase = 'stopped';
    this.sessions.delete(ctx.sessionId);
  }

  async reload(ctx: ExecutionContext, level: ReloadLevel): Promise<void> {
    const handle = this.sessions.get(ctx.sessionId);
    if (!handle) {
      throw new Error(`会话 ${ctx.sessionId} 未运行，无法执行 reload(${level})`);
    }
    handle.ctx = ctx;

    if (handle.mode === 'static') {
      handle.lastActiveAt = new Date().toISOString();
      this.onStaticChange?.(ctx.sessionId, 'manual-reload');
      handle.hooks?.onLog?.({
        stream: 'system',
        line: '[studio] 静态托管已通知预览页刷新',
        timestamp: handle.lastActiveAt,
        serviceId: ctx.serviceId,
      });
      return;
    }

    if (level === 'L1_HMR') {
      handle.lastActiveAt = new Date().toISOString();
      return;
    }

    handle.phase = 'reloading';
    handle.hooks?.onPhaseChange?.('reloading', `正在执行 ${level} 重启`);
    handle.diagnostics = [];
    handle.hooks?.onClearDiagnostics?.(['compiler', 'typescript', 'bundler', 'adapter']);

    const previousPort = handle.upstreamPort;
    let portAllocated = false;

    try {
      await this.terminateHandle(handle, true);

      if (level === 'L3_REINSTALL_RESTART') {
        handle.phase = 'installing';
        handle.hooks?.onPhaseChange?.('installing', '正在重新安装依赖');
        await this.runInstall(handle);
      }

      handle.phase = 'starting';
      const nextPort = await this.ports.allocate({
        preferredPort: previousPort,
        host: handle.host,
        exclude: ctx.proxyPort ? new Set([ctx.proxyPort]) : undefined,
      });
      portAllocated = true;
      handle.upstreamPort = nextPort;
      handle.stopping = false;
      await this.startDevCommand(handle);
      handle.phase = 'ready';
      if (handle.previewTarget) {
        handle.previewTarget = {
          ...handle.previewTarget,
          upstreamPort: nextPort,
          upstreamUrl: `http://${handle.host}:${nextPort}`,
        };
      }
      handle.lastActiveAt = new Date().toISOString();
      handle.hooks?.onPhaseChange?.('ready', `开发服务重启就绪（上游端口 ${nextPort}）`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (handle.pid || portAllocated) {
        await this.terminateHandle(handle, true);
      }
      handle.phase = 'error';
      handle.lastActiveAt = new Date().toISOString();
      const diag: StudioDiagnostic = {
        id: randomUUID(),
        source: 'adapter',
        severity: 'error',
        message: `重载（${level}）失败：${errMsg}`,
        serviceId: ctx.serviceId,
        timestamp: handle.lastActiveAt,
        count: 1,
      };
      handle.diagnostics.push(diag);
      handle.hooks?.onDiagnostic?.(diag);
      handle.hooks?.onPhaseChange?.('error', diag.message);
      throw error;
    }
  }

  async getStatus(sessionId: string): Promise<StudioRuntimeStatus | null> {
    const handle = this.sessions.get(sessionId);
    if (!handle) return null;
    const errorCount = handle.diagnostics.filter((d) => d.severity === 'error').length;
    const warningCount = handle.diagnostics.filter((d) => d.severity === 'warning').length;
    return {
      sessionId,
      serviceId: handle.ctx.serviceId,
      phase: handle.phase,
      previewTarget: handle.previewTarget,
      pid: handle.pid,
      startedAt: handle.startedAt,
      lastActiveAt: handle.lastActiveAt,
      errorCount,
      warningCount,
    };
  }

  async getDiagnostics(sessionId: string): Promise<StudioDiagnostic[]> {
    const handle = this.sessions.get(sessionId);
    return handle ? [...handle.diagnostics] : [];
  }

  private resolveMode(ctx: ExecutionContext): 'static' | 'dev-command' {
    if (ctx.service.commands.dev?.trim()) return 'dev-command';
    if (ctx.service.role === 'static' || ctx.service.packageManager === 'none') return 'static';
    const pkg = readPackageJson(ctx.serviceCwd) as { scripts?: Record<string, string> } | null;
    if (typeof pkg?.scripts?.['dev'] === 'string' && pkg.scripts['dev'].trim().length > 0) {
      return 'dev-command';
    }
    return 'static';
  }

  private async startStaticServer(handle: GenericSessionHandle): Promise<void> {
    const rootDir = resolve(handle.ctx.serviceCwd);
    const serveRoot =
      !existsSync(join(rootDir, 'index.html')) && existsSync(join(rootDir, 'public', 'index.html'))
        ? join(rootDir, 'public')
        : rootDir;

    const server = createServer((req, res) => {
      this.serveStaticFile(serveRoot, req, res);
    });

    server.on('connection', (socket) => {
      handle.staticSockets.add(socket);
      socket.once('close', () => handle.staticSockets.delete(socket));
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      server.once('error', rejectReady);
      server.listen({ host: handle.host, port: handle.upstreamPort, exclusive: true }, () => {
        resolveReady();
      });
    });

    handle.staticServer = server;
    if (handle.stopping || handle.hooks?.signal?.aborted) {
      throw new Error('静态托管服务在启动期间已取消');
    }
    handle.hooks?.onLog?.({
      stream: 'system',
      line: `[studio] 静态文件服务器已监听 http://${handle.host}:${handle.upstreamPort}（根目录：${serveRoot}）`,
      timestamp: new Date().toISOString(),
      serviceId: handle.ctx.serviceId,
    });

    // 监听目录变更，防抖通知 Proxy 触发页面自动刷新
    try {
      const recursive = process.platform === 'win32' || process.platform === 'darwin';
      const watcher = watch(serveRoot, { recursive }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
        if (
          name.startsWith('node_modules/') ||
          name.startsWith('.git/') ||
          name.startsWith('.daxe/')
        ) {
          return;
        }
        if (handle.watchDebounce) clearTimeout(handle.watchDebounce);
        handle.watchDebounce = setTimeout(() => {
          handle.watchDebounce = null;
          if (handle.stopping) return;
          handle.lastActiveAt = new Date().toISOString();
          this.onStaticChange?.(handle.ctx.sessionId, name || 'index.html');
          handle.hooks?.onLog?.({
            stream: 'system',
            line: `[studio] 检测到静态文件变更：${name || '(directory)'}，已推送自动刷新`,
            timestamp: handle.lastActiveAt,
            serviceId: handle.ctx.serviceId,
          });
        }, 120);
        handle.watchDebounce.unref?.();
      });
      watcher.on('error', () => {
        // 监听异常不崩溃静态服务
      });
      handle.watcher = watcher;
    } catch {
      // 极少数受限文件系统不支持 fs.watch 时静默降级为手动刷新
    }
  }

  private serveStaticFile(rootDir: string, req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relPath = pathname.replace(/^\/+/, '') || 'index.html';
    if (isSensitiveWorkspacePath(relPath)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let resolved: string;
    try {
      resolved = resolveWithinRoot(rootDir, relPath);
    } catch {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let targetFile = resolved;
    if (existsSync(targetFile) && statSync(targetFile).isDirectory()) {
      targetFile = join(targetFile, 'index.html');
    } else if (!existsSync(targetFile) && !extname(relPath)) {
      const spaFallback = join(rootDir, 'index.html');
      if (existsSync(spaFallback)) {
        targetFile = spaFallback;
      }
    }

    if (!existsSync(targetFile) || !statSync(targetFile).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const st = statSync(targetFile);
    const mime = MIME_BY_EXT[extname(targetFile).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      'content-type': mime,
      'content-length': String(st.size),
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(targetFile);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  }

  private async startDevCommand(handle: GenericSessionHandle): Promise<void> {
    const { ctx, upstreamPort, host, hooks } = handle;
    const configured = ctx.service.commands.dev?.trim();
    const spec = configured
      ? parseSafeCommandString(configured)
      : (() => {
          const pm = ctx.service.packageManager === 'none'
            ? detectPackageManager(ctx.serviceCwd)
            : ctx.service.packageManager;
          return pm === 'npm'
            ? { command: 'npm', args: ['run', 'dev'] }
            : { command: pm, args: ['dev'] };
        })();

    const parser = new CompilerOutputParser({
      projectRoot: ctx.projectRoot,
      serviceId: ctx.serviceId,
    });

    const child = spawnStudioChild(spec.command, spec.args, {
      cwd: ctx.serviceCwd,
      env: {
        ...process.env,
        ...ctx.resolvedEnv,
        PORT: String(upstreamPort),
        HOST: host,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        DAXE_STUDIO_SESSION_ID: ctx.sessionId,
      },
    });
    handle.child = child;
    handle.pid = child.pid ?? null;
    this.processTracker?.track(handle.pid);

    let earlyExitError: Error | null = null;
    const onLine = (stream: 'stdout' | 'stderr', raw: string) => {
      const line = sanitizeLogLine(raw);
      if (!line) return;
      hooks?.onLog?.({
        stream,
        line,
        timestamp: new Date().toISOString(),
        serviceId: ctx.serviceId,
      });
      const parsed = parser.feedLine(line);
      if (parsed.diagnostic) {
        handle.diagnostics.push(parsed.diagnostic);
        if (handle.diagnostics.length > 200) handle.diagnostics.shift();
        hooks?.onDiagnostic?.(parsed.diagnostic);
      }
    };

    const stdoutSplit = createLineSplitter((line) => onLine('stdout', line));
    const stderrSplit = createLineSplitter((line) => onLine('stderr', line));
    child.stdout?.on('data', (chunk: Buffer) => stdoutSplit.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrSplit.push(chunk));

    child.once('error', (err) => {
      earlyExitError = new Error(`启动开发命令失败：${err.message}`);
    });
    child.once('close', (code, signal) => {
      stdoutSplit.flush();
      stderrSplit.flush();
      this.processTracker?.untrack(handle.pid);
      if (!handle.stopping) {
        const msg = `开发服务进程意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
        earlyExitError = new Error(msg);
        if (handle.phase === 'ready') {
          handle.phase = 'error';
          const diag: StudioDiagnostic = {
            id: randomUUID(),
            source: 'adapter',
            severity: 'error',
            message: msg,
            serviceId: ctx.serviceId,
            timestamp: new Date().toISOString(),
            count: 1,
          };
          handle.diagnostics.push(diag);
          hooks?.onDiagnostic?.(diag);
          hooks?.onPhaseChange?.('error', msg);
        }
      }
    });

    await waitForPortListening(upstreamPort, {
      host,
      timeoutMs: this.startupTimeoutMs,
      signal: hooks?.signal instanceof AbortSignal ? hooks.signal : undefined,
      checkAbort: () =>
        earlyExitError ?? (hooks?.signal?.aborted ? new Error('启动开发命令已取消') : null),
    });
  }

  private async runInstall(handle: GenericSessionHandle): Promise<void> {
    const pm =
      handle.ctx.service.packageManager === 'none'
        ? detectPackageManager(handle.ctx.serviceCwd)
        : handle.ctx.service.packageManager;
    const spec = handle.ctx.service.commands.install?.trim()
      ? parseSafeCommandString(handle.ctx.service.commands.install.trim())
      : { command: pm, args: ['install'] };

    const code = await new Promise<number | null>((resolveDone, rejectDone) => {
      const child = spawnStudioChild(spec.command, spec.args, {
        cwd: handle.ctx.serviceCwd,
        env: { ...process.env, ...handle.ctx.resolvedEnv, NO_COLOR: '1', FORCE_COLOR: '0' },
      });
      this.processTracker?.track(child.pid);
      child.once('error', (err) => {
        this.processTracker?.untrack(child.pid);
        rejectDone(err);
      });
      child.once('close', (exitCode) => {
        this.processTracker?.untrack(child.pid);
        resolveDone(exitCode);
      });
    });
    if (code !== 0) {
      throw new Error(`依赖安装失败（退出码 ${code ?? 'null'}）`);
    }
  }

  private async terminateHandle(handle: GenericSessionHandle, releasePort: boolean): Promise<void> {
    if (handle.watchDebounce) {
      clearTimeout(handle.watchDebounce);
      handle.watchDebounce = null;
    }
    if (handle.watcher) {
      try {
        handle.watcher.close();
      } catch {
        // 忽略
      }
      handle.watcher = null;
    }

    if (handle.staticServer) {
      for (const socket of handle.staticSockets) {
        try {
          socket.destroy();
        } catch {
          // 忽略
        }
      }
      handle.staticSockets.clear();
      const srv = handle.staticServer;
      handle.staticServer = null;
      await new Promise<void>((resolveClosed) => {
        srv.closeAllConnections?.();
        srv.close(() => resolveClosed());
      });
    }

    const pid = handle.pid;
    handle.child = null;
    handle.pid = null;
    if (pid) {
      await killProcessTreeByPid(pid, { graceMs: 300, waitTimeoutMs: 4_000 });
      this.processTracker?.untrack(pid);
    }

    await waitForPortClosed(handle.upstreamPort, { host: handle.host, timeoutMs: 4_000 });
    if (releasePort) {
      this.ports.release(handle.upstreamPort);
    }
  }
}
