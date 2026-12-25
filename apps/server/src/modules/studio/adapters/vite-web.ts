import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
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
  type StudioBuildArtifact,
  type StudioBuildPreviewOptions,
  type StudioBuildPreviewStartResult,
  type StudioBuildResult,
  type StudioDiagnostic,
  type StudioFileChange,
  type StudioRuntimeStatus,
} from '@daex/studio-core';
import {
  DEFAULT_LOCAL_HOST,
  PortAllocator,
  waitForPortClosed,
  waitForPortListening,
} from '../ports.ts';
import { killProcessTreeByPid, type ProcessTreeTracker } from '../process-tree.ts';
import {
  classifyViteWebChanges,
  CompilerOutputParser,
  createLineSplitter,
  findLocalViteBinJs,
  parseSafeCommandString,
  sanitizeLogLine,
  spawnStudioChild,
  stripVitePortAndHostArgs,
} from './command-utils.ts';
import { createTemporaryViteWrapperConfig } from '../vite-source-loc-plugin.ts';

function extractAndStripViteConfigArg(args: readonly string[]): {
  args: string[];
  explicitConfig: string | null;
} {
  const cleaned: string[] = [];
  let explicitConfig: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--config' || arg === '-c') {
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        explicitConfig = args[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--config=')) {
      explicitConfig = arg.slice('--config='.length) || null;
      continue;
    }
    if (arg.startsWith('-c=')) {
      explicitConfig = arg.slice('-c='.length) || null;
      continue;
    }
    cleaned.push(arg);
  }
  return { args: cleaned, explicitConfig };
}

interface ViteDistPreviewHandle {
  child: ChildProcess | null;
  pid: number | null;
  port: number;
  host: string;
}

interface ViteSessionHandle {
  ctx: ExecutionContext;
  hooks?: StudioAdapterHooks;
  child: ChildProcess | null;
  pid: number | null;
  upstreamPort: number;
  host: string;
  phase: RuntimePhase;
  startedAt: string;
  lastActiveAt: string;
  previewTarget: PreviewTarget | null;
  diagnostics: StudioDiagnostic[];
  stopping: boolean;
  cleanupWrapperConfig?: (() => void) | null;
}

export interface ViteWebAdapterOptions {
  portAllocator?: PortAllocator;
  processTracker?: ProcessTreeTracker;
  startupTimeoutMs?: number;
}

function detectPackageManager(files: readonly string[]): 'pnpm' | 'npm' | 'yarn' | 'bun' {
  const lower = new Set(files.map((f) => f.replace(/\\/g, '/').toLowerCase()));
  if (lower.has('pnpm-lock.yaml')) return 'pnpm';
  if (lower.has('yarn.lock')) return 'yarn';
  if (lower.has('bun.lock') || lower.has('bun.lockb')) return 'bun';
  return 'npm';
}

function collectBuildArtifacts(outputDirAbs: string, projectRoot: string): StudioBuildArtifact[] {
  if (!existsSync(outputDirAbs)) return [];
  const artifacts: StudioBuildArtifact[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(projectRoot, full).split(sep).join('/');
        artifacts.push({ path: rel, sizeBytes: st.size });
      }
    }
  };
  try {
    walk(outputDirAbs);
  } catch {
    // 忽略扫描异常
  }
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * `vite-web` 适配器：
 * - 自动探测 Vite / React+Vite 项目；
 * - 自动分配空闲端口启动 Vite（`--port <port> --strictPort --host 127.0.0.1`），支持 HMR 穿透；
 * - 实时解析 Vite / esbuild / TypeScript 编译报错；
 * - 实现四级文件变更分类（CSS/TSX → `L1_HMR`；`vite.config.*`/`.env` → `L2_RELOAD`；`package.json`/lockfile → `L3_REINSTALL_RESTART`；原生/镜像构建 → `L4_FULL_BUILD`）；
 * - 停止时完整回收 Windows/POSIX 进程树并释放端口。
 */
