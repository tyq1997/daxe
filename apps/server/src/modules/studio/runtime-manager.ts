import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FastifyReply } from 'fastify';
import {
  createDefaultStudioProjectConfig,
  isRuntimePhaseActive,
  parsePreviewToHostMessage,
  type ExecutionContext,
  type PreviewTarget,
  type ReloadLevel,
  type RuntimePhase,
  type StudioAdapter,
  type StudioAdapterHooks,
  type StudioAdapterLogEntry,
  type StudioAdapterRegistry,
  type StudioBuildResult,
  type StudioDiagnostic,
  type StudioFileChange,
  type StudioPreviewToHostMessage,
  type StudioProjectConfig,
  type StudioProjectType,
  type StudioRuntimeStatus,
  type StudioServiceConfig,
} from '@daex/studio-core';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { resolveWithinRoot } from '../../lib/security.ts';
import { SseHub } from '../../lib/sse.ts';
import {
  createDefaultStudioAdapterRegistry,
  detectProjectAdapter,
  GenericWebAdapter,
} from './adapters/index.ts';
import { resolveStudioDatabaseRuntimeEnv } from './database.ts';
import { DEFAULT_LOCAL_HOST, PortAllocator } from './ports.ts';
import { StudioPreviewProxy } from './preview-proxy.ts';
import { ProcessTreeTracker } from './process-tree.ts';
import {
  StudioRollbackService,
  type StudioAiTurn,
  type StudioFileDiff,
  type StudioRollbackResult,
  type StudioTurnChanges,
  type StudioScreenshotRef,
} from './rollback.ts';
import { STUDIO_SCREENSHOT_MAX_TTL_MS } from './screenshot-assets.ts';
import type { StudioScreenshotService } from './screenshot.ts';
import {
  generateSessionNonce,
  normalizeStudioWorkspacePath,
  readStudioProjectConfigFromDisk,
  StudioStore,
  summarizeStudioProjectConfig,
  type StudioProjectRecord,
  type StudioSessionRecord,
} from './store.ts';

export interface StudioRuntimeManagerOptions {
  handle: DbHandle;
  registry?: StudioAdapterRegistry;
  portAllocator?: PortAllocator;
  /** 同时运行预览会话的最大并发数（默认 2 路）。 */
  maxConcurrentSessions?: number;
  /** 并发满载策略：默认 `sleep-lru`（自动休眠最久未活跃会话释放资源）；可选 `reject` 直接报 409。 */
  capacityPolicy?: 'sleep-lru' | 'reject';
  /** 默认空闲休眠超时（毫秒，默认 15 分钟；可被项目 `.daxe/project.yaml` 覆盖）。 */
  defaultIdleTimeoutMs?: number;
  /** 空闲巡检定时器间隔（毫秒，默认 30s；传 0 关闭自动定时器）。 */
  idleSweepIntervalMs?: number;
  /** 单会话最大日志条数（内存环形缓冲，默认 500）。 */
  maxLogEntries?: number;
  /** 单会话最大诊断条数（默认 200）。 */
  maxDiagnostics?: number;
  /** 适配器启动等待超时（毫秒）。 */
  startupTimeoutMs?: number;
  /** 测试可注入时钟。 */
  now?: () => number;
  /** 截图服务（S5）：用于每轮 AI 修改前自动留存预览基线截图。 */
  screenshotService?: StudioScreenshotService;
  /** AI 修改轮次快照/回滚记录目录（默认 <db 目录>/studio-turns）。 */
  turnStateDir?: string;
}

/** 单会话最近一次构建的状态摘要（BUILDING / SUCCESS / ERROR + 产物信息）。 */
export interface StudioBuildState {
  sessionId: string;
  status: 'idle' | 'building' | 'success' | 'error';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  result?: StudioBuildResult;
  error?: string;
  logs: StudioAdapterLogEntry[];
}

/** 已启动的产物预览（`vite preview`）。 */
export interface StudioArtifactPreview {
  sessionId: string;
  url: string;
  port: number;
  pid?: number | null;
  outputDir?: string;
  startedAt: string;
}

export interface RegisterStudioProjectInput {
  workspacePath: string;
  name?: string;
  slug?: string;
  projectId?: string | null;
  teamId?: string | null;
  projectType?: StudioProjectType;
  adapterId?: string;
  upsert?: boolean;
}

export interface StartSessionOptions {
  serviceId?: string;
  worktreeId?: string | null;
  targetDeviceId?: string;
  preferredPort?: number;
  /** 测试或单次启动覆盖空闲超时（毫秒）。 */
  idleTimeoutMs?: number;
  /** 忽略已运行会话强制重启。 */
  forceRestart?: boolean;
}

export interface StudioSessionDetails {
  session: StudioSessionRecord;
  status: StudioRuntimeStatus;
  previewTarget: PreviewTarget | null;
}

interface ActiveSessionState {
  sessionId: string;
  studioProjectId: string;
  serviceId: string;
  adapter: StudioAdapter;
  ctx: ExecutionContext;
  proxy: StudioPreviewProxy | null;
  proxyPort: number | null;
  upstreamPort: number | null;
  previewTarget: PreviewTarget | null;
  phase: RuntimePhase;
  pid: number | null;
  startedAt: string;
  lastActiveAtMs: number;
  lastHmrDurationMs: number | null;
  idleTimeoutMs: number;
  diagnostics: StudioDiagnostic[];
  logs: StudioAdapterLogEntry[];
  message?: string;
  abortController?: AbortController;
  startPromise?: Promise<StudioSessionDetails>;
  stoppingPromise?: Promise<void>;
}

const DEFAULT_MAX_CONCURRENT_SESSIONS = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 30_000;