export class ViteWebAdapter implements StudioAdapter {
  readonly id = 'vite-web';
  readonly name = 'Vite Web';
  readonly description = 'React / Vue / TypeScript Vite 前端开发服务器适配器（支持 HMR 与编译错误解析）';
  readonly projectTypes = ['web'] as const;
  readonly previewKind = 'web' as const;

  private readonly ports: PortAllocator;
  private readonly processTracker?: ProcessTreeTracker;
  private readonly startupTimeoutMs: number;
  private readonly sessions = new Map<string, ViteSessionHandle>();
  private readonly distPreviews = new Map<string, ViteDistPreviewHandle>();

  constructor(options: ViteWebAdapterOptions = {}) {
    this.ports = options.portAllocator ?? new PortAllocator();
    this.processTracker = options.processTracker;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 25_000;
  }

  async detect(input: StudioAdapterDetectInput): Promise<StudioAdapterDetectResult> {
    const normalizedFiles = input.files.map((f) => f.replace(/\\/g, '/').toLowerCase());
    const hasViteConfig = normalizedFiles.some((f) =>
      /^vite\.config\.(?:[cm]?[jt]s)$/.test(f),
    );
    const pkg = input.packageJson as
      | {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        }
      | null
      | undefined;

    const hasViteDep = Boolean(pkg?.dependencies?.['vite'] || pkg?.devDependencies?.['vite']);
    const devScript = typeof pkg?.scripts?.['dev'] === 'string' ? pkg.scripts['dev'] : '';
    const hasViteScript = /\bvite\b/i.test(devScript);

    if (!hasViteConfig && !hasViteDep && !hasViteScript) {
      return { matched: false, confidence: 0 };
    }

    const packageManager = detectPackageManager(input.files);
    const confidence = hasViteConfig && hasViteDep ? 0.98 : hasViteConfig || hasViteDep ? 0.95 : 0.85;
    return {
      matched: true,
      confidence,
      reason: hasViteConfig
        ? '检测到 vite.config.* 与 Vite 项目结构'
        : hasViteDep
          ? '检测到 package.json 包含 vite 依赖'
          : '检测到 dev 脚本调用 vite',
      suggestedService: {
        id: 'web',
        role: 'frontend',
        adapter: this.id,
        cwd: '.',
        packageManager,
        commands: {
          ...(devScript ? { dev: `${packageManager === 'npm' ? 'npm run' : packageManager} dev` } : {}),
          ...(pkg?.scripts?.['build']
            ? { build: `${packageManager === 'npm' ? 'npm run' : packageManager} build` }
            : {}),
        },
      },
    };
  }

  classifyChange(changes: readonly StudioFileChange[]): ReloadLevel {
    return classifyViteWebChanges(changes);
  }

  async start(ctx: ExecutionContext, hooks?: StudioAdapterHooks): Promise<StudioAdapterStartResult> {
    const existing = this.sessions.get(ctx.sessionId);
    if (existing && existing.phase === 'ready' && existing.child && !existing.stopping) {
      return {
        phase: existing.phase,
        previewTarget: existing.previewTarget,
        pid: existing.pid,
        upstreamPort: existing.upstreamPort,
      };
    }

    const host = ctx.service.host || DEFAULT_LOCAL_HOST;
    const upstreamPort = await this.ports.allocate({
      preferredPort: ctx.preferredPort ?? ctx.service.port,
      host,
      exclude: ctx.proxyPort ? new Set([ctx.proxyPort]) : undefined,
    });

    const nowIso = new Date().toISOString();
    const handle: ViteSessionHandle = {
      ctx,
      hooks,
      child: null,
      pid: null,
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
    hooks?.onPhaseChange?.('starting', `正在端口 ${upstreamPort} 启动 Vite 开发服务器`);

    try {
      await this.launchViteProcess(handle);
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
          supportsHmr: true,
          supportsViewportSwitch: true,
          supportsAnnotations: true,
        },
      };

      handle.phase = 'ready';
      handle.previewTarget = previewTarget;
      handle.lastActiveAt = new Date().toISOString();
      hooks?.onPhaseChange?.('ready', `Vite 已就绪（上游端口 ${upstreamPort}）`);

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
    await this.stopBuildPreview(ctx);
    const handle = this.sessions.get(ctx.sessionId);
    if (!handle) return;
    handle.stopping = true;
    handle.phase = 'stopping';
    handle.hooks?.onPhaseChange?.('stopping', '正在停止 Vite 开发服务器');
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

    if (level === 'L1_HMR') {
      handle.lastActiveAt = new Date().toISOString();
      handle.hooks?.onLog?.({
        stream: 'system',
        line: '[studio] L1_HMR：交由 Vite 热更新直接推送模块变更',
        timestamp: handle.lastActiveAt,
        serviceId: ctx.serviceId,
      });
      return;
    }

    handle.phase = 'reloading';
    handle.hooks?.onPhaseChange?.('reloading', `正在执行 ${level} 重载`);
    handle.diagnostics = [];
    handle.hooks?.onClearDiagnostics?.(['compiler', 'typescript', 'bundler', 'adapter', 'build']);

    const previousPort = handle.upstreamPort;
    let portAllocated = false;

    try {
      // 停掉旧进程并释放旧端口保留，避免 reload 反复分配新端口造成 PortAllocator 泄漏。
      await this.terminateHandle(handle, true);

      if (level === 'L3_REINSTALL_RESTART') {
        handle.phase = 'installing';
        handle.hooks?.onPhaseChange?.('installing', '依赖文件变更，正在重新安装依赖');
        await this.runOneShotCommand(
          handle,
          this.resolveInstallSpec(ctx),
          '依赖安装',
        );
      } else if (level === 'L4_FULL_BUILD') {
        handle.phase = 'building';
        handle.hooks?.onPhaseChange?.('building', '正在执行全量构建验证');
        const buildRes = await this.build(ctx, handle.hooks);
        if (!buildRes.ok) {
          throw new Error('L4_FULL_BUILD 构建失败，请查看诊断信息');
        }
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
      await this.launchViteProcess(handle);
      handle.phase = 'ready';
      if (handle.previewTarget) {
        handle.previewTarget = {
          ...handle.previewTarget,
          upstreamPort: nextPort,
          upstreamUrl: `http://${handle.host}:${nextPort}`,
        };
      }
      handle.lastActiveAt = new Date().toISOString();
      handle.hooks?.onPhaseChange?.('ready', `Vite 重载完成（上游端口 ${nextPort}）`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (handle.pid || portAllocated) {
        await this.terminateHandle(handle, true);
      }
      handle.phase = 'error';
      handle.lastActiveAt = new Date().toISOString();
      const diag: StudioDiagnostic = {
        id: randomUUID(),
        source: level === 'L4_FULL_BUILD' ? 'build' : 'adapter',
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

  async build(ctx: ExecutionContext, hooks?: StudioAdapterHooks): Promise<StudioBuildResult> {
    const startedAt = Date.now();
    const logs: string[] = [];
    const diagnostics: StudioDiagnostic[] = [];
    const parser = new CompilerOutputParser({
      projectRoot: ctx.projectRoot,
      serviceId: ctx.serviceId,
    });

    const spec = this.resolveBuildSpec(ctx);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawnStudioChild(spec.command, spec.args, {
        cwd: ctx.serviceCwd,
        env: {
          ...process.env,
          ...ctx.resolvedEnv,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
        },
      });
      this.processTracker?.track(child.pid);

      const handleLine = (stream: 'stdout' | 'stderr', raw: string) => {
        const line = sanitizeLogLine(raw);
        if (!line) return;
        logs.push(line);
        hooks?.onLog?.({
          stream,
          line,
          timestamp: new Date().toISOString(),
          serviceId: ctx.serviceId,
        });
        const parsed = parser.feedLine(line);
        if (parsed.diagnostic) {
          diagnostics.push(parsed.diagnostic);
          hooks?.onDiagnostic?.(parsed.diagnostic);
        }
      };

      const stdoutSplit = createLineSplitter((line) => handleLine('stdout', line));
      const stderrSplit = createLineSplitter((line) => handleLine('stderr', line));
      child.stdout?.on('data', (chunk: Buffer) => stdoutSplit.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderrSplit.push(chunk));
      child.once('error', (err) => {
        this.processTracker?.untrack(child.pid);
        reject(err);
      });
      child.once('close', (code) => {
        stdoutSplit.flush();
        stderrSplit.flush();
        this.processTracker?.untrack(child.pid);
        resolve(code);
      });
    });

    const ok = exitCode === 0;
    const distAbs = join(ctx.serviceCwd, 'dist');
    const artifacts = ok ? collectBuildArtifacts(distAbs, ctx.projectRoot) : [];

    return {
      ok,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(ok && existsSync(distAbs)
        ? { outputDir: relative(ctx.projectRoot, distAbs).split(sep).join('/') || 'dist' }
        : {}),
      artifacts,
      diagnostics,
      logs,
    };
  }

  /**
   * 产物预览：使用本地 vite 执行 `vite preview --outDir <dist> --port <port> --strictPort`，
   * 进程仍由 ProcessTreeTracker 托管，会话 stop 时一并回收。
   */
  async startBuildPreview(
    ctx: ExecutionContext,
    options: StudioBuildPreviewOptions,
  ): Promise<StudioBuildPreviewStartResult> {
    await this.stopBuildPreview(ctx);
    const host = options.host || DEFAULT_LOCAL_HOST;
    const localViteJs = findLocalViteBinJs(ctx.serviceCwd, ctx.projectRoot);
    const previewArgs = [
      'preview',
      '--outDir',
      options.outputDir,
      '--port',
      String(options.port),
      '--strictPort',
      '--host',
      host,
    ];
    let spec: { command: string; args: string[] };
    if (localViteJs) {
      spec = { command: process.execPath, args: [localViteJs, ...previewArgs] };
    } else {
      const pm = ctx.service.packageManager;
      if (pm === 'pnpm') spec = { command: 'pnpm', args: ['exec', 'vite', ...previewArgs] };
      else if (pm === 'yarn') spec = { command: 'yarn', args: ['vite', ...previewArgs] };
      else if (pm === 'bun') spec = { command: 'bun', args: ['x', 'vite', ...previewArgs] };
      else spec = { command: 'npx', args: ['vite', ...previewArgs] };
    }
    const child = spawnStudioChild(spec.command, spec.args, {
      cwd: ctx.serviceCwd,
      env: {
        ...process.env,
        ...ctx.resolvedEnv,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });
    const handle: ViteDistPreviewHandle = {
      child,
      pid: child.pid ?? null,
      port: options.port,
      host,
    };
    this.distPreviews.set(ctx.sessionId, handle);
    this.processTracker?.track(handle.pid);
    let earlyExit: Error | null = null;
    child.once('error', (err) => {
      earlyExit = new Error(`产物预览进程启动失败：${err.message}`);
    });
    child.once('close', (code) => {
      if (!earlyExit) earlyExit = new Error(`产物预览进程提前退出（code=${code ?? 'null'}）`);
      if (this.distPreviews.get(ctx.sessionId)?.pid === handle.pid) {
        this.distPreviews.delete(ctx.sessionId);
        this.ports.release(handle.port);
      }
      this.processTracker?.untrack(handle.pid);
    });
    try {
      await waitForPortListening(options.port, {
        host,
        timeoutMs: this.startupTimeoutMs,
        checkAbort: () => earlyExit,
      });
    } catch (error) {
      this.distPreviews.delete(ctx.sessionId);
      if (handle.pid) {
        await killProcessTreeByPid(handle.pid, { graceMs: 300, waitTimeoutMs: 3_000 }).catch(() => undefined);
        this.processTracker?.untrack(handle.pid);
      }
      this.ports.release(handle.port);
      throw error;
    }
    return { pid: handle.pid, url: `http://${host}:${options.port}` };
  }

  async stopBuildPreview(ctx: ExecutionContext): Promise<void> {
    const handle = this.distPreviews.get(ctx.sessionId);
    if (!handle) return;
    this.distPreviews.delete(ctx.sessionId);
    const pid = handle.pid;
    handle.child = null;
    handle.pid = null;
    if (pid) {
      await killProcessTreeByPid(pid, { graceMs: 300, waitTimeoutMs: 4_000 }).catch(() => undefined);
      this.processTracker?.untrack(pid);
    }
    await waitForPortClosed(handle.port, { host: handle.host, timeoutMs: 3_000 }).catch(() => undefined);
    this.ports.release(handle.port);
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

  private resolveDevSpec(
    ctx: ExecutionContext,
    host: string,
    port: number,
  ): { command: string; args: string[]; cleanupWrapperConfig?: () => void } {
    const makeConfigArgs = (explicitUserConfig?: string | null) => {
      const wrapper = createTemporaryViteWrapperConfig({
        sessionId: ctx.sessionId,
        serviceCwd: ctx.serviceCwd,
        projectRoot: ctx.projectRoot,
        explicitUserConfig,
      });
      return {
        configArgs: ['--config', wrapper.configPath],
        cleanupWrapperConfig: wrapper.cleanup,
      };
    };

    const portArgs = ['--port', String(port), '--strictPort', '--host', host];
    const configured = ctx.service.commands.dev?.trim();
    const localViteJs = findLocalViteBinJs(ctx.serviceCwd, ctx.projectRoot);

    if (configured) {
      const parsed = parseSafeCommandString(configured);
      // 若配置了自定义 `vite ...` 命令，先剥离用户自带的 --port/-p/--host/--config，再强制注入受控端口与包装配置
      if (parsed.command === 'vite') {
        const { args: withoutConfig, explicitConfig } = extractAndStripViteConfigArg(
          stripVitePortAndHostArgs(parsed.args),
        );
        const { configArgs, cleanupWrapperConfig } = makeConfigArgs(explicitConfig);
        const args = [...withoutConfig, ...configArgs, ...portArgs];
        if (localViteJs) {
          return { command: process.execPath, args: [localViteJs, ...args], cleanupWrapperConfig };
        }
        return { command: 'vite', args, cleanupWrapperConfig };
      }

      if (/^(?:npm|pnpm|yarn|bun)$/i.test(parsed.command)) {
        // 若是标准 `<pm> [run] dev` 且 package.json 的 scripts.dev 直接调用 vite，优先直启本地 vite.js，
        // 避免 Windows 下多一层 cmd.exe/npm 包装进程，并彻底覆盖 scripts.dev 中自带的 --port/--host/--config。
        const isPlainDev =
          (parsed.args.length === 1 && parsed.args[0] === 'dev') ||
          (parsed.args.length === 2 && parsed.args[0] === 'run' && parsed.args[1] === 'dev');
        if (isPlainDev && localViteJs) {
          const directVite = this.tryResolveDirectViteFromPkg(
            ctx,
            localViteJs,
            host,
            port,
          );
          if (directVite) return directVite;
        }
        const { args: withoutConfig, explicitConfig } = extractAndStripViteConfigArg(
          stripVitePortAndHostArgs(parsed.args),
        );
        const { configArgs, cleanupWrapperConfig } = makeConfigArgs(explicitConfig);
        const args = [...withoutConfig];
        if (parsed.command.toLowerCase() === 'npm' && !args.includes('--')) {
          args.push('--');
        }
        // 始终在末尾追加受控配置与端口/主机参数，覆盖 scripts.dev 里用户原有的 --port/--host
        args.push(...configArgs, ...portArgs);
        return { command: parsed.command, args, cleanupWrapperConfig };
      }

      return parsed;
    }

    const { configArgs, cleanupWrapperConfig } = makeConfigArgs(null);
    if (localViteJs) {
      return {
        command: process.execPath,
        args: [localViteJs, ...configArgs, ...portArgs],
        cleanupWrapperConfig,
      };
    }

    const pm = ctx.service.packageManager;
    if (pm === 'pnpm') {
      return { command: 'pnpm', args: ['exec', 'vite', ...configArgs, ...portArgs], cleanupWrapperConfig };
    }
    if (pm === 'yarn') {
      return { command: 'yarn', args: ['vite', ...configArgs, ...portArgs], cleanupWrapperConfig };
    }
    if (pm === 'bun') {
      return { command: 'bun', args: ['x', 'vite', ...configArgs, ...portArgs], cleanupWrapperConfig };
    }
    return { command: 'npx', args: ['vite', ...configArgs, ...portArgs], cleanupWrapperConfig };
  }

  private tryResolveDirectViteFromPkg(
    ctx: ExecutionContext,
    localViteJs: string,
    host: string,
    port: number,
  ): { command: string; args: string[]; cleanupWrapperConfig: () => void } | null {
    const pkgPath = join(ctx.serviceCwd, 'package.json');
    if (!existsSync(pkgPath)) return null;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const devScript = pkg.scripts?.['dev']?.trim();
      if (!devScript) return null;
      const parsed = parseSafeCommandString(devScript);
      if (parsed.command !== 'vite') return null;
      // 剥离 scripts.dev 中原有的 --port/-p/--host/--config，确保 Vite 监听运行时分配的 upstreamPort 并加载 AST 包装配置
      const { args: withoutConfig, explicitConfig } = extractAndStripViteConfigArg(
        stripVitePortAndHostArgs(parsed.args),
      );
      const wrapper = createTemporaryViteWrapperConfig({
        sessionId: ctx.sessionId,
        serviceCwd: ctx.serviceCwd,
        projectRoot: ctx.projectRoot,
        explicitUserConfig: explicitConfig,
      });
      const args = [
        ...withoutConfig,
        '--config',
        wrapper.configPath,
        '--port',
        String(port),
        '--strictPort',
        '--host',
        host,
      ];
      return {
        command: process.execPath,
        args: [localViteJs, ...args],
        cleanupWrapperConfig: wrapper.cleanup,
      };
    } catch {
      return null;
    }
  }

  private resolveBuildSpec(ctx: ExecutionContext): { command: string; args: string[] } {
    const configured = ctx.service.commands.build?.trim();
    if (configured) {
      return parseSafeCommandString(configured);
    }
    const localViteJs = findLocalViteBinJs(ctx.serviceCwd, ctx.projectRoot);
    if (localViteJs) {
      return { command: process.execPath, args: [localViteJs, 'build'] };
    }
    const pm = ctx.service.packageManager;
    if (pm === 'pnpm') return { command: 'pnpm', args: ['exec', 'vite', 'build'] };
    if (pm === 'yarn') return { command: 'yarn', args: ['vite', 'build'] };
    if (pm === 'bun') return { command: 'bun', args: ['x', 'vite', 'build'] };
    return { command: 'npx', args: ['vite', 'build'] };
  }

  private resolveInstallSpec(ctx: ExecutionContext): { command: string; args: string[] } {
    const configured = ctx.service.commands.install?.trim();
    if (configured) {
      return parseSafeCommandString(configured);
    }
    const pm = ctx.service.packageManager;
    if (pm === 'pnpm') return { command: 'pnpm', args: ['install'] };
    if (pm === 'yarn') return { command: 'yarn', args: ['install'] };
    if (pm === 'bun') return { command: 'bun', args: ['install'] };
    return { command: 'npm', args: ['install'] };
  }

  private async launchViteProcess(handle: ViteSessionHandle): Promise<void> {
    const { ctx, upstreamPort, host, hooks } = handle;
    handle.cleanupWrapperConfig?.();
    handle.cleanupWrapperConfig = null;
    const spec = this.resolveDevSpec(ctx, host, upstreamPort);
    handle.cleanupWrapperConfig = spec.cleanupWrapperConfig ?? null;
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
        ...(ctx.proxyPort ? { DAXE_STUDIO_PROXY_PORT: String(ctx.proxyPort) } : {}),
      },
    });

    handle.child = child;
    handle.pid = child.pid ?? null;
    this.processTracker?.track(handle.pid);
    if (handle.stopping || hooks?.signal?.aborted) {
      throw new Error('启动 Vite 已取消');
    }

    let earlyExitError: Error | null = null;
    const recentStderr: string[] = [];

    const onLine = (stream: 'stdout' | 'stderr', raw: string) => {
      const line = sanitizeLogLine(raw);
      if (!line) return;
      if (stream === 'stderr') {
        recentStderr.push(line);
        if (recentStderr.length > 20) recentStderr.shift();
      }
      hooks?.onLog?.({
        stream,
        line,
        timestamp: new Date().toISOString(),
        serviceId: ctx.serviceId,
      });

      const parsed = parser.feedLine(line);
      if (parsed.clearCompilerErrors) {
        handle.diagnostics = handle.diagnostics.filter(
          (d) => d.source !== 'compiler' && d.source !== 'typescript' && d.source !== 'bundler',
        );
        hooks?.onClearDiagnostics?.(['compiler', 'typescript', 'bundler']);
      }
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
      earlyExitError = new Error(`启动 Vite 进程失败：${err.message}`);
    });

    child.once('close', (code, signal) => {
      stdoutSplit.flush();
      stderrSplit.flush();
      this.processTracker?.untrack(handle.pid);
      if (!handle.stopping) {
        const detail = recentStderr.slice(-3).join(' | ');
        const msg = `Vite 进程意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${detail ? `: ${detail}` : ''}`;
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
        earlyExitError ?? (hooks?.signal?.aborted ? new Error('启动 Vite 已取消') : null),
    });
  }

  private async runOneShotCommand(
    handle: ViteSessionHandle,
    spec: { command: string; args: string[] },
    label: string,
  ): Promise<void> {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawnStudioChild(spec.command, spec.args, {
        cwd: handle.ctx.serviceCwd,
        env: {
          ...process.env,
          ...handle.ctx.resolvedEnv,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
        },
      });
      this.processTracker?.track(child.pid);
      const emit = (stream: 'stdout' | 'stderr', raw: string) => {
        const line = sanitizeLogLine(raw);
        if (!line) return;
        handle.hooks?.onLog?.({
          stream,
          line,
          timestamp: new Date().toISOString(),
          serviceId: handle.ctx.serviceId,
        });
      };
      const outSplit = createLineSplitter((line) => emit('stdout', line));
      const errSplit = createLineSplitter((line) => emit('stderr', line));
      child.stdout?.on('data', (chunk: Buffer) => outSplit.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => errSplit.push(chunk));
      child.once('error', (err) => {
        this.processTracker?.untrack(child.pid);
        reject(err);
      });
      child.once('close', (code) => {
        outSplit.flush();
        errSplit.flush();
        this.processTracker?.untrack(child.pid);
        resolve(code);
      });
    });

    if (exitCode !== 0) {
      throw new Error(`${label}失败（退出码 ${exitCode ?? 'null'}）`);
    }
  }

  private async terminateHandle(handle: ViteSessionHandle, releasePort: boolean): Promise<void> {
    const pid = handle.pid;
    handle.child = null;
    handle.pid = null;
    handle.cleanupWrapperConfig?.();
    handle.cleanupWrapperConfig = null;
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