function serializeEnvMap(env: Readonly<Record<string, string>>): string {
  return Object.keys(env)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(env[key])}`)
    .join(',');
}

function diagnosticDedupeKey(d: StudioDiagnostic): string {
  return [
    d.source,
    d.severity,
    d.code ?? '',
    d.file ?? '',
    d.line ?? '',
    d.column ?? '',
    d.httpStatus ?? '',
    d.url ?? '',
    d.message,
  ].join('\0');
}

/**
 * Daxe Studio 服务端运行时管理器：
 * - 统一调度 `StudioAdapterRegistry`（`vite-web` / `generic-web` 及未来扩展适配器）；
 * - 为每个运行会话分配独立本机隔离代理 `StudioPreviewProxy`；
 * - 维护并发上限（默认 2 路）、空闲超时自动休眠、进程树回收、编译/运行报错聚合与 SSE 实时推送。
 */
export class StudioRuntimeManager {
  readonly store: StudioStore;
  readonly registry: StudioAdapterRegistry;
  readonly ports: PortAllocator;
  /** AI 修改轮次快照 / Diff / 回滚。 */
  readonly rollback: StudioRollbackService;

  private readonly screenshotService?: StudioScreenshotService;
  private readonly ephemeralTurnStateDir: boolean;
  private readonly buildStates = new Map<string, StudioBuildState>();
  private readonly buildPromises = new Map<string, Promise<StudioBuildResult>>();
  private readonly artifactPreviews = new Map<string, StudioArtifactPreview>();
  private readonly processTracker: ProcessTreeTracker;
  private readonly maxConcurrentSessions: number;
  private readonly capacityPolicy: 'sleep-lru' | 'reject';
  private readonly defaultIdleTimeoutMs: number;
  private readonly maxLogEntries: number;
  private readonly maxDiagnostics: number;
  private readonly now: () => number;

  private readonly activeSessions = new Map<string, ActiveSessionState>();
  /** 保留最近结束/出错会话的诊断与日志，确保 reload/start 失败后诊断接口仍可查询。 */
  private readonly archivedDiagnostics = new Map<string, StudioDiagnostic[]>();
  private readonly archivedLogs = new Map<string, StudioAdapterLogEntry[]>();
  private readonly sessionHubs = new Map<string, SseHub>();
  private readonly globalHub = new SseHub(300, 15_000);
  private readonly idleTimer: ReturnType<typeof setInterval> | null;
  private admissionChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: StudioRuntimeManagerOptions) {
    this.store = new StudioStore(options.handle);
    this.ports = options.portAllocator ?? new PortAllocator(DEFAULT_LOCAL_HOST);
    const dbPath = options.handle.path;
    this.ephemeralTurnStateDir = !options.turnStateDir && (!dbPath || dbPath === ':memory:');
    const defaultTurnStateDir =
      dbPath && dbPath !== ':memory:'
        ? join(dirname(dbPath), 'studio-turns')
        : join(tmpdir(), `daxe-studio-turns-${process.pid}-${randomUUID()}`);
    this.rollback = new StudioRollbackService({
      stateDir: options.turnStateDir ?? defaultTurnStateDir,
      ...(options.now ? { now: options.now } : {}),
    });
    this.screenshotService = options.screenshotService;
    this.processTracker = new ProcessTreeTracker();
    this.registry =
      options.registry ??
      createDefaultStudioAdapterRegistry({
        portAllocator: this.ports,
        processTracker: this.processTracker,
        startupTimeoutMs: options.startupTimeoutMs,
        onStaticChange: (sessionId, changedFile) => {
          this.handleStaticFileChanged(sessionId, changedFile);
        },
      });

    // 若调用方传入自定义注册表，仍尝试给 generic-web 接上静态刷新通知
    const generic = this.registry.get('generic-web');
    if (generic instanceof GenericWebAdapter) {
      generic.setStaticChangeListener((sessionId, changedFile) => {
        this.handleStaticFileChanged(sessionId, changedFile);
      });
    }

    this.maxConcurrentSessions = Math.max(
      1,
      options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS,
    );
    this.capacityPolicy = options.capacityPolicy ?? 'sleep-lru';
    this.defaultIdleTimeoutMs = Math.max(
      100,
      options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
    this.maxLogEntries = Math.max(50, options.maxLogEntries ?? 500);
    this.maxDiagnostics = Math.max(20, options.maxDiagnostics ?? 200);
    this.now = options.now ?? (() => Date.now());

    // 启动时清理上次进程异常退出遗留的活跃状态记录
    this.store.markStaleActiveSessionsStopped(new Date(this.now()).toISOString());

    const sweepInterval = options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    if (sweepInterval > 0) {
      this.idleTimer = setInterval(() => {
        void this.sweepIdleSessions();
      }, sweepInterval);
      this.idleTimer.unref?.();
    } else {
      this.idleTimer = null;
    }
  }

  /** 注册或刷新本地工作区为 Studio 项目。 */
  async registerProject(input: RegisterStudioProjectInput): Promise<StudioProjectRecord> {
    const absPath = normalizeStudioWorkspacePath(input.workspacePath);
    if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
      throw appError('VALIDATION_ERROR', `工作区目录不存在或不是有效目录：${absPath}`);
    }

    const diskConfig = readStudioProjectConfigFromDisk(absPath);
    const detected = diskConfig.config ? null : await detectProjectAdapter(this.registry, absPath);

    const resolvedAdapterId =
      input.adapterId ??
      diskConfig.config?.services[0]?.adapter ??
      detected?.adapter.id ??
      'generic-web';
    const resolvedType: StudioProjectType =
      input.projectType ?? diskConfig.config?.project.type ?? 'web';
    const resolvedPreviewKind =
      diskConfig.config?.preview.kind ?? detected?.adapter.previewKind ?? 'web';
    const resolvedName =
      input.name?.trim() ||
      diskConfig.config?.project.name ||
      basename(absPath) ||
      'studio-project';

    const existing = this.store.getProjectByWorkspace(absPath);
    if (existing) {
      if (!input.upsert) {
        throw appError('CONFLICT', `该工作区目录已注册为 Studio 项目：${absPath}`);
      }
      const updated = this.store.updateProject(existing.id, {
        name: resolvedName,
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
        projectType: resolvedType,
        previewKind: resolvedPreviewKind,
        adapterId: resolvedAdapterId,
        configSummary: diskConfig.summary,
        configHash: diskConfig.configHash,
        lastOpenedAt: new Date(this.now()).toISOString(),
      });
      if (!updated) throw appError('NOT_FOUND', `Studio 项目不存在：${existing.id}`);
      return updated;
    }

    return this.store.createProject({
      projectId: input.projectId ?? diskConfig.config?.project.daxeProjectId ?? null,
      teamId: input.teamId ?? null,
      name: resolvedName,
      slug: input.slug ?? diskConfig.config?.project.slug ?? null,
      workspacePath: absPath,
      projectType: resolvedType,
      previewKind: resolvedPreviewKind,
      adapterId: resolvedAdapterId,
      configSummary: diskConfig.summary,
      configHash: diskConfig.configHash,
    });
  }

  listProjects(filter: {
    projectId?: string;
    teamId?: string;
    projectType?: StudioProjectType;
    q?: string;
    limit?: number;
  } = {}): Array<StudioProjectRecord & { activeSessions: StudioRuntimeStatus[] }> {
    const projects = this.store.listProjects(filter);
    return projects.map((project) => ({
      ...project,
      activeSessions: this.listActiveStatusesForProject(project.id),
    }));
  }

  getProjectDetail(studioProjectId: string): {
    project: StudioProjectRecord;
    config: StudioProjectConfig | null;
    configError?: string;
    sessions: StudioSessionRecord[];
    activeSessions: StudioRuntimeStatus[];
  } {
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    const diskConfig = existsSync(project.workspacePath)
      ? readStudioProjectConfigFromDisk(project.workspacePath)
      : { exists: false, config: null, configHash: null, summary: project.configSummary };

    const sessions = this.store.listSessions({ studioProjectId, limit: 20 });
    return {
      project,
      config: diskConfig.config,
      ...(diskConfig.error ? { configError: diskConfig.error } : {}),
      sessions,
      activeSessions: this.listActiveStatusesForProject(project.id),
    };
  }

  /** 停止该项目全部运行会话并删除数据库记录（绝不删除磁盘上的用户源码）。 */
  async deleteProject(studioProjectId: string): Promise<void> {
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    const activeIds = [...this.activeSessions.values()]
      .filter((s) => s.studioProjectId === studioProjectId)
      .map((s) => s.sessionId);

    await Promise.allSettled(activeIds.map((id) => this.stopSession(id)));
    this.store.deleteProject(studioProjectId);
  }

  /** 启动（或复用）指定 Studio 项目服务的运行会话与隔离预览代理。 */
  async startSession(
    studioProjectId: string,
    options: StartSessionOptions = {},
  ): Promise<StudioSessionDetails> {
    if (this.closed) {
      throw appError('SERVICE_UNAVAILABLE', 'Studio 运行时正在关闭');
    }
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    if (!existsSync(project.workspacePath) || !statSync(project.workspacePath).isDirectory()) {
      throw appError('VALIDATION_ERROR', `工作区目录不存在：${project.workspacePath}`);
    }

    const { config: resolvedConfig, hasDiskConfig } = await this.resolveRuntimeConfig(project);
    const service = this.resolveServiceConfig(resolvedConfig, options.serviceId);
    const worktreeId = options.worktreeId ?? null;
    const targetDeviceId = options.targetDeviceId ?? 'local';

    // 串行化并发准入、复用判定、槽位淘汰与 activeSessions 登记，杜绝并发 start 突破并发上限。
    const admission = await this.withAdmissionLock(async (): Promise<
      | { kind: 'reuse'; state: ActiveSessionState }
      | { kind: 'created'; state: ActiveSessionState; nowIso: string }
    > => {
      if (this.closed) {
        throw appError('SERVICE_UNAVAILABLE', 'Studio 运行时正在关闭');
      }

      const existing = [...this.activeSessions.values()].find(
        (s) =>
          s.studioProjectId === studioProjectId &&
          s.serviceId === service.id &&
          s.ctx.worktreeId === worktreeId &&
          isRuntimePhaseActive(s.phase) &&
          !s.stoppingPromise,
      );

      if (existing) {
        if (options.forceRestart) {
          await this.stopSession(existing.sessionId);
        } else {
          this.touchSession(existing.sessionId);
          return { kind: 'reuse', state: existing };
        }
      }

      // 并发上限控制（默认最多同时运行 2 路预览）
      await this.enforceConcurrencyLimit();

      const adapter = this.registry.get(service.adapter);
      if (!adapter) {
        throw appError('VALIDATION_ERROR', `未注册的 Studio 适配器：${service.adapter}`);
      }

      const sessionId = randomUUID();
      const sessionNonce = generateSessionNonce();
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const idleTimeoutMs =
        options.idleTimeoutMs ??
        (hasDiskConfig && resolvedConfig.preview.idleTimeoutSec
          ? resolvedConfig.preview.idleTimeoutSec * 1000
          : this.defaultIdleTimeoutMs);

      const rawServiceCwd = resolveWithinRoot(project.workspacePath, service.cwd);
      let serviceCwd = rawServiceCwd;
      try {
        serviceCwd = realpathSync.native(rawServiceCwd);
      } catch {
        // 保持字面路径
      }
      const proxyPort = await this.ports.allocate({ host: DEFAULT_LOCAL_HOST });

      const execCtx: ExecutionContext = {
        projectId: project.projectId ?? project.id,
        studioProjectId: project.id,
        sessionId,
        serviceId: service.id,
        projectRoot: project.workspacePath,
        serviceCwd,
        worktreeId,
        targetDeviceId,
        config: resolvedConfig,
        service,
        resolvedEnv: this.resolveProjectRuntimeEnv(project.workspacePath),
        preferredPort: options.preferredPort ?? service.port,
        proxyPort,
        sessionNonce,
      };

      this.store.createSession({
        id: sessionId,
        studioProjectId: project.id,
        projectId: project.projectId,
        teamId: project.teamId,
        serviceId: service.id,
        adapterId: adapter.id,
        worktreeId,
        targetDeviceId,
        phase: 'preparing',
        proxyPort,
        sessionNonce,
        lastActiveAt: nowIso,
      });

      const state: ActiveSessionState = {
        sessionId,
        studioProjectId: project.id,
        serviceId: service.id,
        adapter,
        ctx: execCtx,
        proxy: null,
        proxyPort,
        upstreamPort: null,
        previewTarget: null,
        phase: 'preparing',
        pid: null,
        startedAt: nowIso,
        lastActiveAtMs: nowMs,
        lastHmrDurationMs: null,
        idleTimeoutMs,
        diagnostics: [],
        logs: [],
        abortController: new AbortController(),
      };
      this.activeSessions.set(sessionId, state);
      this.emitStatus(state);

      return { kind: 'created', state, nowIso };
    });

    if (admission.kind === 'reuse') {
      if (admission.state.startPromise) {
        return admission.state.startPromise;
      }
      const row = this.store.getSession(admission.state.sessionId);
      if (row) {
        return {
          session: row,
          status: this.buildStatusSnapshot(admission.state),
          previewTarget: admission.state.previewTarget,
        };
      }
      throw appError('NOT_FOUND', `Studio 会话不存在：${admission.state.sessionId}`);
    }

    const { state, nowIso } = admission;
    const { sessionId, adapter, ctx: execCtx } = state;
    const proxyPort = state.proxyPort!;
    const sessionNonce = execCtx.sessionNonce!;

    const startPromise = (async (): Promise<StudioSessionDetails> => {
      const hooks: StudioAdapterHooks = {
        signal: state.abortController?.signal,
        onPhaseChange: (phase, message) => {
          if (state.stoppingPromise || state.abortController?.signal.aborted) return;
          state.phase = phase;
          state.message = message;
          this.store.updateSession(sessionId, {
            phase,
            ...(phase === 'error' && message ? { lastError: message } : {}),
          });
          this.emitStatus(state);
        },
        onLog: (entry) => {
          this.appendLog(state, entry);
        },
        onDiagnostic: (diagnostic) => {
          this.appendDiagnostic(state, diagnostic);
        },
        onClearDiagnostics: (sources) => {
          this.clearSessionDiagnosticsInternal(state, sources);
        },
      };

      try {
        const startResult = await adapter.start(execCtx, hooks);
        if (state.stoppingPromise || state.abortController?.signal.aborted) {
          throw new Error('会话在启动期间已被停止或休眠');
        }
        const upstreamPort = startResult.upstreamPort ?? startResult.previewTarget?.upstreamPort;
        if (!upstreamPort) {
          throw new Error(`适配器 "${adapter.id}" 未返回上游服务端口`);
        }

        const isStaticMode =
          adapter instanceof GenericWebAdapter && adapter.isStaticMode(sessionId);

        const proxy = new StudioPreviewProxy({
          sessionId,
          upstreamPort,
          upstreamHost: service.host || DEFAULT_LOCAL_HOST,
          proxyPort,
          proxyHost: DEFAULT_LOCAL_HOST,
          sessionNonce,
          injectBridge: resolvedConfig.preview.injectBridge !== false,
          staticReloadEnabled: isStaticMode,
          onBridgeMessage: (message) => {
            this.handleBridgeMessageInternal(state, message);
          },
          onActivity: () => {
            this.touchSession(sessionId);
          },
        });

        const bound = await proxy.start();
        if (state.stoppingPromise || state.abortController?.signal.aborted) {
          await proxy.stop();
          throw new Error('会话在代理启动期间已被停止或休眠');
        }
        state.proxy = proxy;
        state.proxyPort = bound.proxyPort;
        state.upstreamPort = upstreamPort;
        state.pid = startResult.pid ?? null;
        state.phase = 'ready';
        state.lastActiveAtMs = this.now();

        const previewTarget: PreviewTarget = {
          kind: adapter.previewKind,
          sessionId,
          serviceId: service.id,
          url: bound.proxyUrl,
          upstreamUrl: `http://${service.host || DEFAULT_LOCAL_HOST}:${upstreamPort}`,
          proxyPort: bound.proxyPort,
          upstreamPort,
          sessionNonce,
          route: resolvedConfig.preview.defaultRoute ?? '/',
          capabilities: startResult.previewTarget?.capabilities ?? {
            supportsInspector: true,
            supportsScreenshot: true,
            supportsHmr: adapter.id === 'vite-web',
            supportsViewportSwitch: true,
            supportsAnnotations: true,
          },
        };
        state.previewTarget = previewTarget;

        const updatedRow = this.store.updateSession(sessionId, {
          phase: 'ready',
          upstreamPort,
          proxyPort: bound.proxyPort,
          previewUrl: bound.proxyUrl,
          pid: state.pid,
          lastError: null,
          startedAt: nowIso,
          stoppedAt: null,
          lastActiveAt: new Date(state.lastActiveAtMs).toISOString(),
        });
        this.store.updateProject(project.id, { lastOpenedAt: nowIso });
        this.emitStatus(state);

        if (!updatedRow) {
          throw new Error(`更新运行会话状态失败：${sessionId}`);
        }

        return {
          session: updatedRow,
          status: this.buildStatusSnapshot(state),
          previewTarget,
        };
      } catch (error) {
        if (state.stoppingPromise) {
          // 已被并发淘汰或显式 stop：等待 terminateSession 完成并补清一次，防止启动中途落定的句柄残留
          await state.stoppingPromise;
          await this.cleanupSessionResources(state);
          throw error;
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        state.phase = 'error';
        state.message = errMsg;
        if (!state.diagnostics.some((d) => d.severity === 'error')) {
          this.appendDiagnostic(state, {
            id: randomUUID(),
            source: 'adapter',
            severity: 'error',
            message: errMsg,
            serviceId: state.serviceId,
            timestamp: new Date(this.now()).toISOString(),
            count: 1,
          });
        }
        this.archiveSessionData(state);
        await this.cleanupSessionResources(state);
        this.activeSessions.delete(sessionId);
        this.store.updateSession(sessionId, {
          phase: 'error',
          pid: null,
          upstreamPort: null,
          proxyPort: null,
          previewUrl: null,
          lastError: errMsg,
          stoppedAt: new Date(this.now()).toISOString(),
        });
        this.emitStatus(state);
        throw error;
      } finally {
        state.startPromise = undefined;
      }
    })();

    state.startPromise = startPromise;
    return startPromise;
  }

  /** 停止运行会话，彻底回收进程树与上游/代理双端口。 */
  async stopSession(sessionId: string): Promise<StudioSessionRecord> {
    return this.terminateSession(sessionId, 'stopped', '手动停止会话');
  }

  /**
   * 对 Studio 项目执行一次独立生产构建（不创建/占用预览会话）。
   * 构建诊断随结果返回，便于 MCP `studio_build_project` 直接展示给智能体。
   */
  async buildProject(
    studioProjectId: string,
    options: { serviceId?: string } = {},
  ): Promise<StudioBuildResult & { studioProjectId: string; serviceId: string; adapterId: string }> {
    if (this.closed) {
      throw appError('SERVICE_UNAVAILABLE', 'Studio 运行时正在关闭');
    }
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    if (!existsSync(project.workspacePath) || !statSync(project.workspacePath).isDirectory()) {
      throw appError('VALIDATION_ERROR', `工作区目录不存在：${project.workspacePath}`);
    }

    const { config } = await this.resolveRuntimeConfig(project);
    const service = this.resolveServiceConfig(config, options.serviceId);
    const adapter = this.registry.get(service.adapter);
    if (!adapter) {
      throw appError('VALIDATION_ERROR', `未注册的 Studio 适配器：${service.adapter}`);
    }
    if (typeof adapter.build !== 'function') {
      throw appError('VALIDATION_ERROR', `适配器 "${adapter.id}" 不支持生产构建`);
    }

    const rawServiceCwd = resolveWithinRoot(project.workspacePath, service.cwd);
    let serviceCwd = rawServiceCwd;
    try {
      serviceCwd = realpathSync.native(rawServiceCwd);
    } catch {
      // 保持字面路径，由适配器给出更具体的错误
    }
    const execCtx: ExecutionContext = {
      projectId: project.projectId ?? project.id,
      studioProjectId: project.id,
      sessionId: `build-${randomUUID()}`,
      serviceId: service.id,
      projectRoot: project.workspacePath,
      serviceCwd,
      worktreeId: null,
      targetDeviceId: 'local',
      config,
      service,
      preferredPort: service.port,
      sessionNonce: generateSessionNonce(),
    };

    try {
      const result = await adapter.build(execCtx);
      return {
        ...result,
        studioProjectId: project.id,
        serviceId: service.id,
        adapterId: adapter.id,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw appError('INTERNAL', `构建执行失败：${message}`);
    }
  }

  /** 空闲或并发淘汰触发休眠，释放进程树与端口。 */
  async sleepSession(sessionId: string, reason = 'idle-timeout'): Promise<StudioSessionRecord> {
    return this.terminateSession(sessionId, 'sleeping', `会话已休眠（${reason}）`);
  }

  /** 重启已有会话（先清理旧进程与代理，再以相同项目/服务重新启动）。 */
  async restartSession(sessionId: string): Promise<StudioSessionDetails> {
    const existingRow = this.store.getSession(sessionId);
    if (!existingRow) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    if (this.activeSessions.has(sessionId)) {
      await this.stopSession(sessionId);
    }
    return this.startSession(existingRow.studioProjectId, {
      serviceId: existingRow.serviceId,
      worktreeId: existingRow.worktreeId,
      targetDeviceId: existingRow.targetDeviceId,
    });
  }

  /** 按四级策略重载运行会话；传入 `changes` 时自动调用适配器 `classifyChange` 判定级别。 */
  async reloadSession(
    sessionId: string,
    input: { level?: ReloadLevel; changes?: readonly StudioFileChange[] } = {},
  ): Promise<{ session: StudioSessionRecord; status: StudioRuntimeStatus; level: ReloadLevel }> {
    const state = this.activeSessions.get(sessionId);
    if (!state || !isRuntimePhaseActive(state.phase)) {
      throw appError('CONFLICT', `会话 ${sessionId} 当前未在运行，无法重载`);
    }

    const level =
      input.level ??
      (input.changes && input.changes.length > 0
        ? state.adapter.classifyChange(input.changes, state.ctx)
        : 'L2_RELOAD');

    this.touchSession(sessionId);
    const project = this.store.getProject(state.studioProjectId);
    if (project) {
      state.ctx = {
        ...state.ctx,
        resolvedEnv: this.resolveProjectRuntimeEnv(project.workspacePath),
      };
    }
    const diagCountBefore = state.diagnostics.length;
    try {
      await state.adapter.reload(state.ctx, level);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      state.phase = 'error';
      state.message = errMsg;
      state.pid = null;
      state.upstreamPort = null;

      // 确保 reload/install 失败必定写入诊断并推送 SSE，绝不卡死在 installing/reloading
      if (state.diagnostics.length === diagCountBefore || !state.diagnostics.some((d) => d.severity === 'error')) {
        this.appendDiagnostic(state, {
          id: randomUUID(),
          source: level === 'L4_FULL_BUILD' ? 'build' : 'adapter',
          severity: 'error',
          message: `重载（${level}）失败：${errMsg}`,
          serviceId: state.serviceId,
          timestamp: new Date(this.now()).toISOString(),
          count: 1,
        });
      }

      // 释放代理与残留端口，归档诊断供诊断接口继续查询，释放并发槽位
      this.archiveSessionData(state);
      await this.cleanupSessionResources(state);
      this.activeSessions.delete(sessionId);

      const nowIso = new Date(this.now()).toISOString();
      this.store.updateSession(sessionId, {
        phase: 'error',
        pid: null,
        upstreamPort: null,
        proxyPort: null,
        previewUrl: null,
        lastError: errMsg,
        stoppedAt: nowIso,
        lastActiveAt: nowIso,
      });
      this.emitStatus(state);
      throw error;
    }

    const adapterStatus = await state.adapter.getStatus(sessionId);
    if (adapterStatus) {
      state.pid = adapterStatus.pid ?? state.pid;
      const newUpstreamPort = adapterStatus.previewTarget?.upstreamPort ?? state.upstreamPort;
      if (newUpstreamPort && state.proxy && newUpstreamPort !== state.upstreamPort) {
        state.proxy.setUpstream(newUpstreamPort, state.ctx.service.host || DEFAULT_LOCAL_HOST);
        state.upstreamPort = newUpstreamPort;
      }
      if (state.previewTarget && state.upstreamPort) {
        state.previewTarget = {
          ...state.previewTarget,
          upstreamPort: state.upstreamPort,
          upstreamUrl: `http://${state.ctx.service.host || DEFAULT_LOCAL_HOST}:${state.upstreamPort}`,
        };
      }
    }

    state.phase = 'ready';
    const updated = this.store.updateSession(sessionId, {
      phase: 'ready',
      pid: state.pid,
      upstreamPort: state.upstreamPort,
      lastActiveAt: new Date(this.now()).toISOString(),
    });
    this.emitStatus(state);

    if (!updated) throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    return {
      session: updated,
      status: this.buildStatusSnapshot(state),
      level,
    };
  }

  /**
   * 同步项目数据库配置对应的预览环境变量：仅当活跃会话的 `resolvedEnv` 真正变化时，
   * 自动执行 L2_RELOAD 让预览服务切换到最新的数据库/API 数据源。
   */
  async syncDatabaseEnvForProject(
    studioProjectId: string,
  ): Promise<{ reloadedSessionIds: string[]; skipped: boolean }> {
    const project = this.store.getProject(studioProjectId);
    if (!project) return { reloadedSessionIds: [], skipped: true };
    const nextEnv = this.resolveProjectRuntimeEnv(project.workspacePath);
    const nextSig = serializeEnvMap(nextEnv);
    const candidates = [...this.activeSessions.values()].filter(
      (s) =>
        s.studioProjectId === studioProjectId &&
        isRuntimePhaseActive(s.phase) &&
        !s.stoppingPromise,
    );
    const reloadedSessionIds: string[] = [];
    for (const session of candidates) {
      const prevSig = serializeEnvMap(session.ctx.resolvedEnv ?? {});
      if (prevSig === nextSig) continue;
      await this.reloadSession(session.sessionId, { level: 'L2_RELOAD' });
      reloadedSessionIds.push(session.sessionId);
    }
    return { reloadedSessionIds, skipped: reloadedSessionIds.length === 0 };
  }

  private resolveProjectRuntimeEnv(workspacePath: string): Record<string, string> {
    return resolveStudioDatabaseRuntimeEnv(workspacePath).env;
  }

  /** 对项目文件变更进行四级更新策略分类（不触发重启，供外部/AI 预判）。 */
  async classifyChanges(
    studioProjectId: string,
    changes: readonly StudioFileChange[],
    serviceId?: string,
  ): Promise<{ adapterId: string; level: ReloadLevel }> {
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    const { config } = await this.resolveRuntimeConfig(project);
    const service = this.resolveServiceConfig(config, serviceId);
    const adapter = this.registry.get(service.adapter) ?? this.registry.get('generic-web');
    if (!adapter) {
      throw appError('VALIDATION_ERROR', `未找到适配器：${service.adapter}`);
    }

    // 优先传入活跃会话上下文，否则构造轻量 ExecutionContext，确保静态项目正确识别为 static 模式（返回 L2_RELOAD 而非 L1_HMR）
    const active = [...this.activeSessions.values()].find(
      (s) => s.studioProjectId === studioProjectId && s.serviceId === service.id,
    );
    const classifyCtx: ExecutionContext = active?.ctx ?? {
      projectId: project.projectId ?? project.id,
      studioProjectId: project.id,
      sessionId: 'classify-preview',
      serviceId: service.id,
      projectRoot: project.workspacePath,
      serviceCwd: resolveWithinRoot(project.workspacePath, service.cwd),
      worktreeId: null,
      targetDeviceId: 'local',
      config,
      service,
    };

    return {
      adapterId: adapter.id,
      level: adapter.classifyChange(changes, classifyCtx),
    };
  }

  // ---------------------------------------------------------------------------
  // TAN-11270：AI 修改轮次基线快照 / 对比 / 一键撤销
  // ---------------------------------------------------------------------------

  private findTurnSessionState(
    turn: StudioAiTurn,
    studioProjectId: string,
  ): ActiveSessionState | undefined {
    if (turn.sessionId) {
      const byId = this.activeSessions.get(turn.sessionId);
      if (byId && byId.studioProjectId === studioProjectId) return byId;
    }
    return [...this.activeSessions.values()]
      .filter(
        (s) =>
          s.studioProjectId === studioProjectId &&
          Boolean(s.previewTarget?.url) &&
          isRuntimePhaseActive(s.phase) &&
          !s.stoppingPromise,
      )
      .sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs)[0];
  }

  /** 复用 S5 截图服务留存预览基线截图（失败不阻断本轮快照，仅记录原因）。 */
  private async captureTurnScreenshot(
    state: ActiveSessionState | undefined,
  ): Promise<{ ref?: StudioScreenshotRef; error?: string }> {
    if (!state?.previewTarget?.url || !isRuntimePhaseActive(state.phase)) {
      return { error: '预览会话未就绪，未留存修改前基线截图' };
    }
    if (!this.screenshotService) {
      return { error: '未配置截图服务，未留存修改前基线截图' };
    }
    try {
      const meta = await this.screenshotService.capturePreview({
        sessionId: state.sessionId,
        url: state.previewTarget.url,
        channel: 'playwright-headless',
        viewport: { width: 1280, height: 720 },
        ttlMs: STUDIO_SCREENSHOT_MAX_TTL_MS,
      });
      return {
        ref: {
          assetId: meta.assetId,
          sessionId: meta.sessionId,
          url: meta.url,
          width: meta.width,
          height: meta.height,
          capturedAt: meta.capturedAt,
        },
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  private publishTurnEvent(turn: StudioAiTurn, phase: 'begin' | 'finish' | 'rollback'): void {
    if (!turn.sessionId) return;
    this.publishEvent(turn.sessionId, 'studio.turn', { sessionId: turn.sessionId, phase, turn });
  }

  /** 开始一轮 AI 修改：并行留存基线截图与工作区 Git/文件快照。 */
  async beginAiTurn(
    studioProjectId: string,
    input: { sessionId?: string | null; route?: string; prompt?: string } = {},
  ): Promise<StudioAiTurn> {
    const project = this.store.getProject(studioProjectId);
    if (!project) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    let state = input.sessionId ? this.activeSessions.get(input.sessionId) : undefined;
    if (state && state.studioProjectId !== studioProjectId) state = undefined;
    state =
      state ??
      [...this.activeSessions.values()]
        .filter(
          (s) =>
            s.studioProjectId === studioProjectId &&
            Boolean(s.previewTarget?.url) &&
            isRuntimePhaseActive(s.phase) &&
            !s.stoppingPromise,
        )
        .sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs)[0];

    const capturePromise = this.captureTurnScreenshot(state);
    const turnPromise = this.rollback.beginTurn({
      studioProjectId,
      workspacePath: project.workspacePath,
      sessionId: input.sessionId ?? state?.sessionId ?? null,
      ...(input.route ? { route: input.route } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
    });
    const [capture, turn] = await Promise.all([capturePromise, turnPromise]);
    const saved = this.rollback.attachBaselineScreenshot(
      studioProjectId,
      turn.id,
      capture.ref ?? null,
      capture.error,
    );
    const result = saved ?? turn;
    this.publishTurnEvent(result, 'begin');
    return result;
  }

  /** 结束一轮 AI 修改：固定本轮结束快照并计算 AI 改动文件集。 */
  async finishAiTurn(studioProjectId: string, turnId?: string): Promise<StudioAiTurn> {
    const turn = await this.rollback.finishTurn(studioProjectId, turnId);
    this.publishTurnEvent(turn, 'finish');
    if (turn.changes.length > 0) {
      const state = this.findTurnSessionState(turn, studioProjectId);
      if (state) {
        state.lastHmrDurationMs = state.lastHmrDurationMs ?? null;
        this.emitStatus(state);
      }
    }
    return turn;
  }

  /** 本轮 AI 改动文件列表（含用户修改前已有的未提交文件标记）。 */
  getAiTurnChanges(studioProjectId: string, turnId?: string): StudioTurnChanges {
    if (!this.store.getProject(studioProjectId)) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    return this.rollback.getChanges(studioProjectId, turnId);
  }

  /** 单文件 Unified Diff。 */
  async getAiTurnDiff(
    studioProjectId: string,
    relativePath: string,
    turnId?: string,
  ): Promise<StudioFileDiff> {
    if (!this.store.getProject(studioProjectId)) {
      throw appError('NOT_FOUND', `Studio 项目不存在：${studioProjectId}`);
    }
    return this.rollback.getDiff(studioProjectId, relativePath, turnId);
  }

  /** 一键撤销本轮 AI 修改（保留用户手工改动；冲突文件明确报告且不覆盖）。 */
  async rollbackAiTurn(
    studioProjectId: string,
    turnId?: string,
  ): Promise<StudioRollbackResult> {
    const result = await this.rollback.rollbackTurn(studioProjectId, turnId ? { turnId } : {});
    this.publishTurnEvent(result.turn, 'rollback');
    return result;
  }

  // ---------------------------------------------------------------------------
  // TAN-11270：Web 构建（vite build）、产物摘要与 vite preview
  // ---------------------------------------------------------------------------

  private requireActiveState(sessionId: string, action: string): ActiveSessionState {
    const state = this.activeSessions.get(sessionId);
    if (!state || state.stoppingPromise || !isRuntimePhaseActive(state.phase)) {
      throw appError('CONFLICT', `会话 ${sessionId} 当前未在运行，无法${action}`);
    }
    return state;
  }

  private copyBuildState(build: StudioBuildState): StudioBuildState {
    return {
      ...build,
      logs: [...build.logs],
      ...(build.result ? { result: { ...build.result, logs: [...build.result.logs] } } : {}),
    };
  }

  private rememberBuildState(state: StudioBuildState): void {
    this.buildStates.delete(state.sessionId);
    this.buildStates.set(state.sessionId, state);
    while (this.buildStates.size > 60) {
      const oldest = this.buildStates.keys().next().value;
      if (oldest === undefined) break;
      this.buildStates.delete(oldest);
    }
  }

  /**
   * 调用适配器 `build()` 执行 `vite build`：
   * - 构建日志通过 SSE `studio.build.log` 逐行推送；
   * - 构建状态/结果通过 `studio.build.status` 推送并在 `getBuildState` 可查；
   * - 构建失败不会停止开发预览进程，结果中带结构化诊断（文件/行/列）。
   */
  async buildSession(sessionId: string): Promise<StudioBuildResult> {
    const state = this.requireActiveState(sessionId, '执行构建');
    const adapter = state.adapter;
    if (!adapter.build) {
      throw appError('VALIDATION_ERROR', `适配器 "${adapter.id}" 不支持构建`);
    }
    if (this.buildPromises.has(sessionId)) {
      throw appError('CONFLICT', '当前会话已有一个构建正在进行，请等待完成');
    }

    const startedAtMs = this.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const build: StudioBuildState = { sessionId, status: 'building', startedAt, logs: [] };
    this.rememberBuildState(build);
    // 清掉上一轮构建诊断，避免旧的报错残留
    this.clearSessionDiagnosticsInternal(state, ['build']);
    const previousPhase = state.phase;
    state.phase = 'building';
    state.message = '正在执行 vite build…';
    this.emitStatus(state);
    this.publishEvent(sessionId, 'studio.build.status', {
      sessionId,
      build: this.copyBuildState(build),
    });

    const hooks: StudioAdapterHooks = {
      signal: state.abortController?.signal,
      onLog: (entry) => {
        build.logs.push(entry);
        if (build.logs.length > 1500) build.logs.shift();
        this.publishEvent(sessionId, 'studio.build.log', { sessionId, entry });
      },
      onDiagnostic: (diagnostic) => {
        this.appendDiagnostic(state, diagnostic);
      },
      onClearDiagnostics: (sources) => {
        this.clearSessionDiagnosticsInternal(state, sources);
      },
    };

    const run = (async (): Promise<StudioBuildResult> => {
      let result: StudioBuildResult;
      try {
        result = await adapter.build!(state.ctx, hooks);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          ok: false,
          durationMs: Math.max(0, this.now() - startedAtMs),
          artifacts: [],
          diagnostics: [
            {
              id: randomUUID(),
              source: 'build',
              severity: 'error',
              message: `构建执行失败：${message}`,
              serviceId: state.serviceId,
              timestamp: new Date(this.now()).toISOString(),
              count: 1,
            },
          ],
          logs: build.logs.map((entry) => entry.line),
        };
      }
      // 部分自定义适配器可能只返回 diagnostics 而不走 hooks，这里补齐且避免重复计数
      for (const diagnostic of result.diagnostics) {
        if (!state.diagnostics.some((item) => diagnosticDedupeKey(item) === diagnosticDedupeKey(diagnostic))) {
          this.appendDiagnostic(state, diagnostic);
        }
      }
      if (!result.ok && !state.diagnostics.some((item) => item.source === 'build' && item.severity === 'error')) {
        this.appendDiagnostic(state, {
          id: randomUUID(),
          source: 'build',
          severity: 'error',
          message: `构建失败（耗时 ${result.durationMs}ms），请查看构建日志定位报错`,
          serviceId: state.serviceId,
          timestamp: new Date(this.now()).toISOString(),
          count: 1,
        });
      }
      build.status = result.ok ? 'success' : 'error';
      build.finishedAt = new Date(this.now()).toISOString();
      build.durationMs = result.durationMs;
      build.result = result;
      if (!result.ok) {
        const tail = build.logs.slice(-3).map((entry) => entry.line).join(' | ');
        build.error = tail || '构建失败，请查看构建日志';
      }
      if (!state.stoppingPromise && this.activeSessions.get(sessionId) === state) {
        state.phase = previousPhase === 'building' ? 'ready' : previousPhase;
        state.message = undefined;
        this.emitStatus(state);
      }
      this.publishEvent(sessionId, 'studio.build.status', {
        sessionId,
        build: this.copyBuildState(build),
      });
      return result;
    })();

    this.buildPromises.set(sessionId, run);
    try {
      return await run;
    } finally {
      this.buildPromises.delete(sessionId);
    }
  }

  /** 最近一次构建状态（含日志/产物摘要）；不存在返回 null。 */
  getBuildState(sessionId: string): StudioBuildState | null {
    if (!this.store.getSession(sessionId)) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const build = this.buildStates.get(sessionId);
    return build ? this.copyBuildState(build) : null;
  }

  /** 读取现存产物预览信息。 */
  getArtifactPreview(sessionId: string): StudioArtifactPreview | null {
    return this.artifactPreviews.get(sessionId) ?? null;
  }

  /** 启动产物预览（`vite preview`），直接复用构建产出的 dist。 */
  async startArtifactPreview(sessionId: string): Promise<StudioArtifactPreview> {
    const state = this.requireActiveState(sessionId, '启动产物预览');
    const existing = this.artifactPreviews.get(sessionId);
    if (existing) return { ...existing };
    const build = this.buildStates.get(sessionId);
    const outputDir = build?.result?.ok ? build.result.outputDir : undefined;
    if (!outputDir) {
      throw appError('CONFLICT', '尚无成功构建产物，请先执行「构建」再启动产物预览');
    }
    const adapter = state.adapter;
    if (!adapter.startBuildPreview) {
      throw appError('VALIDATION_ERROR', `适配器 "${adapter.id}" 不支持产物预览`);
    }
    const outputDirAbs = resolveWithinRoot(state.ctx.projectRoot, outputDir);
    if (!existsSync(outputDirAbs) || !statSync(outputDirAbs).isDirectory()) {
      throw appError('NOT_FOUND', `构建产物目录不存在：${outputDir}`);
    }
    const port = await this.ports.allocate({ host: DEFAULT_LOCAL_HOST });
    try {
      const started = await adapter.startBuildPreview(
        state.ctx,
        { outputDir: outputDirAbs, port, host: DEFAULT_LOCAL_HOST },
        { signal: state.abortController?.signal },
      );
      const preview: StudioArtifactPreview = {
        sessionId,
        url: started.url ?? `http://${DEFAULT_LOCAL_HOST}:${port}`,
        port,
        pid: started.pid ?? null,
        outputDir,
        startedAt: new Date(this.now()).toISOString(),
      };
      this.artifactPreviews.set(sessionId, preview);
      this.publishEvent(sessionId, 'studio.build.preview', { sessionId, preview });
      return { ...preview };
    } catch (error) {
      this.ports.release(port);
      throw error;
    }
  }

  /** 停止产物预览并释放其端口与进程树。 */
  async stopArtifactPreview(sessionId: string): Promise<void> {
    const existing = this.artifactPreviews.get(sessionId);
    if (!existing) return;
    this.artifactPreviews.delete(sessionId);
    const state = this.activeSessions.get(sessionId);
    try {
      await state?.adapter.stopBuildPreview?.(state.ctx);
    } catch {
      // 清理阶段忽略异常，但仍释放端口
    }
    this.ports.release(existing.port);
    if (state) {
      this.publishEvent(sessionId, 'studio.build.preview', { sessionId, preview: null });
    }
  }

  /** 调用系统文件管理器打开产物目录（仅打开已验证位于工作区内的构建产物目录）。 */
  revealArtifacts(sessionId: string): { ok: true; outputDir: string } {
    const state = this.requireActiveState(sessionId, '打开产物目录');
    const build = this.buildStates.get(sessionId);
    const outputDir = build?.result?.ok ? build.result.outputDir : undefined;
    if (!outputDir) {
      throw appError('CONFLICT', '尚无成功构建产物，请先执行「构建」');
    }
    const abs = resolveWithinRoot(state.ctx.projectRoot, outputDir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw appError('NOT_FOUND', `构建产物目录不存在：${outputDir}`);
    }
    const opener =
      process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    try {
      const child = spawn(opener, [abs], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
    } catch (error) {
      throw appError(
        'SERVICE_UNAVAILABLE',
        `无法打开产物目录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { ok: true, outputDir };
  }

  /** 刷新会话活跃时间戳，延长空闲休眠倒计时。 */
  touchSession(sessionId: string): void {
    const nowMs = this.now();
    const state = this.activeSessions.get(sessionId);
    if (state) {
      state.lastActiveAtMs = nowMs;
    }
    this.store.touchSession(sessionId, new Date(nowMs).toISOString());
  }

  getSessionDetails(sessionId: string): StudioSessionDetails {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const active = this.activeSessions.get(sessionId);
    if (active) {
      return {
        session: row,
        status: this.buildStatusSnapshot(active),
        previewTarget: active.previewTarget,
      };
    }
    const archived = this.archivedDiagnostics.get(row.id) ?? [];
    return {
      session: row,
      status: {
        sessionId: row.id,
        serviceId: row.serviceId,
        phase: row.phase,
        previewTarget: null,
        pid: row.pid,
        startedAt: row.startedAt,
        lastActiveAt: row.lastActiveAt,
        errorCount: archived.filter((d) => d.severity === 'error').length,
        warningCount: archived.filter((d) => d.severity === 'warning').length,
        ...(row.lastError ? { message: row.lastError } : {}),
      },
      previewTarget: null,
    };
  }

  listSessions(filter: {
    studioProjectId?: string;
    activeOnly?: boolean;
    limit?: number;
  } = {}): StudioSessionDetails[] {
    const rows = this.store.listSessions({
      studioProjectId: filter.studioProjectId,
      ...(filter.activeOnly
        ? { phases: ['preparing', 'installing', 'starting', 'ready', 'reloading', 'building'] }
        : {}),
      limit: filter.limit,
    });
    return rows.map((row) => {
      const active = this.activeSessions.get(row.id);
      if (active) {
        return {
          session: row,
          status: this.buildStatusSnapshot(active),
          previewTarget: active.previewTarget,
        };
      }
      const archived = this.archivedDiagnostics.get(row.id) ?? [];
      return {
        session: row,
        status: {
          sessionId: row.id,
          serviceId: row.serviceId,
          phase: row.phase,
          previewTarget: null,
          pid: row.pid,
          startedAt: row.startedAt,
          lastActiveAt: row.lastActiveAt,
          errorCount: archived.filter((d) => d.severity === 'error').length,
          warningCount: archived.filter((d) => d.severity === 'warning').length,
          ...(row.lastError ? { message: row.lastError } : {}),
        },
        previewTarget: null,
      };
    });
  }

  /** 查询会话聚合诊断（包含编译期 TS/Vite 报错与浏览器运行期/控制台/网络报错）。 */
  getDiagnostics(
    sessionId: string,
    filter: {
      severity?: StudioDiagnostic['severity'];
      source?: StudioDiagnostic['source'];
    } = {},
  ): {
    sessionId: string;
    items: StudioDiagnostic[];
    errorCount: number;
    warningCount: number;
  } {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const state = this.activeSessions.get(sessionId);
    const all = state ? [...state.diagnostics] : [...(this.archivedDiagnostics.get(sessionId) ?? [])];
    const items = all.filter((d) => {
      if (filter.severity && d.severity !== filter.severity) return false;
      if (filter.source && d.source !== filter.source) return false;
      return true;
    });
    return {
      sessionId,
      items,
      errorCount: all.filter((d) => d.severity === 'error').length,
      warningCount: all.filter((d) => d.severity === 'warning').length,
    };
  }

  /** 清空指定来源或全部诊断。 */
  clearDiagnostics(sessionId: string, sources?: readonly StudioDiagnostic['source'][]): void {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const state = this.activeSessions.get(sessionId);
    if (state) {
      this.clearSessionDiagnosticsInternal(state, sources);
    } else if (this.archivedDiagnostics.has(sessionId)) {
      if (!sources || sources.length === 0) {
        this.archivedDiagnostics.delete(sessionId);
      } else {
        const set = new Set(sources);
        const kept = (this.archivedDiagnostics.get(sessionId) ?? []).filter((d) => !set.has(d.source));
        this.archivedDiagnostics.set(sessionId, kept);
      }
    }
  }

  /** 接收并校验来自壳内 iframe 或代理上报的 Bridge 事件，自动写入诊断与 SSE。 */
  ingestBridgeMessage(sessionId: string, rawMessage: unknown): StudioPreviewToHostMessage {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const parsed = parsePreviewToHostMessage(rawMessage, row.sessionNonce);
    if (!parsed.ok) {
      throw appError(
        parsed.reason === 'nonce_mismatch' ? 'FORBIDDEN' : 'VALIDATION_ERROR',
        parsed.error,
      );
    }
    const state = this.activeSessions.get(sessionId);
    if (state) {
      this.handleBridgeMessageInternal(state, parsed.message);
    }
    return parsed.message;
  }

  /** 获取会话最近运行日志（stdout/stderr/system）。 */
  getLogs(sessionId: string, limit = 200): StudioAdapterLogEntry[] {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }
    const state = this.activeSessions.get(sessionId);
    const logs = state ? state.logs : (this.archivedLogs.get(sessionId) ?? []);
    if (logs.length === 0) return [];
    const capped = Math.max(1, Math.min(this.maxLogEntries, limit));
    return logs.slice(-capped);
  }

  /** 订阅单会话实时 SSE（自动推送初始快照，随后推送状态、日志、诊断和 Bridge 事件）。 */
  attachSessionSse(sessionId: string, reply: FastifyReply, lastEventId = 0): () => void {
    const details = this.getSessionDetails(sessionId);
    const hub = this.getOrCreateSessionHub(sessionId);
    reply.hijack();
    const cleanup = hub.attach(reply, lastEventId);

    // 首次连接（未带 Last-Event-ID 重放）时写入当前状态与诊断快照
    if (lastEventId <= 0 && !reply.raw.writableEnded) {
      const diag = this.getDiagnostics(sessionId);
      const snapshot = {
        sessionId,
        status: details.status,
        diagnostics: diag.items,
        logs: this.getLogs(sessionId, 50),
      };
      reply.raw.write(`event: studio.snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    }
    return cleanup;
  }

  /** 订阅全局 Studio SSE 事件流。 */
  attachGlobalSse(reply: FastifyReply, lastEventId = 0): () => void {
    reply.hijack();
    return this.globalHub.attach(reply, lastEventId);
  }

  /** 执行一次空闲超时扫描，自动休眠超时会话（也可在测试中显式触发）。 */
  async sweepIdleSessions(): Promise<string[]> {
    const nowMs = this.now();
    const expired: string[] = [];
    for (const state of this.activeSessions.values()) {
      if (state.stoppingPromise) continue;
      if (!isRuntimePhaseActive(state.phase)) continue;
      if (nowMs - state.lastActiveAtMs >= state.idleTimeoutMs) {
        expired.push(state.sessionId);
      }
    }
    for (const sessionId of expired) {
      await this.sleepSession(sessionId, 'idle-timeout');
    }
    return expired;
  }

  /** 当前活跃会话数量。 */
  activeSessionCount(): number {
    return this.activeSessions.size;
  }

  /** 停机关闭：停止空闲定时器、终止全部预览代理与子进程树。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
    }
    const ids = [...this.activeSessions.keys()];
    await Promise.allSettled(ids.map((id) => this.stopSession(id)));
    await this.processTracker.killAll();
    this.processTracker.dispose();
    this.sessionHubs.clear();
    if (this.ephemeralTurnStateDir) {
      try {
        rmSync(this.rollback.stateDir, { recursive: true, force: true });
      } catch {
        // 忽略临时目录清理异常
      }
    }
  }

  private async withAdmissionLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.admissionChain;
    let release!: () => void;
    this.admissionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private archiveSessionData(state: ActiveSessionState): void {
    this.archivedDiagnostics.set(state.sessionId, [...state.diagnostics]);
    this.archivedLogs.set(state.sessionId, [...state.logs]);
    // 防止内存无限增长，仅保留最近 50 个已结束会话的诊断/日志快照
    if (this.archivedDiagnostics.size > 50) {
      const oldestKey = this.archivedDiagnostics.keys().next().value;
      if (oldestKey) {
        this.archivedDiagnostics.delete(oldestKey);
        this.archivedLogs.delete(oldestKey);
      }
    }
  }

  private async enforceConcurrencyLimit(): Promise<void> {
    while (this.activeSessions.size >= this.maxConcurrentSessions) {
      if (this.capacityPolicy === 'reject') {
        throw appError(
          'CONFLICT',
          `已达到同时运行预览会话并发上限（${this.maxConcurrentSessions} 路），请先停止其他预览`,
        );
      }
      // 淘汰最久未活跃的会话并自动休眠
      let oldest: ActiveSessionState | null = null;
      for (const candidate of this.activeSessions.values()) {
        if (candidate.stoppingPromise) continue;
        if (!oldest || candidate.lastActiveAtMs < oldest.lastActiveAtMs) {
          oldest = candidate;
        }
      }
      if (!oldest) break;
      await this.sleepSession(oldest.sessionId, 'capacity-eviction');
    }
  }

  private async terminateSession(
    sessionId: string,
    targetPhase: 'stopped' | 'sleeping',
    reason: string,
  ): Promise<StudioSessionRecord> {
    const row = this.store.getSession(sessionId);
    if (!row) {
      throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    }

    const state = this.activeSessions.get(sessionId);
    if (state) {
      if (state.stoppingPromise) {
        await state.stoppingPromise;
      } else {
        state.stoppingPromise = (async () => {
          state.abortController?.abort();
          state.phase = 'stopping';
          state.message = reason;
          this.store.updateSession(sessionId, { phase: 'stopping' });
          this.emitStatus(state);

          this.archiveSessionData(state);
          await this.cleanupSessionResources(state);

          state.phase = targetPhase;
          state.previewTarget = null;
          state.pid = null;
          state.upstreamPort = null;
          state.proxyPort = null;
          state.message = reason;
          this.activeSessions.delete(sessionId);

          const nowIso = new Date(this.now()).toISOString();
          this.store.updateSession(sessionId, {
            phase: targetPhase,
            pid: null,
            upstreamPort: null,
            proxyPort: null,
            previewUrl: null,
            stoppedAt: nowIso,
          });
          this.emitStatus(state);
        })();
        await state.stoppingPromise;
      }
    } else if (isRuntimePhaseActive(row.phase)) {
      const nowIso = new Date(this.now()).toISOString();
      this.store.updateSession(sessionId, {
        phase: targetPhase,
        pid: null,
        upstreamPort: null,
        proxyPort: null,
        previewUrl: null,
        stoppedAt: nowIso,
      });
    }

    const latest = this.store.getSession(sessionId);
    if (!latest) throw appError('NOT_FOUND', `Studio 会话不存在：${sessionId}`);
    return latest;
  }

  private async cleanupSessionResources(state: ActiveSessionState): Promise<void> {
    try {
      await this.stopArtifactPreview(state.sessionId);
    } catch {
      // 忽略产物预览清理异常
    }
    if (state.proxy) {
      const proxy = state.proxy;
      state.proxy = null;
      try {
        await proxy.stop();
      } catch {
        // 忽略关闭期异常
      }
    }
    if (state.proxyPort) {
      this.ports.release(state.proxyPort);
      state.proxyPort = null;
    }
    try {
      await state.adapter.stop(state.ctx);
    } catch {
      // 适配器停止失败时仍继续清理
    }
    if (state.upstreamPort) {
      this.ports.release(state.upstreamPort);
      state.upstreamPort = null;
    }
    if (state.pid) {
      this.processTracker.untrack(state.pid);
      state.pid = null;
    }
  }

  private async resolveRuntimeConfig(project: StudioProjectRecord): Promise<{
    config: StudioProjectConfig;
    hasDiskConfig: boolean;
  }> {
    const disk = readStudioProjectConfigFromDisk(project.workspacePath);
    if (disk.config) {
      if (disk.configHash !== project.configHash) {
        this.store.updateProject(project.id, {
          configSummary: summarizeStudioProjectConfig(disk.config),
          configHash: disk.configHash,
          projectType: disk.config.project.type,
          previewKind: disk.config.preview.kind,
          adapterId: disk.config.services[0]?.adapter ?? project.adapterId,
        });
      }
      return { config: disk.config, hasDiskConfig: true };
    }

    const detected = await detectProjectAdapter(this.registry, project.workspacePath);
    const adapterId = project.adapterId || detected?.adapter.id || 'generic-web';
    const suggested = detected?.detection.suggestedService;

    const config = createDefaultStudioProjectConfig({
      name: project.name,
      ...(project.slug ? { slug: project.slug } : {}),
      type: project.projectType,
      adapter: adapterId,
      packageManager: suggested?.packageManager ?? 'pnpm',
      ...(suggested?.commands?.dev ? { devCommand: suggested.commands.dev } : {}),
      ...(suggested?.commands?.build ? { buildCommand: suggested.commands.build } : {}),
      previewKind: project.previewKind,
      ...(project.projectId ? { daxeProjectId: project.projectId } : {}),
    });
    if (suggested?.role && config.services[0]) {
      config.services[0] = { ...config.services[0], role: suggested.role };
    }

    return {
      config,
      hasDiskConfig: false,
    };
  }

  private resolveServiceConfig(
    config: StudioProjectConfig,
    requestedServiceId?: string,
  ): StudioServiceConfig {
    const targetId = requestedServiceId ?? config.preview.defaultServiceId ?? config.services[0]?.id;
    const found = config.services.find((s) => s.id === targetId) ?? config.services[0];
    if (!found) {
      throw appError('VALIDATION_ERROR', '项目配置未定义任何可启动服务');
    }
    return found;
  }

  private handleStaticFileChanged(sessionId: string, changedFile: string): void {
    const state = this.activeSessions.get(sessionId);
    if (!state || state.stoppingPromise) return;
    state.lastActiveAtMs = this.now();
    state.proxy?.notifyStaticReload(changedFile);
    this.publishEvent(sessionId, 'studio.bridge', {
      sessionId,
      type: 'hmr:update',
      payload: {
        status: 'full-reload',
        modules: [changedFile],
      },
    });
  }

  private handleBridgeMessageInternal(
    state: ActiveSessionState,
    message: StudioPreviewToHostMessage,
  ): void {
    state.lastActiveAtMs = this.now();
    this.store.touchSession(state.sessionId, new Date(state.lastActiveAtMs).toISOString());

    this.publishEvent(state.sessionId, 'studio.bridge', {
      sessionId: state.sessionId,
      type: message.type,
      payload: message.payload,
    });

    if (message.type === 'bridge:ready' || message.type === 'nav:changed') {
      if (state.previewTarget) {
        state.previewTarget = {
          ...state.previewTarget,
          route: message.payload.route,
          ...(message.payload.title ? { title: message.payload.title } : {}),
        };
      }
      this.emitStatus(state);
      return;
    }

    if (message.type === 'hmr:update') {
      if (typeof message.payload.durationMs === 'number') {
        state.lastHmrDurationMs = Math.round(message.payload.durationMs);
      }
      if (
        message.payload.status === 'updated' ||
        message.payload.status === 'full-reload'
      ) {
        // 一次成功的 HMR/整页重载代表旧模块的编译、运行期、控制台与网络报错已失效；
        // 若新页面仍出错，桥接脚本会再次上报，避免“已修复但错误数永远不清零”。
        this.clearSessionDiagnosticsInternal(state, [
          'compiler',
          'typescript',
          'bundler',
          'runtime',
          'console',
          'network',
        ]);
      } else if (message.payload.status === 'error' && message.payload.errorMessage) {
        this.appendDiagnostic(state, {
          id: randomUUID(),
          source: 'compiler',
          severity: 'error',
          message: message.payload.errorMessage,
          serviceId: state.serviceId,
          timestamp: new Date(this.now()).toISOString(),
          count: 1,
        });
      }
      this.emitStatus(state);
      return;
    }

    if (message.type === 'runtime:error') {
      const diag = message.payload.diagnostic;
      this.appendDiagnostic(state, {
        ...diag,
        id: diag.id ?? randomUUID(),
        serviceId: diag.serviceId ?? state.serviceId,
      });
      return;
    }

    if (message.type === 'console:error') {
      this.appendDiagnostic(state, {
        id: randomUUID(),
        source: 'console',
        severity: message.payload.level === 'warn' ? 'warning' : 'error',
        message: message.payload.message,
        ...(message.payload.stack ? { stack: message.payload.stack } : {}),
        serviceId: state.serviceId,
        timestamp: message.payload.timestamp,
        count: 1,
      });
      return;
    }

    if (message.type === 'network:error') {
      this.appendDiagnostic(state, {
        id: randomUUID(),
        source: 'network',
        severity: 'error',
        message: `${message.payload.method} ${message.payload.url} — ${message.payload.message}`,
        url: message.payload.url,
        method: message.payload.method,
        ...(message.payload.status && message.payload.status >= 100
          ? { httpStatus: message.payload.status }
          : {}),
        serviceId: state.serviceId,
        timestamp: message.payload.timestamp,
        count: 1,
      });
    }
  }

  private appendLog(state: ActiveSessionState, entry: StudioAdapterLogEntry): void {
    state.logs.push(entry);
    if (state.logs.length > this.maxLogEntries) {
      state.logs.shift();
    }
    this.publishEvent(state.sessionId, 'studio.log', {
      sessionId: state.sessionId,
      entry,
    });
  }

  private appendDiagnostic(state: ActiveSessionState, diagnostic: StudioDiagnostic): void {
    const key = diagnosticDedupeKey(diagnostic);
    const existing = state.diagnostics.find((item) => diagnosticDedupeKey(item) === key);
    let saved: StudioDiagnostic;
    if (existing) {
      existing.count += 1;
      existing.timestamp = diagnostic.timestamp;
      if (diagnostic.stack && !existing.stack) existing.stack = diagnostic.stack;
      saved = existing;
    } else {
      saved = { ...diagnostic, id: diagnostic.id || randomUUID() };
      state.diagnostics.push(saved);
      if (state.diagnostics.length > this.maxDiagnostics) {
        state.diagnostics.shift();
      }
    }

    this.publishEvent(state.sessionId, 'studio.diagnostic', {
      sessionId: state.sessionId,
      diagnostic: saved,
      errorCount: state.diagnostics.filter((d) => d.severity === 'error').length,
      warningCount: state.diagnostics.filter((d) => d.severity === 'warning').length,
    });
  }

  private clearSessionDiagnosticsInternal(
    state: ActiveSessionState,
    sources?: readonly StudioDiagnostic['source'][],
  ): void {
    if (!sources || sources.length === 0) {
      if (state.diagnostics.length === 0) return;
      state.diagnostics = [];
    } else {
      const sourceSet = new Set(sources);
      const before = state.diagnostics.length;
      state.diagnostics = state.diagnostics.filter((d) => !sourceSet.has(d.source));
      if (state.diagnostics.length === before) return;
    }
    this.publishEvent(state.sessionId, 'studio.diagnostics.cleared', {
      sessionId: state.sessionId,
      sources: sources ?? null,
    });
  }

  private listActiveStatusesForProject(studioProjectId: string): StudioRuntimeStatus[] {
    return [...this.activeSessions.values()]
      .filter((s) => s.studioProjectId === studioProjectId)
      .map((s) => this.buildStatusSnapshot(s));
  }

  private buildStatusSnapshot(state: ActiveSessionState): StudioRuntimeStatus {
    return {
      sessionId: state.sessionId,
      serviceId: state.serviceId,
      phase: state.phase,
      previewTarget: state.previewTarget,
      pid: state.pid,
      startedAt: state.startedAt,
      lastActiveAt: new Date(state.lastActiveAtMs).toISOString(),
      lastHmrDurationMs: state.lastHmrDurationMs,
      errorCount: state.diagnostics.filter((d) => d.severity === 'error').length,
      warningCount: state.diagnostics.filter((d) => d.severity === 'warning').length,
      ...(state.message ? { message: state.message } : {}),
    };
  }

  private getOrCreateSessionHub(sessionId: string): SseHub {
    let hub = this.sessionHubs.get(sessionId);
    if (!hub) {
      hub = new SseHub(250, 15_000);
      this.sessionHubs.set(sessionId, hub);
    }
    return hub;
  }

  private emitStatus(state: ActiveSessionState): void {
    this.publishEvent(state.sessionId, 'studio.status', {
      sessionId: state.sessionId,
      studioProjectId: state.studioProjectId,
      status: this.buildStatusSnapshot(state),
    });
  }

  private publishEvent(sessionId: string, event: string, payload: unknown): void {
    const data = JSON.stringify(payload);
    this.getOrCreateSessionHub(sessionId).publish(data, event);
    this.globalHub.publish(data, event);
  }
}
