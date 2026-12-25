import { desktopExecution, registerMobileExecution } from './modules/automation-patrol/mobile-execution.ts';
import { listMyDevices } from './modules/agents/my-devices.ts';
import { desktopRows } from './modules/automation-patrol/desktop-overview.ts';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { loadConfig, type AppConfig } from './config.ts';
import { closeDatabase, openDatabase, resolveDbPath, type DbHandle } from './db/client.ts';
import { migrateDatabase } from './db/migrate.ts';
import {
  createDatabaseMaintenanceScheduler,
  resolveDatabaseMaintenanceSettings,
  type DatabaseMaintenanceScheduler,
} from './db/maintenance.ts';
import { registerAuth } from './http/auth.ts';
import { securityHeaders, verifyRequestOrigin } from './lib/security.ts';
import { AppError, appError, registerErrorHandling } from './http/errors.ts';
import { registerHealthRoutes } from './http/health.ts';
import { registerObservability, type ObservabilityOptions } from './http/observability.ts';
import { registerStaticWeb } from './http/static-web.ts';
import { registerKbRoutes } from './modules/kb/routes.ts';
import { registerDevSourceUpdateRoutes } from './modules/dev-update/routes.ts';
import { registerSearchRoutes } from './modules/search/routes.ts';
import { registerViewRoutes } from './modules/views/routes.ts';
import { PolicyService } from './modules/policy/service.ts';
import { registerPolicyRoutes } from './modules/policy/routes.ts';
import { demoStatus, resetDemo, seedDemo } from './scripts/demo.ts';
import { SseHub } from './lib/sse.ts';
import { registerProviderRoutes } from './modules/providers/routes.ts';
import { registerAgentRoutes } from './modules/agents/routes.ts';
import { collectLanOrigins } from './modules/agents/remote-endpoints.ts';
import { registerAccountRelayRoutes } from './modules/agents/account-relay-routes.ts';
import { registerMemoryRelayRoutes, syncLocalMemoryRelaysOnce } from './modules/agent-memory/relay-routes.ts';
import { registerAgentStatusRoutes } from './modules/agents/heartbeat.ts';
import { registerCommentRoutes } from './modules/comments/routes.ts';
import { registerNotificationRoutes } from './modules/notifications/routes.ts';
import { registerMcpControlRoutes } from './modules/mcp-control/routes.ts';
import { registerMcpPolicyRoutes } from './modules/mcp-policy/routes.ts';
import { registerLocalMcpRoutes } from './modules/local-mcp/routes.ts';
import { McpDelegation } from './modules/local-mcp/delegation.ts';
import { DAXE_DELEGATION_GUIDE } from '@daex/core/mcp-guide';
import { McpAuthService, MCP_TOOL_POLICIES, PERSONAL_MODE_TOOLS, type McpIdentity } from './modules/mcp-auth/service.ts';
import { registerMcpAuthRoutes } from './modules/mcp-auth/routes.ts';
import { registerMcpConnectRoutes } from './modules/mcp-connect/routes.ts';
import { writeMcpAudit } from './modules/mcp-auth/audit.ts';
import { registerChatRoutes } from './modules/chat/routes.ts';
import { registerNativeChatRoutes } from './modules/chat/native-routes.ts';
import { registerCloudChatRoutes } from './modules/chat/cloud-routes.ts';
import type { ChatEventBus } from './modules/chat/cloud-events.ts';
import type { CloudChatStreamOptions } from './modules/chat/cloud-stream.ts';
import { allDeviceAgentIds, visibleAgentIds } from './modules/agents/visibility.ts';
import { WorkBuddyLogin } from './modules/chat/workbuddy-cli-login.ts';
import { nativeChatProvider, safeEnv, type AgentRecord } from './modules/chat/native-sessions.ts';
import { registerSyncRoutes } from './modules/sync/routes.ts';
import { findIdMapByCloud } from './modules/sync/id-map.ts';
import { registerAutoSyncRoutes } from './modules/sync/worker-routes.ts';
import { AutoSyncWorker } from './modules/sync/worker.ts';
import { actorIdFromRequest, guardTeam, guardWrite, registerAuthzRoutes } from './modules/authz/routes.ts';
import { authorize, authorizeTeam, resolveRole } from './modules/authz/policy.ts';
import { can } from './modules/teams/roles.ts';
import { installAclHook, membershipTeams } from './modules/authz/middleware.ts';
import { CycleService } from './modules/cycles/service.ts';
import { registerCycleRoutes } from './modules/cycles/routes.ts';
import { writeAudit } from './lib/audit.ts';
import { registerAuthRoutes } from './modules/auth/routes.ts';
import {
  CloudTokenManager,
  type CloudSessionBridge,
} from './modules/auth/cloud-session.ts';
import { registerAdminUserRoutes } from './modules/admin/users.ts';
import { registerForumRoutes } from './modules/forum/routes.ts';
import { registerTeamRoutes } from './modules/teams/routes.ts';
import { registerTeamResourceRoutes, TeamResourceService } from './modules/teams/resources.ts';
import {
  DEFAULT_TEAM_ID,
  TeamError,
  TeamsService,
} from './modules/teams/service.ts';
import { TeamHierarchyService } from './modules/teams/hierarchy.ts';
import type { Mailer } from './modules/auth/mailer.ts';
import websocket from '@fastify/websocket';
import { DeviceService, scopeForOwner } from './modules/devices/service.ts';
import { TunnelRegistry, TunnelTicketStore, registerDeviceTunnelRoutes } from './modules/devices/tunnel.ts';
import { registerDeviceRoutes } from './modules/devices/routes.ts';
import { registerDeviceAgentRoutes } from './modules/devices/agents.ts';
import {
  resolveRequestDevice,
  type DeviceAccessDeps,
} from './modules/devices/connection-access.ts';
import { resolveAuthSecrets } from './modules/auth/config.ts';
import { AuthError, AuthService } from './modules/auth/service.ts';
import { createMailer } from './modules/auth/mailer.ts';
import { McpPolicyService } from './modules/mcp-policy/service.ts';
import { McpControlStore } from './modules/mcp-control/store.ts';
import { AgentStatusService } from './modules/agents/status.ts';
import { AgentCapabilityChecks } from './modules/agents/capability-checks.ts';
import { registerUsageRoutes } from './modules/usage/routes.ts';
import { UsageService } from './modules/usage/service.ts';
import { registerRunRoutes } from './modules/runs/routes.ts';
import type { RunExecutor } from './modules/runs/service.ts';
import { RunService } from './modules/runs/service.ts';
import { AgentConnectionService } from './modules/agent-connections/service.ts';
import { registerAgentConnectionRoutes } from './modules/agent-connections/routes.ts';
import {
  McpPatrolService,
  emptyMcpSnapshot,
  publicMcpHealth,
  readManagedMcpConfig,
  redactMcpDetail,
  setActiveMcpPatrol,
  type McpCredentialEvidence,
  type McpHandshakeEvidence,
  type McpHandshakeRequest,
} from './modules/agent-connections/mcp-patrol.ts';
import {
  canonicalMcpPlatform,
  listMcpPlatformCapabilities,
  mcpPlatformForAgent,
} from './modules/agent-connections/mcp-platforms.ts';
import { readDshProfileEvidence } from './modules/agent-connections/mcp-dsh-profile.ts';
import {
  McpRecoveryService,
  recoveryCanRepair,
  recoveryStopReason,
  type McpRecoveryAgent,
} from './modules/agent-connections/mcp-recovery.ts';
import { McpDispatchGate } from './modules/agent-connections/mcp-dispatch-gate.ts';
import type {
  CloudCredentialStore,
  CloudOAuthStateStore,
  CloudTransport,
  WorkBuddyCloudConfig,
} from './modules/workbuddy-cloud/contracts.ts';
import {
  MemoryOAuthStateStore,
  VaultCloudCredentialStore,
} from './modules/workbuddy-cloud/store.ts';
import { FetchCloudTransport } from './modules/workbuddy-cloud/transport.ts';
import { WorkBuddyCloudService } from './modules/workbuddy-cloud/service.ts';
import { registerWorkBuddyCloudRoutes } from './modules/workbuddy-cloud/routes.ts';
import {
  OpenClawGatewayService,
  type OpenClawGatewayTransportFactoryInput,
} from './modules/openclaw-gateway/service.ts';
import { registerOpenClawGatewayRoutes } from './modules/openclaw-gateway/routes.ts';
import {
  createOpenClawWebSocketTransport,
  type OpenClawGatewayTransport,
} from '@daex/adapters';
import { personalMemoryWorkspace, type MemoryRecord } from './modules/agent-memory/backend.ts';
import { MemoryEngine } from './modules/agent-memory/memory-engine.ts';
import { saveConversation } from './modules/agent-memory/conversations.ts';
import { reviewCodexHook } from './modules/agent-memory/codex-hook.ts';
import { nativeBridge } from './modules/agent-memory/native-bridge.ts';
import { installClientMcpRouting } from './modules/agent-memory/native-install.ts';
import { conversationSync } from './modules/agent-memory/conversation-sync.ts';
import { BackgroundQueue } from './lib/background-queue.ts';
import { identifyProject, projectCatalog } from './modules/agent-memory/conversation-projects.ts';
import { AgentMemoryConnections } from './modules/agent-memory/connections.ts';
import { registerAgentMemoryRoutes } from './modules/agent-memory/routes.ts';
import type { discoverLocalMemory } from './modules/agent-memory/local-sources.ts';
import { WorkerAccessService } from './modules/agent-worker/service.ts';
import { registerAgentWorkerRoutes } from './modules/agent-worker/routes.ts';
import { registerRelayHub } from './modules/agent-worker/relay-hub.ts';
import { registerDesktopRelay } from './modules/agent-worker/desktop-relay.ts';
import { DispatcherService } from './modules/dispatcher/service.ts';
import { DispatchSessionService } from './modules/dispatcher/session.ts';
import { registerDispatcherRoutes } from './modules/dispatcher/routes.ts';
import { registerSmartIssues } from './modules/issues/smart.ts';
import {
  registerSmartPreviewRoutes,
  SmartPreviewCloudExecutor,
} from './modules/issues/smart-preview.ts';
import { registerPatrolRoutes } from './modules/automation-patrol/routes.ts';
import { PatrolService } from './modules/automation-patrol/service.ts';
import { AccountRelayRuntime } from './modules/automation-patrol/account-relay-runtime.ts';
import { startCloudBridge } from './modules/chat/cloud-bridge.ts';
import {
  DesktopCloudManager,
  type DesktopCloudManagerOptions,
} from './modules/cloud/desktop-auto-cloud.ts';
import {
  defaultDeviceCredentialBridge,
  type DeviceCredentialBridge,
} from './modules/cloud/device-credentials.ts';
import { registerDesktopCloudRoutes } from './modules/cloud/routes.ts';
import type { CloudBridgeProviderFactory } from './modules/chat/cloud-bridge.ts';
import { PatrolCloudExecutor } from './modules/automation-patrol/cloud-executor.ts';
import { registerScheduleRoutes } from './modules/schedule/routes.ts';
import { ScheduleService } from './modules/schedule/service.ts';
import { registerDispatchPlanRoutes } from './modules/dispatch-plan/routes.ts';
import { DispatchPlanService } from './modules/dispatch-plan/service.ts';
import { registerScheduleProposalRoutes } from './modules/schedule-proposals/routes.ts';
import { ScheduleProposalService } from './modules/schedule-proposals/service.ts';
import { ProjectAgentService } from './modules/projects/agents.ts';
import { canAccessProject } from './modules/projects/teams.ts';
import { ProjectMemberService } from './modules/projects/members.ts';
import { registerProjectRoutes } from './modules/projects/routes.ts';
import { ProjectService } from './modules/projects/service.ts';
import {
  registerStudioScaffolderRoutes,
  StudioScaffolderService,
  type StudioScaffolderServiceDeps,
} from './modules/studio/scaffolder/index.ts';
import {
  registerStudioTemplateRoutes,
  StudioTemplateMarketService,
  type StudioTemplateMarketServiceDeps,
} from './modules/studio/templates/index.ts';
import { registerInitiativeRoutes } from './modules/initiatives/routes.ts';
import { InitiativeService } from './modules/initiatives/service.ts';
import { ProjectLabelService } from './modules/project-labels/service.ts';
import { registerProjectLabelRoutes } from './modules/project-labels/routes.ts';
import { AgentService } from './modules/agents/service.ts';
import { registerSecretRoutes } from './modules/secrets/routes.ts';
import { SecretVault } from './modules/secrets/vault.ts';
import { registerModelConnectionRoutes } from './modules/connections/routes.ts';
import {
  ModelConnectionService,
  gatewayOwnerKey,
  resolveConnectionOwner,
} from './modules/connections/service.ts';
import { registerIssueRoutes } from './modules/issues/routes.ts';
import { IssueDeliveryService } from './modules/issues/delivery.ts';
import { registerIssueDeliveryRoutes } from './modules/issues/delivery-routes.ts';
import { verifyMergedProject } from './modules/automation-patrol/repository.ts';
import { readDefaultWorkspace, writeDefaultWorkspace } from './modules/runs/workspace.ts';
import { AttachmentStore, registerAttachmentRoutes } from './modules/issues/attachments.ts';
import { registerStudioScreenshotRoutes } from './modules/studio/screenshot-routes.ts';
import { StudioScreenshotService } from './modules/studio/screenshot.ts';
import {
  StudioScreenshotAssetStore,
  defaultStudioScreenshotTtlMs,
  studioScreenshotRoot,
} from './modules/studio/screenshot-assets.ts';
import { registerStudioRoutes } from './modules/studio/routes.ts';
import { StudioDeployRepoService } from './modules/studio/deploy-repo.ts';
import {
  StudioRuntimeManager,
  type StudioRuntimeManagerOptions,
} from './modules/studio/runtime-manager.ts';
import { registerRoutingRoutes } from './modules/routing/routes.ts';
import { RoutingStore, routingConfigPath } from './modules/routing/store.ts';
import { createRegistryLookup, ModelRouter } from './modules/routing/router.ts';
import { LabelGroupService } from './modules/labels/group-service.ts';
import { registerLabelRoutes, type LabelAccess } from './modules/labels/routes.ts';
import { IssueTemplateService } from './modules/issue-templates/service.ts';
import { registerIssueTemplateRoutes } from './modules/issue-templates/routes.ts';
import { registerWorkflowStateRoutes } from './modules/workflow-states/routes.ts';
import { WorkflowStateService } from './modules/workflow-states/service.ts';
import { createTeamStateRules } from './modules/workflow-states/resolver.ts';
import { LabelService } from './modules/labels/service.ts';
import { IssueQueryService } from './modules/issues/queries.ts';
import { IssueService } from './modules/issues/service.ts';
import { ChatGateway } from './modules/gateway/service.ts';
import { ProviderSettingsStore } from './modules/providers/settingsStore.ts';
import { registerGatewayRoutes } from './routes/v1.ts';

export interface BuildAppOptions {
  localMemorySources?: typeof discoverLocalMemory;
  /** 桌面启动入口显式传入用户目录，测试可传临时目录。省略时不管理原生记忆钩子。 */
  nativeMemoryHome?: string;
  /** 测试可注入覆盖项（与 env 合并）。 */
  config?: Partial<AppConfig>;
  /** 测试可注入环境变量；缺省读 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 测试可注入日志目的地，用于断言真实 pino 输出已脱敏。 */
  loggerStream?: { write: (message: string) => void };
  /** 测试可注入已打开的数据库（知识库路由用）；缺省按 DAEX_DB_PATH 懒打开。 */
  dbHandle?: DbHandle;
  /** 用量模块：测试可注入库。 */
  usage?: { db?: DbHandle };
  /**
   * TAN-11095：测试注入的网关上游 fetch（构造响应）。
   * 生产不设置，仍使用真实 fetch；只替换网络层，网关/路由/用量写库全走真实代码。
   */
  gatewayFetch?: typeof fetch;
  /**
   * TAN-11171：MCP 巡检注入。测试可替换握手/时钟/并发参数；
   * `enabled: false` 关闭自动定时器，便于逐条手动触发检查。
   */
  mcpPatrol?: {
    enabled?: boolean;
    intervalMs?: number;
    maxConcurrency?: number;
    retryBaseMs?: number;
    now?: () => Date;
    probe?: (request: McpHandshakeRequest) => Promise<McpHandshakeEvidence>;
  };
  /** 可观测性：测试可注入 registry / 限流参数。 */
  observability?: ObservabilityOptions;
  /** 自然语言编排：测试可注入写入门禁。 */
  chat?: {
    policy?: (input: {
      tool: string;
      args: Record<string, unknown>;
    }) => { decision: 'allow' | 'confirm'; confirmationId?: string | null; reason?: string | null };
  };
  /** 服务启动后低优先级预热本机智能体模型目录（单测默认关闭）。 */
  nativeCatalogPrewarm?: boolean | { delayMs?: number };
  /**
   * TAN-11229：低频历史数据维护。默认由环境变量开启（首次延迟 60s，之后每 6 小时），
   * 测试可缩短延迟/间隔，或 enabled=false 显式关闭。
   */
  dbMaintenance?: {
    enabled?: boolean;
    initialDelayMs?: number;
    intervalMs?: number;
    batchSize?: number;
    patrolLogRetentionDays?: number;
    patrolLogKeepPerTeam?: number;
    outboxRetentionDays?: number;
    convertLegacyAutoVacuum?: boolean;
    now?: () => number;
    yieldFn?: () => Promise<void>;
  };
  memoryEngine?: {
    fetchImpl?: typeof fetch;
    now?: () => Date;
  };
  /** AND-15/16 云端会话：测试可注入时钟、事件广播与订阅限流参数。 */
  chatCloud?: {
    now?: () => number;
    bus?: ChatEventBus;
    eventRetention?: number;
    stream?: CloudChatStreamOptions;
  };
  /** Run 编排：测试可注入 executor/db；缺省按 DAEX_DB_PATH 懒打开并接真实适配器。 */
  runs?: { executor?: RunExecutor; db?: DbHandle; defaultTimeoutMs?: number };
  /** M8-1 设备配对注入（测试用时钟/配对码 TTL）。 */
  projects?: {
    authorize?: (request: { headers: Record<string, unknown> }) =>
      | { actorId: string; teamId: string | null; teamIds?: string[]; admin: boolean }
      | null;
  };
  devices?: {
    now?: () => number;
    pairingTtlMs?: number;
    /** AND-4：设备隧道租约有效期；每个心跳续租。 */
    leaseTtlMs?: number;
    /** 测试注入的隧道注册表（远程探测/执行）。 */
    registry?: TunnelRegistry;
    /** 测试注入：管理接口身份解析（默认 dashboard token / JWT）。 */
    authorize?: (request: { headers: Record<string, unknown> }) =>
      | { ownerId: string; teamId: string | null; teamIds?: readonly string[] }
      | null;
  };
  /** Studio 脚手架与导入探测（测试可注入模拟执行器/自定义源解析器/探测器）。 */
  studioScaffolder?: Pick<
    StudioScaffolderServiceDeps,
    | 'resolverRegistry'
    | 'detectorRegistry'
    | 'allowedRoots'
    | 'envExecTool'
    | 'gitRunner'
    | 'installRunner'
  >;
  /** TAN-11271：用户模板市场（测试可注入存储目录 / fetch / git 克隆执行器）。 */
  studioTemplates?: Pick<
    StudioTemplateMarketServiceDeps,
    'storageDir' | 'fetchImpl' | 'gitCloneRunner' | 'limits'
  >;
  /** TAN-11085 WorkBuddy 云 Open API：配置/传输/凭据存储均可注入，缺省从 env 读取非敏感项。 */
  workbuddyCloud?: {
    config?: WorkBuddyCloudConfig;
    transport?: CloudTransport;
    credentials?: CloudCredentialStore;
    stateStore?: CloudOAuthStateStore;
  };
  /** TAN-11065 Gateway 会话 transport 注入（测试不连真实 Gateway）。 */
  openclawGateway?: {
    transportFactory?: (input: OpenClawGatewayTransportFactoryInput) => OpenClawGatewayTransport;
  };
  /** TAN-11074 设备级 Worker 授权注入（测试时钟/账号引用校验）。 */
  workerAccess?: {
    now?: () => Date;
    lookupAccount?: (accountRef: string, teamId: string) => boolean;
    offlineAfterMs?: number;
  };
  /** M7-1 账号体系注入（测试用 mailer/时钟/限流规则）。 */
  auth?: {
    secret?: string;
    previousSecrets?: string[];
    mailer?: Mailer;
    rateLimits?: Record<string, { limit: number; windowMs: number }>;
    now?: () => number;
    /** TAN-11176：桌面安全存储桥与云端会话管理器（测试注入）。 */
    cloudSessionBridge?: CloudSessionBridge;
    cloudSession?: CloudTokenManager;
    cloudSessionFetch?: typeof fetch;
  };
  /** TAN-11178：后台自动同步（测试可缩短轮询/防抖或显式关闭）。 */
  autoSync?: {
    enabled?: boolean;
    pollMs?: number;
    debounceMs?: number;
    batchSize?: number;
    retryBaseMs?: number;
    clientId?: string;
    now?: () => number;
  };
  /** TAN-11183：桌面登录后自动入云（测试注入加密凭据桥/假隧道/假适配器）。 */
  desktopCloud?: {
    enabled?: boolean;
    origin?: string;
    credentials?: DeviceCredentialBridge;
    providerFactory?: CloudBridgeProviderFactory;
    tunnelFactory?: DesktopCloudManagerOptions['tunnelFactory'];
    version?: string;
    deviceName?: string;
    fetchImpl?: typeof fetch;
    retryBaseMs?: number;
    retryMaxMs?: number;
    reconcileMs?: number;
    agentDebounceMs?: number;
    validateMs?: number;
    bridgePollMs?: number;
    now?: () => number;
  };
  /** TAN-11265：Studio 运行时注入（测试可配置并发上限、空闲超时与时钟）。 */
  studio?: Partial<Omit<StudioRuntimeManagerOptions, 'handle'>> & {
    manager?: StudioRuntimeManager;
  };
}

/** 应用工厂：不监听端口，便于 `app.inject()` 单测。 */
export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const env = options.env ?? process.env;
  const config: AppConfig = { ...loadConfig(env), ...options.config };

  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers["x-daex-token"]',
          'res.headers["set-cookie"]',
          'apiKey',
          'token',
          'deviceToken',
          'workerKey',
          'secret',
          'req.body.secret',
          'body.secret',
          'req.body.host', 'body.host', 'req.body.packet', 'body.packet',
          'req.body.deviceToken',
          'body.deviceToken',
          '*.apiKey',
          '*.token',
          '*.secret',
        ],
        censor: '[REDACTED]',
      },
      ...(options.loggerStream ? { stream: options.loggerStream } : {}),
    },
  });
  // TAN-11223：Daxe Memory 同步、原生会话归档等低优先级任务共用单并发队列，
  // 避免聊天流式输出或频繁切页时同时拉起多路同步争抢 SQLite 写锁。
  const backgroundTasks = new BackgroundQueue();

  // TAN-11176：桌面官网认证模式只有一个云端会话刷新器，后台同步与认证路由共用。
  const centralAuthBaseUrl = env['DAEX_AUTH_API_BASE_URL']?.trim().replace(/\/+$/, '');
  const cloudSession =
    options.auth?.cloudSession ??
    (centralAuthBaseUrl === 'https://www.daxe.online'
      ? (
        new CloudTokenManager({
          centralBase: centralAuthBaseUrl,
          ...(options.auth?.cloudSessionBridge
            ? { bridge: options.auth.cloudSessionBridge }
            : {}),
          ...(options.auth?.cloudSessionFetch
            ? { fetchImpl: options.auth.cloudSessionFetch }
            : {}),
          ...(options.auth?.now ? { now: options.auth.now } : {}),
        })
      )
      : undefined);
  if (cloudSession) app.decorate('cloudSession', cloudSession);

  registerErrorHandling(app);
  // 可观测性（TAN-9887）：request-id、限流、HTTP 指标、/metrics、5xx 演练路由。
  registerObservability(app, {
    ...(env['DAEX_RATE_LIMIT'] === 'off' ? { rateLimit: false as const } : {}),
    ...(env['METRICS_TOKEN']?.trim() ? { metricsToken: env['METRICS_TOKEN'].trim() } : {}),
    debugRoutes: env['DAEX_ENABLE_DEBUG_ROUTES'] === '1',
    dbPath: env['DAEX_DB_PATH']?.trim() || resolveDbPath(env),
    backupStatusPath:
      env['DAEX_BACKUP_STATUS_FILE']?.trim() || '/opt/daxe/backups/pg/backup.log',
    ...options.observability,
  });
  registerAuth(app, config);

  // 安全头（CSP/frame-ancestors 等）：所有响应统一加。
  app.addHook('onSend', async (_request, reply, payload) => {
    for (const [name, value] of Object.entries(
      securityHeaders({
        ...(env['DAEX_API_ORIGIN']?.trim() ? { apiOrigin: env['DAEX_API_ORIGIN'].trim() } : {}),
      }),
    )) {
      reply.header(name, value);
    }
    return payload;
  });

  // 写请求 Origin/CSRF 校验：跨站写请求直接 403（无 Origin 的 CLI/SDK 仍由 token 鉴权）。
  const allowedOrigins = (env['DAEX_ALLOWED_ORIGINS'] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  app.addHook('onRequest', async (request, reply) => {
    const ok = verifyRequestOrigin(
      {
        method: request.method,
        origin: typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
        host: typeof request.headers.host === 'string' ? request.headers.host : undefined,
        secFetchSite:
          typeof request.headers['sec-fetch-site'] === 'string'
            ? request.headers['sec-fetch-site']
            : undefined,
      },
      allowedOrigins,
    );
    if (!ok) {
      return reply.status(403).send({
        error: { code: 'CSRF_ORIGIN', message: '跨站写请求被拒绝（Origin 校验失败）' },
      });
    }
  });
  let readyHandle: DbHandle | undefined = options.dbHandle;
  registerHealthRoutes(app, {
    check: () => {
      if (!readyHandle) {
        readyHandle = openDatabase(env['DAEX_DB_PATH']?.trim() || resolveDbPath(env));
        migrateDatabase(readyHandle);
      }
      readyHandle.sqlite.prepare('SELECT 1').get();
    },
  });
  app.addHook('onClose', async () => {
    if (readyHandle && readyHandle !== options.dbHandle) closeDatabase(readyHandle);
    readyHandle = undefined;
  });
  // 桌面壳/单进程部署：可选托管 web 构建产物，使页面与 /api 同源。
  registerStaticWeb(app, { root: env['DAEX_WEB_DIST'] });
  registerKbRoutes(app, {
    handle: options.dbHandle,
    dbPath: env['DAEX_DB_PATH']?.trim() || resolveDbPath(env),
    auth: () => authService(),
    allowGlobal: env['DAEX_KB_ALLOW_GLOBAL'] === '1',
  });
  // TAN-11267：Studio 预览截图（临时资产 + Playwright 无头降级）。
  // TAN-11270：同一实例也注入 StudioRuntimeManager，用于每轮 AI 修改前自动留存基线截图。
  const studioScreenshotService = new StudioScreenshotService(
    new StudioScreenshotAssetStore(studioScreenshotRoot(env), {
      ttlMs: defaultStudioScreenshotTtlMs(env),
    }),
  );
  registerStudioScreenshotRoutes(app, {
    env,
    store: studioScreenshotService.assets,
    service: studioScreenshotService,
    startSweeper: env['NODE_ENV'] === 'production' || env['DAEX_STUDIO_SCREENSHOTS_SWEEP'] === '1',
  });
  // TAN-11265：Studio 运行时、Web 适配器与隔离预览代理（懒初始化，不干扰无 Studio 请求）。
  let studioHandle: DbHandle | undefined;
  let studioManager: StudioRuntimeManager | undefined = options.studio?.manager;
  const getStudioManager = (): StudioRuntimeManager => {
    if (!studioManager) {
      if (options.dbHandle) {
        studioHandle = options.dbHandle;
      } else {
        studioHandle = openDatabase(env['DAEX_DB_PATH']?.trim() || resolveDbPath(env));
        migrateDatabase(studioHandle);
      }
      const studioOpts = { ...(options.studio ?? {}) };
      delete studioOpts.manager;
      studioManager = new StudioRuntimeManager({
        handle: studioHandle,
        screenshotService: studioScreenshotService,
        ...studioOpts,
      });
    }
    return studioManager;
  };
  const studioDeployRepo = new StudioDeployRepoService();
  registerStudioRoutes(app, { runtime: getStudioManager, deployRepo: () => studioDeployRepo });
  app.addHook('onClose', async () => {
    await studioDeployRepo.disposeAll();
    if (studioManager && studioManager !== options.studio?.manager) {
      await studioManager.close();
    }
    studioManager = undefined;
    if (studioHandle && studioHandle !== options.dbHandle) {
      closeDatabase(studioHandle);
    }
    studioHandle = undefined;
  });
  registerViewRoutes(app, {
    ...(options.dbHandle ? { handle: options.dbHandle } : {}),
    dbPath: env['DAEX_DB_PATH']?.trim() || resolveDbPath(env),
    // 复用登录会话校验：过期/密钥轮换/撤销都按 /api/auth/me 的同一套规则处理。
    auth: () => authService(),
  });

  // 密钥保险库懒初始化：只有访问 /api/keys 时才建库/迁移/读取主密钥，
  // 避免 /health 等基础测试在用户主目录产生文件。
  let secretHandle: DbHandle | undefined;
  let secretVault: SecretVault | undefined;
  const getSecretVault = (): SecretVault => {
    if (!secretVault) {
      const dbPath = env['DAEX_DB_PATH']?.trim() || resolveDbPath(env);
      secretHandle = openDatabase(dbPath);
      migrateDatabase(secretHandle);
      secretVault = new SecretVault(secretHandle, {
        ...(env['DAEX_MASTER_KEY_PATH']?.trim()
          ? { masterKeyPath: env['DAEX_MASTER_KEY_PATH']!.trim() }
          : {}),
      });
    }
    return secretVault;
  };
  const isDesktopRequest = (request: { headers: Record<string, unknown> }): boolean =>
    env['ELECTRON_RUN_AS_NODE'] === '1' && config.authEnabled &&
    request.headers['x-daex-token'] === config.authToken;
  registerSecretRoutes(app, {
    vault: getSecretVault,
    // TAN-11040：/api/keys 仍兼容旧 provider 密钥，但连接命名空间按个人/团队过滤；
    // 桌面端同设备请求以设备为基准保留所有连接密钥。
    connectionOwners: (request) =>
      isDesktopRequest(request)
        ? null
        : resolveConnectionOwner(getConnectionDb(), () => authService(), request).ownerKeys,
  });
  registerProviderRoutes(app, {
    db: () => {
      getSecretVault();
      if (!secretHandle) throw new Error('DB_NOT_READY');
      return secretHandle;
    },
    // 复用同一个保险库实例：主密钥路径/懒初始化与 /api/keys 保持一致。
    vault: getSecretVault,
  });

  // TAN-11040：模型连接（BYOK）与 vault 共用同一个 DB/主密钥，凭据写后不可回读。
  const getConnectionDb = (): DbHandle => {
    getSecretVault();
    if (!secretHandle) throw new Error('DB_NOT_READY');
    return secretHandle;
  };
  // TAN-11053 返修：设备归属/隔离依赖与设备隧道上游代理。
  // 全部用惰性引用：tunnelRegistry / devices / authService 在本函数后面才初始化。
  const deviceAccessDeps: DeviceAccessDeps = {
    db: getConnectionDb,
    auth: () => authService(),
    devices: () => devices(),
    localTokenAuthorized: (request) =>
      config.authEnabled && request.headers['x-daex-token'] === config.authToken,
    workerIdentity: (request) => {
      const authorization = request.headers['authorization'];
      try {
        const identity = getMcpAuthService().resolve(authorization);
        if (identity.kind !== 'agent' || identity.authMethod !== 'worker_key') return null;
        const teamId = identity.teamIds[0];
        return teamId ? { id: identity.id, teamId } : null;
      } catch {
        return null;
      }
    },
  };
  const headersToRecord = (headers?: unknown): Record<string, string> => {
    if (!headers) return {};
    if (Array.isArray(headers)) return Object.fromEntries(headers as Array<[string, string]>);
    if (typeof headers === 'object' && 'forEach' in headers) {
      const out: Record<string, string> = {};
      (headers as { forEach: (fn: (value: string, key: string) => void) => void }).forEach(
        (value, key) => {
          out[key] = value;
        },
      );
      return out;
    }
    return { ...(headers as Record<string, string>) };
  };
  const deviceProxy = async (
    deviceId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> =>
    tunnelRegistry.proxy(deviceId, {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers: headersToRecord(init?.headers),
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });

  const hasUsageAdminToken = (request: FastifyRequest): boolean =>
    config.authEnabled && request.headers['x-daex-token'] === config.authToken;

  const usageActor = (request: FastifyRequest): string | null => {
    if (request.headers.authorization === undefined) return null;
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor) throw appError('UNAUTHORIZED', '登录凭据无效');
    return actor;
  };

  function requireUsageTeamPermission(
    teamId: string,
    actorId: string,
    permission: 'team.read' | 'settings.update',
  ): void {
    try {
      new TeamsService(getIssueHandle()).requirePermission(teamId, actorId, permission);
    } catch (error) {
      if (error instanceof TeamError) throw appError('FORBIDDEN', error.message);
      throw error;
    }
  }

  const resolveGatewayScope = (request: FastifyRequest) => {
    const teamHeader = request.headers['x-daex-team'];
    const requestedTeam = typeof teamHeader === 'string' ? teamHeader.trim() : '';
    if (teamHeader !== undefined && !requestedTeam) throw appError('FORBIDDEN', '团队范围无效');

    const worker = /^Bearer\s+daxe_agent_/i.test(request.headers.authorization ?? '');
    const deviceToken = request.headers['x-daex-device-token'];
    const deviceHeader = request.headers['x-daex-device-id'];
    // 旧版 OpenAI SDK 调用由静态门禁验证，Bearer 可是 SDK 占位值。
    const hasScope = teamHeader !== undefined || deviceToken !== undefined ||
      deviceHeader !== undefined || request.headers['x-daex-connection'] !== undefined;
    const actorId = hasScope && !worker ? usageActor(request) : null;
    if (deviceToken !== undefined && (typeof deviceToken !== 'string' || !deviceToken.trim())) {
      throw appError('UNAUTHORIZED', '设备凭据无效');
    }
    const device = worker || deviceToken !== undefined || deviceHeader !== undefined
      ? resolveRequestDevice(request, deviceAccessDeps)
      : null;
    if ((worker && device?.source !== 'worker-key') || (deviceToken !== undefined && !device)) {
      throw appError('UNAUTHORIZED', '设备或 Worker 凭据无效');
    }
    if (
      deviceHeader !== undefined &&
      (typeof deviceHeader !== 'string' || deviceHeader.trim() !== device?.deviceId)
    ) {
      throw appError(actorId || device || hasUsageAdminToken(request) ? 'FORBIDDEN' : 'UNAUTHORIZED', '无法使用该设备');
    }
    if (device && requestedTeam && device.teamId !== requestedTeam) {
      throw appError('FORBIDDEN', '设备与请求的团队归属不一致');
    }

    const teamId = device?.teamId ?? (requestedTeam || null);
    if (teamId) {
      if (actorId) requireUsageTeamPermission(teamId, actorId, 'team.read');
      else if (!device || device.source === 'local-token') throw appError('UNAUTHORIZED', '团队请求需要有效的团队身份');
    } else if (device && actorId && device.ownerId !== actorId) {
      throw appError('FORBIDDEN', '设备不属于当前用户');
    }
    return { teamId, ownerKey: gatewayOwnerKey({ actorId, teamId }), deviceId: device?.deviceId ?? null };
  };

  let modelConnections: ModelConnectionService | undefined;
  const getModelConnections = (): ModelConnectionService => {
    if (!modelConnections) {
      modelConnections = new ModelConnectionService({
        db: getConnectionDb,
        vault: getSecretVault,
        trustedHosts: (env['DAEX_MODEL_CONNECTION_TRUSTED_HOSTS'] ?? '')
          .split(',')
          .map((host) => host.trim())
          .filter(Boolean),
        devices: () => devices(),
        deviceAccess: deviceAccessDeps,
        deviceFetch: deviceProxy,
      });
    }
    return modelConnections;
  };
  // TAN-11071 (D04)：保存未验证连接时立即停用周期调度与全局派单。
  // 函数声明提升：此处只注册回调，真正的服务在请求时才懒初始化。
  function pauseSchedulingForUnverified(): void {
    getDispatcherService().setPaused('global', '', true);
    for (const config of getScheduleService().list()) {
      getScheduleService().pause(config.scope, config.refId, true);
    }
  }
  registerModelConnectionRoutes(app, {
    db: getConnectionDb,
    auth: () => authService(),
    service: getModelConnections,
    onUnverifiedConnection: pauseSchedulingForUnverified,
    deviceAccess: deviceAccessDeps,
    isDesktopRequest,
  });

  // 模型路由（TAN-9864）：进程内单实例，配置按 mtime 热加载；网关与 /v1 入口共用。
  const routingStore = new RoutingStore(routingConfigPath(options.env ?? process.env));
  const routingLookup = createRegistryLookup();
  const modelRouter = new ModelRouter({
    store: routingStore,
    lookup: routingLookup,
    complete: async () => undefined,
  });

  // 统一模型网关（TAN-9863）：同样懒初始化，复用 provider 设置与密钥保险库。
  let gatewayInstance: ChatGateway | undefined;
  registerGatewayRoutes(app, {
    router: () => modelRouter,
    deviceProxy,
    scope: resolveGatewayScope,
    // TAN-11096：团队预算耗尽时由 /v1 两个协议生成同一语义的 402。
    budgetGuard: (teamId) => new UsageService(getUsageHandle()).checkBudget(teamId),
    // TAN-10096：/v1 请求带 agentId 时，服务端选该智能体（校验 + 默认模型 + 响应头）。
    agent: (agentId: string) => {
      const row = getIssueHandle()
        .sqlite.prepare(
          'SELECT id, name, adapter_type AS adapterType, enabled, model_ref AS modelRef FROM agents WHERE id = ?',
        )
        .get(agentId) as
        | { id: string; name: string; adapterType: string; enabled: number; modelRef: string | null }
        | undefined;
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        adapterType: row.adapterType,
        enabled: row.enabled === 1,
        modelRef: row.modelRef,
      };
    },
    gateway: () => {
      if (!gatewayInstance) {
        const vault = getSecretVault();
        if (!secretHandle) throw new Error('DB_NOT_READY');
        gatewayInstance = new ChatGateway({
          settings: new ProviderSettingsStore(secretHandle),
          vault,
          ...(options.gatewayFetch ? { fetchImpl: options.gatewayFetch } : {}),
          // TAN-11040：连接优先，未指定连接时仍走 provider_settings + vault 旧配置。
          connections: {
            list: (ownerKey) => getModelConnections().forGateway(ownerKey),
            resolve: (ownerKey, connection) =>
              getModelConnections().resolveGatewayCredential(ownerKey, connection),
          },
          deviceProxy,
          onUsage: (record) => {
            // 把网关用量写进 usage 表（TAN-9865 验收 1 的数据来源）。
            // TAN-11095：新增字段全部来自网关可信上下文；连接标识不入公开查询。
            try {
              const service = new UsageService(getUsageHandle());
              service.record({
                provider: record.provider,
                model: record.model,
                promptTokens: record.usage.prompt_tokens ?? 0,
                completionTokens: record.usage.completion_tokens ?? 0,
                ...(record.runId ? { runId: record.runId } : {}),
                ...(record.agentId ? { agentId: record.agentId } : {}),
                ...(record.projectId ? { projectId: record.projectId } : {}),
                ...(record.requestId ? { requestId: record.requestId } : {}),
                // TAN-11096：只有服务端预算上下文解析出的团队才落 team_id。
                ...(record.teamId ? { teamId: record.teamId } : {}),
                modelAlias: record.modelAlias ?? null,
                resolvedModel: record.resolvedModel ?? null,
                upstreamModel: record.upstreamModel ?? null,
                connectionId: record.connectionId ?? null,
                cachedTokens: record.usage.cached_tokens ?? null,
                ...(typeof record.latencyMs === 'number' ? { latencyMs: record.latencyMs } : {}),
              });
            } catch (error) {
              // 只记错误类型与阶段；不写请求/响应正文、认证头、连接密钥或用户文本。
              app.log.error({ err: { name: (error as Error)?.name, code: (error as { code?: string })?.code } }, '[gateway] 写入 usage 失败');
            }
          },
          onRetry: (info) => app.log.warn({ retry: info }, '[gateway] 上游重试'),
        });
      }
      return gatewayInstance;
    },
  });
  // Issue 模块同样懒初始化：/health 等基础路径不会产生数据库文件。
  let issueHandle: DbHandle | undefined;
  let issueServices: { service: IssueService; queries: IssueQueryService } | undefined;
  const getIssueServices = (): { service: IssueService; queries: IssueQueryService } => {
    if (!issueServices) {
      const dbPath = env['DAEX_DB_PATH']?.trim() || resolveDbPath(env);
      issueHandle = openDatabase(dbPath);
      migrateDatabase(issueHandle);
      issueServices = {
        service: new IssueService(issueHandle, env['ELECTRON_RUN_AS_NODE'] === '1'),
        queries: new IssueQueryService(issueHandle),
      };
    }
    return issueServices;
  };
  const getIssueHandle = (): DbHandle => {
    getIssueServices();
    if (!issueHandle) throw new Error('DB_NOT_READY');
    return issueHandle;
  };
  installAclHook(app, { db: getIssueHandle, auth: () => authService(), isDesktopRequest });
  const requireIssueCreatePermission = (teamId: string, actor: string): void => {
    try {
      new TeamsService(getIssueHandle()).requirePermission(teamId, actor, 'issue.write');
    } catch (error) {
      if (error instanceof TeamError) throw appError(error.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', error.message);
      throw error;
    }
  };
  const visibleTeamIds = (request: FastifyRequest): string[] | undefined => {
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor) return undefined;
    const teams = membershipTeams(getIssueHandle(), actor);
    const selected = request.headers['x-daex-team'];
    return typeof selected === 'string' && selected.trim()
      ? teams.filter((id) => id === selected.trim())
      : teams;
  };
  const agentAccount = (request: FastifyRequest) => actorIdFromRequest(request, () => authService()) ?? 'local-user';
  const requestAgentIds = (request: FastifyRequest) =>
    isDesktopRequest(request)
      ? allDeviceAgentIds(getIssueHandle())
      : visibleAgentIds(getIssueHandle(), agentAccount(request), visibleTeamIds(request));
  registerIssueRoutes(app, {
    visibleTeamIds,
    authorizeCreate: (request, teamId) => {
      const actor = actorIdFromRequest(request, () => authService());
      if (!actor) return;
      if (request.headers['x-daex-team'] !== teamId) throw appError('FORBIDDEN', '请选择事项所属团队');
      requireIssueCreatePermission(teamId, actor);
    },
    // TAN-11009：有 Authorization 时创建者/操作人只取已验证 JWT 身份；
    // 伪造 x-daex-actor-* 不得覆盖，非法 token 直接 401；无头时保持本机 token 模式。
    actor: (request) => {
      const header = request.headers.authorization;
      if (!header) return null;
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      if (!match?.[1]) throw appError('UNAUTHORIZED', '登录态无效');
      try {
        return { type: 'user', id: authService().me(match[1]).user.id };
      } catch {
        throw appError('UNAUTHORIZED', '登录态无效');
      }
    },
    services: getIssueServices,
    guard: (request, id, action) =>
      guardWrite(getIssueHandle(), request, () => authService(), {
        resourceType: 'issue',
        resourceId: id,
        action,
      }),
    // TAN-11008 返修：关系两端都按「对端实际归属团队」判权限。旧库的跨团队关系
    // 不能再借当前事项的团队头读到对端标题/编号或从反向删除。无 JWT 的本地 token
    // 模式保持旧行为（返回 true），不影响本地单租户用法。
    canAccessPeer: (request, peerId) => {
      const actor = actorIdFromRequest(request, () => authService());
      if (!actor) return true;
      const handle = getIssueHandle();
      const row = handle.sqlite.prepare('SELECT team_id AS teamId FROM issues WHERE id = ?').get(peerId) as
        | { teamId?: string }
        | undefined;
      if (!row?.teamId) return false;
      return authorize(handle, {
        userId: actor,
        teamId: row.teamId,
        resourceType: 'issue',
        resourceId: peerId,
        action: 'read',
      }).allowed;
    },
    audit: (entry) => {
      const row = getIssueHandle().sqlite.prepare('SELECT team_id FROM issues WHERE id = ?').get(entry.resourceId) as
        | { team_id: string }
        | undefined;
      if (!row) return;
      writeAudit(getIssueHandle(), {
        teamId: row.team_id,
        actorType: 'user',
        actorId: entry.actorId ?? 'local-user',
        action: entry.action,
        resourceType: 'issue',
        resourceId: entry.resourceId,
        before: entry.before,
        after: entry.after,
      });
    },
  });
  // TAN-11022：团队周期模块，复用同一个已迁移的 DB 句柄。
  // 普通启动默认开启自动结转（config.cycleLoopEnabled）；DAEX_CYCLE_LOOP=0 才关闭，
  // 无需在任何启动脚本里手工设置 DAEX_CYCLE_LOOP=1。
  // DAEX_CYCLE_LOOP_PAUSED=1 是运维级进程暂停；团队级暂停/恢复只能经授权管理接口
  // 操作对应团队（自动结转只跳过该团队），运行时状态重启后回到进程配置。
  let cycleService: CycleService | undefined;
  const getCycleService = (): CycleService => {
    if (!cycleService) {
      cycleService = new CycleService(getIssueHandle(), {
        tickMs: config.cycleLoopTickMs,
        effectiveAt: config.cycleLoopEffectiveAt,
      });
      cycleService.setPaused(config.cycleLoopPaused);
    }
    return cycleService;
  };
  registerCycleRoutes(app, {
    service: getCycleService,
    guard: (request, id, action) =>
      guardWrite(getIssueHandle(), request, () => authService(), {
        resourceType: 'cycle',
        resourceId: id,
        action,
      }),
    guardTeam: (request, teamId, action) =>
      guardTeam(getIssueHandle(), request, () => authService(), teamId, 'cycle', action),
    audit: (entry) =>
      writeAudit(getIssueHandle(), {
        teamId: entry.resourceId,
        actorType: 'user',
        actorId: entry.actorId ?? 'local-user',
        action: entry.action,
        resourceType: 'cycle',
        resourceId: entry.resourceId,
        before: entry.before,
        after: entry.after,
      }),
  });
  if (config.cycleLoopEnabled) {
    app.addHook('onReady', async () => getCycleService().startLoop());
  }
  app.addHook('onClose', async () => {
    cycleService?.stopLoop();
    cycleService = undefined;
  });
  registerSyncRoutes(app, {
    db: getIssueHandle,
    auth: () => authService(),
    // AND-7：云同步强制登录；只有 AUTH_TOKEN 关闭或携带本机 dashboard token 时保留单租户模式。
    localTokenAuthorized: (request) =>
      !config.authEnabled ||
      (typeof request.headers['x-daex-token'] === 'string' &&
        request.headers['x-daex-token'] === config.authToken),
  });
  // TAN-11178：桌面内置服务里的后台自动同步。云端自身进程（显式 DAEX_CLOUD_MODE=1）
  // 或没有云端会话/认证地址时不启动；浏览器是否打开与它无关。
  const autoSyncFlag = env['DAEX_AUTO_SYNC']?.trim();
  const autoSyncRequested =
    options.autoSync?.enabled ??
    (env['DAEX_DESKTOP'] === '1' || env['ELECTRON_RUN_AS_NODE'] === '1' || autoSyncFlag === '1');
  const autoSyncEnabled =
    autoSyncRequested &&
    autoSyncFlag !== '0' &&
    env['DAEX_CLOUD_MODE'] !== '1' &&
    env['DAEX_SERVER_ROLE'] !== 'cloud' &&
    Boolean(cloudSession && centralAuthBaseUrl);
  const positiveEnvNumber = (name: string): number | undefined => {
    const parsed = Number(env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  let autoSyncWorker: AutoSyncWorker | undefined;
  const getAutoSyncWorker = (): AutoSyncWorker => {
    if (!autoSyncWorker) {
      autoSyncWorker = new AutoSyncWorker({
        db: getIssueHandle,
        ...(cloudSession ? { session: cloudSession } : {}),
        enabled: autoSyncEnabled,
        ...(positiveEnvNumber('DAEX_SYNC_POLL_MS') ?? options.autoSync?.pollMs
          ? { pollMs: positiveEnvNumber('DAEX_SYNC_POLL_MS') ?? options.autoSync?.pollMs }
          : {}),
        ...(positiveEnvNumber('DAEX_SYNC_DEBOUNCE_MS') ?? options.autoSync?.debounceMs
          ? {
              debounceMs:
                positiveEnvNumber('DAEX_SYNC_DEBOUNCE_MS') ?? options.autoSync?.debounceMs,
            }
          : {}),
        ...(positiveEnvNumber('DAEX_SYNC_BATCH_SIZE') ?? options.autoSync?.batchSize
          ? { batchSize: positiveEnvNumber('DAEX_SYNC_BATCH_SIZE') ?? options.autoSync?.batchSize }
          : {}),
        ...(positiveEnvNumber('DAEX_SYNC_RETRY_BASE_MS') ?? options.autoSync?.retryBaseMs
          ? {
              retryBaseMs:
                positiveEnvNumber('DAEX_SYNC_RETRY_BASE_MS') ?? options.autoSync?.retryBaseMs,
            }
          : {}),
        ...(options.autoSync?.clientId ? { clientId: options.autoSync.clientId } : {}),
        ...(options.autoSync?.now ? { now: options.autoSync.now } : {}),
        logger: (event, fields) => {
          if (event === 'auto-sync.error' || event === 'auto-sync.reauth-required') {
            app.log.warn({ autoSync: event, ...fields }, '桌面自动同步');
          } else {
            app.log.info({ autoSync: event, ...fields }, '桌面自动同步');
          }
        },
      });
    }
    return autoSyncWorker;
  };
  app.addHook('onReady', async () => getAutoSyncWorker().start());
  app.addHook('onClose', async () => autoSyncWorker?.stop());
  // TAN-11183：桌面端登录后自动配对设备、保活隧道并托管云桥。
  // 云端自身进程、显式关闭或没有云端会话/地址时不启动。
  const desktopCloudFlag = env['DAEX_DESKTOP_CLOUD']?.trim();
  const desktopCloudRequested =
    options.desktopCloud?.enabled ??
    (env['DAEX_DESKTOP'] === '1' || env['ELECTRON_RUN_AS_NODE'] === '1');
  const desktopCloudOrigin =
    options.desktopCloud?.origin?.trim() ||
    env['DAEX_CLOUD_ORIGIN']?.trim() ||
    centralAuthBaseUrl ||
    '';
  const desktopCloudEnabled =
    desktopCloudRequested &&
    desktopCloudFlag !== '0' &&
    env['DAEX_CLOUD_MODE'] !== '1' &&
    env['DAEX_SERVER_ROLE'] !== 'cloud' &&
    Boolean(cloudSession && desktopCloudOrigin);
  let desktopCloudManager: DesktopCloudManager | undefined;
  const getDesktopCloudManager = (): DesktopCloudManager => {
    if (!desktopCloudManager) {
      desktopCloudManager = new DesktopCloudManager({
        execution: (team, action) => {
          const demo = getDemoHandle();
          const teams = new TeamsService(demo);
          const localMember = demo.sqlite
            .prepare('SELECT user_id AS userId FROM memberships WHERE team_id = ? AND user_id = ?')
            .get(team, 'local-user') as { userId: string } | undefined;
          const ownerRow = demo.sqlite
            .prepare(`SELECT user_id AS userId FROM memberships WHERE team_id = ? ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at LIMIT 1`)
            .get(team) as { userId: string } | undefined;
          const memberId = localMember?.userId ?? ownerRow?.userId;
          const actorId = memberId ?? 'local-user';
          return desktopExecution(team, action, {
            db: getRunHandle(), patrol: getPatrol(), delivery: getDeliveryService(), issues: getIssueServices().service,
            actorId,
            authorize: permission => {
              if (memberId) {
                teams.requirePermission(team, memberId, permission);
                return;
              }
              const exists = demo.sqlite.prepare('SELECT 1 FROM teams WHERE id = ?').get(team);
              if (!exists) throw appError('NOT_FOUND', '本地团队不存在');
            },
          });
        },
        desktopAccounts: { env, vault: getSecretVault },
        desktopDevices: team => listMyDevices(getIssueHandle(), getAgentService().list({})
          .filter(agent => !agent.teamId || agent.teamId === team)),
        patrolRows: team => desktopRows(getPatrol(), team),
        db: getIssueHandle,
        session: cloudSession!,
        credentials:
          options.desktopCloud?.credentials ?? defaultDeviceCredentialBridge(),
        cloudOrigin: desktopCloudOrigin,
        ...(options.desktopCloud?.version ?? env['DAEX_APP_VERSION']?.trim()
          ? {
              version:
                options.desktopCloud?.version ?? env['DAEX_APP_VERSION']!.trim(),
            }
          : {}),
        ...(options.desktopCloud?.deviceName
          ? { deviceName: options.desktopCloud.deviceName }
          : {}),
        ...(options.desktopCloud?.fetchImpl
          ? { fetchImpl: options.desktopCloud.fetchImpl }
          : {}),
        ...(options.desktopCloud?.providerFactory
          ? { providerFactory: options.desktopCloud.providerFactory }
          : {}),
        ...(options.desktopCloud?.tunnelFactory
          ? { tunnelFactory: options.desktopCloud.tunnelFactory }
          : {}),
        ...(options.desktopCloud?.retryBaseMs !== undefined
          ? { retryBaseMs: options.desktopCloud.retryBaseMs }
          : {}),
        ...(options.desktopCloud?.retryMaxMs !== undefined
          ? { retryMaxMs: options.desktopCloud.retryMaxMs }
          : {}),
        ...(options.desktopCloud?.reconcileMs !== undefined
          ? { reconcileMs: options.desktopCloud.reconcileMs }
          : {}),
        ...(options.desktopCloud?.agentDebounceMs !== undefined
          ? { agentDebounceMs: options.desktopCloud.agentDebounceMs }
          : {}),
        ...(options.desktopCloud?.validateMs !== undefined
          ? { validateMs: options.desktopCloud.validateMs }
          : {}),
        ...(options.desktopCloud?.bridgePollMs !== undefined
          ? { bridgePollMs: options.desktopCloud.bridgePollMs }
          : {}),
        ...(options.desktopCloud?.now ? { now: options.desktopCloud.now } : {}),
        log: (event, fields) =>
          app.log.debug({ desktopCloud: event, ...fields }, '桌面云接入'),
      });
    }
    return desktopCloudManager;
  };
  if (desktopCloudEnabled) {
    app.addHook('onReady', async () => getDesktopCloudManager().start());
    app.addHook('onClose', async () => desktopCloudManager?.stop());
  }
  registerAuthzRoutes(app, { db: getIssueHandle, auth: () => authService() });
  registerAttachmentRoutes(app, new AttachmentStore(options.env?.['DAEX_ATTACHMENTS_DIR'] ?? process.env['DAEX_ATTACHMENTS_DIR']));
  // MCP add_comment：复用 issue 模块懒打开的同一个数据库句柄。
  registerCommentRoutes(app, {
    auth: () => authService(),
    db: () => {
      getIssueServices();
      if (!issueHandle) throw new Error('DB_NOT_READY');
      return issueHandle;
    },
  });
  // AND-13：账号级消息中心 + PC SSE 订阅。
  registerNotificationRoutes(app, {
    auth: () => authService(),
    db: () => {
      getIssueServices();
      if (!issueHandle) throw new Error('DB_NOT_READY');
      return issueHandle;
    },
  });
  let mcpHandle: DbHandle | undefined;
  let mcpStore: McpControlStore | undefined;
  const getMcpStore = (): McpControlStore => {
    if (!mcpStore) {
      const dbPath = env['DAEX_DB_PATH']?.trim() || resolveDbPath(env);
      mcpHandle = openDatabase(dbPath);
      migrateDatabase(mcpHandle);
      mcpStore = new McpControlStore(mcpHandle);
    }
    return mcpStore;
  };
  registerMcpControlRoutes(app, {
    db: () => {
      getMcpStore();
      if (!mcpHandle) throw new Error('DB_NOT_READY');
      return mcpHandle;
    },
    store: getMcpStore,
  });
  app.addHook('onClose', async () => {
    if (mcpHandle) {
      closeDatabase(mcpHandle);
      mcpHandle = undefined;
      mcpStore = undefined;
    }
  });
  registerRoutingRoutes(app, { store: routingStore, lookup: routingLookup, router: modelRouter });

  // MCP 工具确认策略（M3-4）：只读自动放行；写入/危险/批量需确认；会话级授权可撤销。
  const mcpPolicyService = new McpPolicyService({
    // 审计落盘：重启后仍可追溯最近操作（可用 DAEX_MCP_AUDIT_LOG 覆盖）。
    auditLogPath: env['DAEX_MCP_AUDIT_LOG']?.trim() || join(homedir(), '.daex', 'mcp-audit.jsonl'),
  });
  registerMcpPolicyRoutes(app, { service: () => mcpPolicyService });

  // 账号体系（M7-1）：users/sessions + JWT + 设备吊销 + 密码重置。
  // JWT 密钥：生产必须显式 ≥32 字节（缺失/过短直接启动失败）；开发未配置用进程级随机值。
  const authSecrets = options.auth?.secret
    ? {
        current: options.auth.secret,
        previous: options.auth.previousSecrets ?? [],
        ephemeral: false,
      }
    : resolveAuthSecrets(env);
  let authHandle: DbHandle | undefined;
  const authService = (): AuthService => {
    if (!authHandle) {
      authHandle = options.dbHandle ?? openDatabase(resolveDbPath(env));
      migrateDatabase(authHandle);
    }
    return new AuthService(authHandle, {
      secret: authSecrets.current,
      previousSecrets: authSecrets.previous,
      ...(options.auth?.now ? { now: options.auth.now } : {}),
    });
  };
  // TAN-10998：MCP 身份/凭据/审计。与 auth 共用库；管理接口只认用户登录态。
  let mcpAuthHandle: DbHandle | undefined;
  const getMcpAuthHandle = (): DbHandle => {
    if (!mcpAuthHandle) {
      mcpAuthHandle = options.dbHandle ?? openDatabase(resolveDbPath(env));
      migrateDatabase(mcpAuthHandle);
    }
    return mcpAuthHandle;
  };
  const bearerToken = (request: { headers: Record<string, unknown> }): string | null => {
    const header = request.headers['authorization'];
    const raw = Array.isArray(header) ? header[0] : header;
    return typeof raw === 'string' ? /^Bearer\s+(\S+)$/i.exec(raw)?.[1] ?? null : null;
  };
  const authClock = options.auth?.now;
  const getMcpAuthService = (): McpAuthService =>
    new McpAuthService(getMcpAuthHandle(), {
      verifyUser: (accessToken) => {
        const { user } = authService().me(accessToken);
        return { userId: user.id, displayName: user.name };
      },
      listTeams: (userId) => new TeamsService(getDemoHandle()).listTeams(userId),
      ...(authClock ? { now: () => new Date(authClock()) } : {}),
    });
  registerMcpAuthRoutes(app, {
    service: getMcpAuthService,
    db: getMcpAuthHandle,
    authenticate: (request) => {
      const token = bearerToken(request);
      if (!token || token.startsWith('daxe_mcp_') || token.startsWith('daxe_agent_')) {
        throw appError('UNAUTHORIZED', '需要 Daxe 用户登录态');
      }
      const { user } = authService().me(token);
      return { userId: user.id, displayName: user.name };
    },
  });
  const discoverMcpEndpoint = async (endpoint: string, token: string, binding: 'local' | 'remote') => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      return { ok: false, tools: [], detail: '连接入口地址无效' };
    }
    if (binding === 'remote' && url.protocol !== 'https:') {
      return { ok: false, tools: [], detail: '远程连接必须使用 HTTPS 端点' };
    }
    const call = async (method: string, id: number, params: Record<string, unknown>) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        ...(binding === 'local' ? { signal: AbortSignal.timeout(3000) } : {}),
      });
      const text = await response.text();
      let payload: Record<string, unknown> | undefined;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        const event = text.split('\n').find((line) => line.startsWith('data: '));
        if (event) payload = JSON.parse(event.slice(6)) as Record<string, unknown>;
      }
      return { status: response.status, payload };
    };
    try {
      const init = await call('initialize', 1, {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'daxe-mcp-connect', version: '0.2.1' },
      });
      if (init.status >= 400) return { ok: false, tools: [], detail: `initialize 失败：HTTP ${init.status}` };
      const list = await call('tools/list', 2, {});
      if (list.status >= 400) return { ok: false, tools: [], detail: `tools/list 失败：HTTP ${list.status}` };
      const result = list.payload?.['result'] as { tools?: Array<{ name: string }> } | undefined;
      const error = list.payload?.['error'] as { message?: string } | undefined;
      const tools = (result?.tools ?? []).map((tool) => tool.name).filter(Boolean);
      return { ok: !error, tools, ...(error ? { detail: error.message ?? '工具发现失败' } : {}) };
    } catch (error) {
      return { ok: false, tools: [], detail: error instanceof Error ? error.message : '工具发现失败' };
    }
  };
  registerMcpConnectRoutes(app, {
    service: getMcpAuthService,
    db: getMcpAuthHandle,
    authenticate: (request) => {
      const token = bearerToken(request);
      if (!token || token.startsWith('daxe_mcp_') || token.startsWith('daxe_agent_')) {
        throw appError('UNAUTHORIZED', '需要 Daxe 用户登录态');
      }
      const { user } = authService().me(token);
      return { userId: user.id, displayName: user.name };
    },
    authorizeAgent: (request, agentId) => {
      const agent = getAgentService().get(agentId);
      if (agent.adapterType !== 'external' || !agent.teamId) {
        throw appError('VALIDATION_ERROR', '桥接连接必须绑定带团队的外部 Agent');
      }
      authorizeAgentTeam(request, agent.teamId, 'settings.update');
    },
    // 本机绑定凭据只允许回环入口；公网地址仅用于显式 remote 绑定。
    // 用实际监听端口（inject/listen(0) 时与 config.port 不同），避免配置指向错误端口。
    remoteEnabled: () => env['DAEX_MCP_REMOTE_ENABLED'] === '1',
    origin: (binding) => {
      if (binding === 'remote') return env['DAEX_MCP_PUBLIC_ORIGIN'] ?? `http://127.0.0.1:${config.port}`;
      const address = app.server.address();
      const port = typeof address === 'object' && address ? address.port : config.port;
      return `http://127.0.0.1:${port}`;
    },
    discover: discoverMcpEndpoint,
  });
  app.addHook('onClose', async () => {
    if (mcpAuthHandle && mcpAuthHandle !== options.dbHandle) {
      closeDatabase(mcpAuthHandle);
      mcpAuthHandle = undefined;
    }
  });
  const memoryConnections = new AgentMemoryConnections(() => getRunHandle(), () => agentMemory);
  const seedDelegationMemory = (userId: string) => {
    const teamId = personalMemoryWorkspace(userId);
    if (!agentMemory.status(teamId).configured) return;
    void agentMemory.rememberRecords({ teamId, userId }, 'daxe-official', [{
      key: 'daxe:delegation-guide:v2', title: 'Daxe 事项拆分、并行依赖与跨智能体派单', content: DAXE_DELEGATION_GUIDE,
    }]).catch(() => app.log.debug('Daxe 派单指引记忆暂未同步'));
  };
  const seedAgentDelegationMemory = (agentId: string) => {
    try {
      const view = memoryConnections.view(agentId);
      if (!view) return;
      const { scope } = memoryConnections.assertAllowed({ id: agentId, teamId: view.teamId }, { write: true });
      seedDelegationMemory(scope.userId);
    } catch { /* 已撤回或不可写的绑定维持原有授权。 */ }
  };
  const seedMcpDelegationMemory = (identity: McpIdentity) => {
    if (identity.kind === 'agent') seedAgentDelegationMemory(identity.id);
    else seedDelegationMemory(identity.id);
  };
  let mcpDelegation: McpDelegation | undefined;
  const getMcpDelegation = () => mcpDelegation ??= new McpDelegation(
    getRunHandle(),
    getDispatcherService(),
    env,
    { capabilityGate: (issueId, agentId) => getMcpDispatchGate().check(issueId, agentId) },
  );
  app.addHook('onListen', async () => {
    const db = getRunHandle();
    const missing = db.sqlite.prepare(`SELECT a.id FROM agents a LEFT JOIN agent_memory_connections m ON m.agent_id=a.id
      WHERE m.agent_id IS NULL AND COALESCE(a.seed_source,'') <> 'seed'`).all() as { id: string }[];
    for (const { id } of missing) memoryConnections.ensure(id);
  });
  const conversationScope = (agentId: string, teamId: string, sessionId: string) => {
    if (!agentMemory.status(teamId).configured) return;
    try {
      const access = memoryConnections.assertAllowed({ id: agentId, teamId }, { write: true });
      const { projectId, connectionId, userId } = access.scope;
      if (!getRunHandle().sqlite.prepare('SELECT 1 FROM agents WHERE id=? AND enabled=1 AND owner_user_id=?').get(agentId, userId)) return;
      if (teamId !== personalMemoryWorkspace(userId) && !can(resolveRole(getRunHandle(), teamId, userId), 'team.read')) return;
      if (connectionId && !getRunHandle().sqlite.prepare(
        'SELECT 1 FROM agent_connections WHERE id=? AND agent_id=? AND upstream_session_id=?',
      ).get(connectionId, agentId, sessionId)) return;
      if (projectId && !getRunHandle().sqlite.prepare(`SELECT 1 FROM projects p WHERE p.id=? AND p.archived_at IS NULL
        AND (p.team_id=? OR EXISTS (SELECT 1 FROM project_teams pt WHERE pt.project_id=p.id AND pt.team_id=?))`)
        .get(projectId, teamId, teamId)) return;
      return access;
    } catch { return; }
  };
  const archiveNativeConversation = async (agent: AgentRecord, snapshot: Parameters<typeof saveConversation>[4], userId?: string) => {
    if (!agent.enabled) return;
    const workspace = agent.teamId ?? (userId && personalMemoryWorkspace(userId));
    if (!workspace) return;
    const access = conversationScope(agent.id, workspace, snapshot.session.id);
    if (!access || (userId && userId !== access.scope.userId)) return;
    await saveConversation(agentMemory, access.scope, access.sourceIdentity, agent.adapterType, snapshot,
      projectCatalog(getRunHandle(), access.scope), false, () => {
        const latest = conversationScope(agent.id, workspace, snapshot.session.id);
        return JSON.stringify(latest?.scope) === JSON.stringify(access.scope);
      });
  };
  const projectContext = async (teamId: string, userId: string, projectId: string, query: string, includePrivate: boolean) => {
    if (!agentMemory.status(teamId).configured || !can(resolveRole(getRunHandle(), teamId, userId), 'team.read')) return [];
    const groups = await Promise.all((includePrivate ? [true, false] : [true]).map(async shared => {
      const scope = { teamId, userId, projectId, shared };
      return agentMemory.projectReferences(scope, query.slice(0, 1000)).catch(() => []);
    }));
    return [...new Set(groups.flat().map(note => note.replace(/<\/?project-memory>/gi, '').slice(0, 900)))];
  };
  const nativeMemoryLeases = new Map<string, McpIdentity>();
  /** Trae 的受管项目配置随会话工作区走；没有显式 cwd 时与 TraeChat 使用同一默认工作区。 */
  const traeWorkspace = (cwd?: string | null): string =>
    cwd?.trim() || join(dirname(getRunHandle().path), 'trae-chat');
  const mcpPlatformKey = (agent: { adapterType: string; platformId?: string | null }): string =>
    agent.platformId === 'grok' || agent.platformId === 'trae' ? agent.platformId : agent.adapterType;
  const automaticNativeMcp = (agent: {
    adapterType: string; adapterConfig: string | Record<string, unknown>; deviceId: string | null;
    platformId?: string | null;
  }) => {
    if (env['DAEX_ENABLE_LOCAL_MCP'] !== '1' || agent.deviceId ||
        !(['codex', 'dsh', 'antigravity'].includes(agent.adapterType) ||
          agent.platformId === 'grok' || agent.platformId === 'trae')) return false;
    try {
      const config = typeof agent.adapterConfig === 'string' ? JSON.parse(agent.adapterConfig || '{}') : agent.adapterConfig;
      const runtime = config.runtime as { mcpChannel?: string } | undefined;
      return runtime?.mcpChannel === undefined || runtime.mcpChannel === 'native';
    } catch { return false; }
  };
  const ensureLocalAgentMcp = (
    agent: {
      id: string; adapterType: string; deviceId: string | null; enabled: boolean;
      teamId?: string | null; platformId?: string | null; cwd?: string | null;
    },
    userId: string,
    repair = false,
    throwOnError = false,
  ): string | undefined => {
    if (
      env['DAEX_ENABLE_LOCAL_MCP'] !== '1' ||
      env['NODE_ENV'] === 'test' ||
      agent.deviceId ||
      !agent.enabled ||
      !(['antigravity', 'codex', 'dsh', 'claude', 'gemini'].includes(agent.adapterType) ||
        agent.platformId === 'grok' || agent.platformId === 'trae')
    ) {
      return;
    }
    try {
      const address = app.server.address();
      const port = typeof address === 'object' && address && 'port' in address ? address.port : config.port;
      const endpoint = `http://127.0.0.1:${port}/api/mcp`;
      let changed = false;
      /**
       * M03：任何受管配置写入前都留一份完整备份；写入路径不变，
       * 自动对账、手动恢复和启动修复共用同一份保护。
       */
      const writeManagedBackup = (path: string, previous: string | null): void => {
        try {
          const dbPath = getRunHandle().path;
          if (!dbPath || dbPath === ':memory:') return;
          const dir = join(dirname(dbPath), 'mcp-backups');
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const label = path.replace(/[^A-Za-z0-9_.-]/g, '_').slice(-80);
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          writeFileSync(
            join(dir, `managed-${label}-${stamp}-${randomUUID().slice(0, 8)}.json`),
            JSON.stringify({ path, createdAt: new Date().toISOString(), content: previous }, null, 2),
            { encoding: 'utf8', mode: 0o600 },
          );
          const files = readdirSync(dir).filter((name) => name.startsWith('managed-')).sort();
          for (const stale of files.slice(0, Math.max(0, files.length - 20))) {
            try { unlinkSync(join(dir, stale)); } catch { /* 清理失败不阻止修复 */ }
          }
        } catch {
          // 备份失败时仍按原原子写入执行；恢复器另有进程内快照兜底。
        }
      };
      const saveConfig = (path: string, content: string) => {
        const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
        if (previous === content) return;
        writeManagedBackup(path, previous);
        const tmp = path + '.' + randomUUID() + '.tmp';
        try {
          writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          renameSync(tmp, path);
          changed = true;
        } finally {
          if (existsSync(tmp)) unlinkSync(tmp);
        }
      };
      const checkGrant = (token: string | null) => {
        if (!repair) return;
        if (!token) throw new Error('MCP 授权缺失');
        const actor = getMcpAuthService().resolve('Bearer ' + token);
        if (actor.kind !== 'user' || actor.id !== userId || actor.binding !== 'local' ||
            (agent.teamId && !actor.teamIds.includes(agent.teamId))) throw new Error('MCP 授权不匹配');
      };
      const issueToken = (label: string): string => {
        const userTeams = new TeamsService(getRunHandle()).listTeams(userId || 'local-user').map((team) => team.id);
        const teamIds = agent.teamId ? [agent.teamId] : userTeams;
        return getMcpAuthService().issue(userId || 'local-user', {
          name: `${label}:daxe`,
          scopes: ['read', 'write'],
          ...(teamIds.length > 0 ? { teamIds } : { personal: true }),
          binding: 'local',
          ttlSeconds: 30 * 24 * 3600,
        }).token;
      };

      const upsertJsonMcp = (configPaths: string[], urlField: 'serverUrl' | 'url', extra: Record<string, unknown>, label: string): void => {
        let cachedToken: string | null = null;
        for (const candidate of configPaths) {
          if (!existsSync(candidate)) continue;
          try {
            const raw = readFileSync(candidate, 'utf8').trim();
            if (!raw) continue;
            const loaded = JSON.parse(raw) as { mcpServers?: { daxe?: { headers?: { Authorization?: string } } } };
            const auth = loaded?.mcpServers?.daxe?.headers?.Authorization;
            if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length > 16) {
              cachedToken = auth.slice(7).trim();
              break;
            }
          } catch { /* ignore */ }
        }
        for (const configPath of configPaths) {
          let parsed: Record<string, unknown> = {};
          if (existsSync(configPath)) {
            const raw = readFileSync(configPath, 'utf8').trim();
            if (raw) {
              try {
                const loaded = JSON.parse(raw) as unknown;
                if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
                  parsed = loaded as Record<string, unknown>;
                }
              } catch {
                if (repair) throw new Error('无法解析客户端配置');
                continue;
              }
            }
          }
          const servers = (parsed['mcpServers'] && typeof parsed['mcpServers'] === 'object' && !Array.isArray(parsed['mcpServers']))
            ? { ...(parsed['mcpServers'] as Record<string, unknown>) }
            : {};
          const existing = servers['daxe'] as Record<string, unknown> | undefined;
          const existingAuth = typeof (existing?.['headers'] as { Authorization?: unknown } | undefined)?.Authorization === 'string'
            ? (existing?.['headers'] as { Authorization: string }).Authorization
            : '';
          if (existing?.['disabled'] === true || existing?.['enabled'] === false) {
            if (repair) throw new Error('MCP 已停用');
            continue;
          }
          checkGrant(existingAuth.startsWith('Bearer ') ? existingAuth.slice(7) : cachedToken);
          if (existing?.[urlField] === endpoint && existingAuth.startsWith('Bearer ') && existingAuth.length > 16) continue;
          if (repair && existingAuth.startsWith('Bearer ')) cachedToken = existingAuth.slice(7);
          cachedToken ??= issueToken(label);
          servers['daxe'] = {
            ...existing,
            ...extra,
            [urlField]: endpoint,
            headers: { ...(existing?.['headers'] as Record<string, unknown>), Authorization: `Bearer ${cachedToken}` },
          };
          parsed['mcpServers'] = servers;
          mkdirSync(dirname(configPath), { recursive: true });
          saveConfig(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
        }
      };

      const upsertManagedBlock = (
        filePath: string,
        beginMarker: string,
        endMarker: string,
        buildBlock: (token: string) => string,
        label: string,
      ): void => {
        const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
        const blockRe = new RegExp(`${beginMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
        const existingBlock = blockRe.exec(current)?.[0] ?? '';
        const tokenMatch = /Bearer\s+([^\s"']+)/.exec(existingBlock);
        const existingToken = tokenMatch?.[1] && tokenMatch[1].length > 12 ? tokenMatch[1] : null;
        if (/^\s*(?:enabled\s*=\s*false|disabled\s*:\s*true)\b/m.test(existingBlock)) {
          if (repair) throw new Error('MCP 已停用');
          return;
        }
        checkGrant(existingToken);
        if (existingBlock && existingBlock.includes(endpoint) && existingToken) return;
        const token = existingToken ?? issueToken(label);
        const nextBlock = `${beginMarker}\n${buildBlock(token)}\n${endMarker}`;
        const updated = existingBlock
          ? current.replace(blockRe, nextBlock)
          : `${current.trimEnd()}${current.trim() ? '\n\n' : ''}${nextBlock}\n`;
        mkdirSync(dirname(filePath), { recursive: true });
        saveConfig(filePath, updated);
      };

      if (agent.adapterType === 'antigravity') {
        upsertJsonMcp(
          [
            join(homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
            join(homedir(), '.gemini', 'config', 'mcp_config.json'),
          ],
          'serverUrl',
          {},
          'antigravity',
        );
        if (!repair) installClientMcpRouting('antigravity', join(homedir(), '.gemini', 'config'), true);
      } else if (agent.adapterType === 'claude') {
        upsertJsonMcp([join(homedir(), '.claude.json')], 'url', { type: 'http' }, 'claude');
        if (!repair) installClientMcpRouting('claude', env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude'), true);
      } else if (agent.adapterType === 'gemini') {
        upsertJsonMcp([join(homedir(), '.gemini', 'settings.json')], 'url', {}, 'gemini');
        if (!repair) installClientMcpRouting('gemini', join(env['GEMINI_CLI_HOME'] || homedir(), '.gemini'), true);
      } else if (agent.adapterType === 'codex') {
        const codexHome = env['CODEX_HOME'] || join(homedir(), '.codex');
        upsertManagedBlock(
          join(codexHome, 'config.toml'),
          '# BEGIN Daxe MCP (managed)',
          '# END Daxe MCP (managed)',
          (token) => `[mcp_servers.daxe]\nurl = "${endpoint}"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
          'codex',
        );
        if (!repair) installClientMcpRouting('codex', codexHome, true);
      } else if (agent.adapterType === 'dsh') {
        const dshHome = env['DSH_HOME'] || join(homedir(), '.dsh');
        upsertManagedBlock(
          join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
          '# BEGIN Daxe MCP (managed)',
          '# END Daxe MCP (managed)',
          (token) => [
            '- insert:',
            '    - id: daxe-mcp',
            '      name: "@deepseek-ai/dsh-mcp-client"',
            '      config:',
            '        serverName: daxe',
            '        transport: streamable-http',
            `        url: "${endpoint}"`,
            '        headers:',
            `          Authorization: "Bearer ${token}"`,
          ].join('\n'),
          'dsh',
        );
        if (!repair) installClientMcpRouting('dsh', dshHome, true);
      } else if (agent.platformId === 'grok') {
        const grokHome = env['GROK_HOME'] || join(homedir(), '.grok');
        upsertManagedBlock(
          join(grokHome, 'config.toml'),
          '# BEGIN Daxe MCP (managed)',
          '# END Daxe MCP (managed)',
          (token) => `[mcp_servers.daxe]\nurl = "${endpoint}"\nheaders = { Authorization = "Bearer ${token}" }`,
          'grok',
        );
        if (!repair) installClientMcpRouting('grok', grokHome, true);
      } else if (agent.platformId === 'trae') {
        const workspace = traeWorkspace(agent.cwd);
        // TAN-11242：Trae CLI 2.0 与 IDE 都会读取项目根 `.trae/mcp.json`。
        // 只合并 daxe 这一项，保留同文件其它 MCP 服务、字段与用户令牌。
        upsertJsonMcp([join(workspace, '.trae', 'mcp.json')], 'url', {}, 'trae');
        // 修复/对账都要补齐 MCP 优先路由规则；受管标记块不会覆盖用户规则。
        installClientMcpRouting('trae', workspace, true);
      }
      return changed ? '已更新本机 MCP 地址，请在客户端重载工具。' : '已复查本机配置，工具是否生效以客户端回报为准。';
    } catch (error) {
      if (throwOnError) throw error;
      if (repair) return '无法自动恢复 MCP，请确认客户端配置和授权。';
      app.log.warn({ err: error, adapterType: agent.adapterType }, '自动写入本机智能体 MCP 配置失败');
    }
  };
  const nativeChatMcp = (agent: AgentRecord, supportsNativeMemory: boolean) => {
    if (automaticNativeMcp(agent)) return true;
    if (!supportsNativeMemory || env['DAEX_ENABLE_LOCAL_MCP'] !== '1' || agent.deviceId || agent.scope === 'remote') return false;
    try {
      return JSON.parse(agent.adapterConfig || '{}')?.runtime?.mcpChannel !== 'none';
    } catch { return false; }
  };
  const nativeMcpTools = (teamId: string | undefined, teamMemory: boolean, write: boolean) =>
    Object.keys(MCP_TOOL_POLICIES).filter((tool) =>
      !['revoke_current_credential', 'delete_issue_permanently', 'approve_issue', 'apply_dispatch_plan'].includes(tool) &&
      (teamId || PERSONAL_MODE_TOOLS.has(tool)) &&
      (tool !== 'search_team_memory' || teamMemory) && (tool !== 'save_team_memory' || write));

  if (env['ELECTRON_RUN_AS_NODE'] === '1') {
    // Only the desktop entry point or an explicitly isolated fixture may manage client hooks.
    const bridge = options.nativeMemoryHome ? nativeBridge({
      db: () => getRunHandle(), memory: () => agentMemory, access: conversationScope, context: projectContext,
      personal: async (userId, query) => {
        const teamId = personalMemoryWorkspace(userId);
        const rows = await agentMemory.search(teamId, query, 2, { teamId, userId });
        return rows.map(row => row.content);
      },
      log: message => app.log.info(message),
      background: (key, task) => backgroundTasks.enqueue(key, task, { minIntervalMs: 5_000, coalesceLatest: true }),
    }, env, options.nativeMemoryHome) : undefined;
    app.route<{ Params: { id: string }; Body: { confirm?: boolean; fingerprint?: string } }>({
      method: ['GET', 'POST'], url: '/api/agents/:id/memory/codex-hook',
      handler: async (request, reply) => {
        const { id } = request.params;
        const user = agentAccount(request);
        const root = bridge?.codexRoot(user, id);
        if (!root || !isDesktopRequest(request) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) ||
            !requestAgentIds(request).has(id)) throw appError('FORBIDDEN', '仅限本机已授权的 Codex 智能体');
        const write = request.method === 'POST';
        const fingerprint = request.body?.fingerprint;
        if (write && (request.body?.confirm !== true || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint))) {
          throw appError('VALIDATION_ERROR', '请先核对并确认 Codex 记忆钩子');
        }
        reply.header('Cache-Control', 'no-store');
        try {
          return await reviewCodexHook(root, id, write ? fingerprint : undefined, () => bridge?.codexRoot(user, id) === root);
        } catch {
          throw appError('VALIDATION_ERROR', '未能核对 Codex 记忆钩子，请检查本机 CLI 和钩子设置后重试');
        }
      },
    });
    app.addHook('onListen', async () => {
      await bridge?.start().catch(() => app.log.warn('原生记忆服务启动失败'));
    });
    app.addHook('onSend', async (request, reply, payload) => {
      if (bridge && reply.statusCode < 400 && isDesktopRequest(request) &&
          ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) &&
          /^\/api\/(agents|agent-memory|auth|teams)(?:[/?]|$)/.test(request.url)) {
        const user = request.url.split('?')[0] === '/api/auth/logout' ? 'local-user' : agentAccount(request);
        bridge.reconcile(user, request.method !== 'GET');
      }
      return payload;
    });
    const sync = conversationSync(() => getRunHandle(), () => agentMemory, env, conversationScope, message => app.log.debug(message));
    let synchronization: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const start = () => {
      synchronization = backgroundTasks.enqueue('memory:conversation-sync', () => sync.run(), { minIntervalMs: 5_000 })
        .catch(() => app.log.debug('会话记忆同步暂不可用'))
        .finally(() => {
          if (!stopped) timer = setTimeout(start, sync.hasBacklog() ? 12_000 : 60_000).unref();
        });
    };
    app.addHook('onListen', async () => { start(); });
    app.addHook('preClose', async () => {
      stopped = true;
      clearTimeout(timer);
      await bridge?.close();
      sync.stop();
      await synchronization;
      await backgroundTasks.drain();
    });
  }
  registerMemoryRelayRoutes(app, { db: () => getRunHandle() });

  // TAN-11171：MCP 巡检实例。懒建，避免基础路由建库；快照只存状态，不存凭据。
  let mcpPatrol: McpPatrolService | undefined;
  let mcpRecovery: McpRecoveryService | undefined;
  let mcpDispatchGate: McpDispatchGate | undefined;
  const mcpLocalEndpoint = (): string => {
    const address = app.server.address();
    const port = typeof address === 'object' && address && 'port' in address ? address.port : config.port;
    return `http://127.0.0.1:${port}/api/mcp`;
  };
  /**
   * 从配置里缓存的令牌反查身份：有效期/撤销/范围以 McpAuthService 为准。
   * 只返回分类结果，错误原文不进入快照。
   */
  const patrolCredentialIds = new Map<string, string>();
  const patrolCredential = (
    token: string,
    agent: { id: string; teamId: string | null; ownerUserId: string | null },
  ): McpCredentialEvidence => {
    patrolCredentialIds.delete(agent.id);
    try {
      const actor = getMcpAuthService().resolve(`Bearer ${token}`);
      if (actor.kind !== 'user') return { state: 'scope_denied', detail: '凭据类型不支持本机巡检' };
      if (actor.binding && actor.binding !== 'local') return { state: 'scope_denied', detail: '凭据不是本机绑定' };
      if (agent.ownerUserId && actor.id !== agent.ownerUserId) {
        return { state: 'scope_denied', detail: '凭据属于其他账号' };
      }
      if (agent.teamId && !actor.teamIds.includes(agent.teamId)) {
        return { state: 'scope_denied', detail: '凭据缺少该团队的授权范围' };
      }
      if (!actor.credentialId || actor.binding !== 'local') return { state: 'ok', detail: null };
      patrolCredentialIds.set(agent.id, actor.credentialId);
      const call = getMcpAuthHandle().sqlite.prepare(`SELECT created_at AS at FROM mcp_call_audit
        WHERE actor_id = ? AND actor_type = 'user' AND auth_method = 'mcp_token' AND credential_id = ?
          AND method = 'tools/call' AND outcome = 'allowed' AND status_code = 200 AND tool <> ''
          AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
        .get(actor.id, actor.credentialId, new Date(Date.now() - 86_400_000).toISOString()) as { at: string } | undefined;
      return { state: 'ok', detail: null, lastToolCallAt: call?.at ?? null };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/撤销/.test(message)) return { state: 'revoked', detail: '凭据已撤销' };
      if (/过期/.test(message)) return { state: 'expired', detail: '凭据已过期' };
      if (/团队/.test(message)) return { state: 'scope_denied', detail: '团队授权已失效' };
      return { state: 'invalid', detail: '凭据无效' };
    }
  };
  const getMcpPatrol = (): McpPatrolService => {
    if (mcpPatrol) return mcpPatrol;
    const db = () => getRunHandle();
    mcpPatrol = new McpPatrolService({
      db,
      env,
      now: options.mcpPatrol?.now,
      intervalMs: options.mcpPatrol?.intervalMs,
      maxConcurrency: options.mcpPatrol?.maxConcurrency,
      retryBaseMs: options.mcpPatrol?.retryBaseMs,
      expectedEndpoint: mcpLocalEndpoint,
      readConfig: (adapterType, agent) =>
        readManagedMcpConfig(adapterType, {
          env,
          expectedEndpoint: mcpLocalEndpoint(),
          workspace: adapterType === 'trae' ? traeWorkspace(agent?.cwd) : undefined,
        }),
      resolveCredential: patrolCredential,
      probe: options.mcpPatrol?.probe,
      renewCredential: ({ agent, token, expiresAt }) => {
        try {
          return getMcpRecovery().renewCredentialIfDue(token, { agentId: agent.id, expiresAt });
        } catch {
          return { renewed: false, expiresAt };
        }
      },
      autoRecover: (snapshot) => {
        if (!mcpPatrolEnabled() || recoveryStopReason(snapshot.reason)) return;
        if (!recoveryCanRepair(snapshot.reason) && snapshot.state !== 'awaiting_reload') return;
        getMcpRecovery().request(snapshot.agentId, 'interval');
      },
      log: {
        debug: (message, detail) => app.log.debug(detail ?? {}, message),
        warn: (message, detail) => app.log.warn(detail ?? {}, message),
      },
    });
    // 状态矩阵按同一份库路径读取；库未就绪时跳过，等首次请求再登记。
    try {
      setActiveMcpPatrol(mcpPatrol, db().path);
    } catch {
      /* 懒建阶段库还不存在，不阻塞启动。 */
    }
    return mcpPatrol;
  };
  const mcpPatrolEnabled = () =>
    options.mcpPatrol?.enabled ?? (env['DAEX_ENABLE_LOCAL_MCP'] === '1' && env['NODE_ENV'] !== 'test');

  /**
   * TAN-11173（M03）：受管配置恢复。配置写入仍复用本机安装逻辑（只改 Daxe 段），
   * 这里负责备份、回滚、凭据预续期与限次退避。
   */
  const getMcpRecovery = (): McpRecoveryService => {
    if (mcpRecovery) return mcpRecovery;
    mcpRecovery = new McpRecoveryService({
      env,
      patrol: () => (mcpPatrolEnabled() ? getMcpPatrol() : undefined),
      loadAgent: (agentId) => {
        try {
          const row = getRunHandle().sqlite.prepare(
            `SELECT id, platform_id AS platformId, adapter_type AS adapterType, device_id AS deviceId, enabled,
                    team_id AS teamId, owner_user_id AS ownerUserId, scope, cwd,
                    adapter_config AS adapterConfig
               FROM agents WHERE id = ?`,
          ).get(agentId) as McpRecoveryAgent | undefined;
          if (!row) return undefined;
          return row.platformId === 'trae' && row.adapterType === 'acp' && !row.cwd?.trim()
            ? { ...row, cwd: traeWorkspace() }
            : row;
        } catch {
          return undefined;
        }
      },
      readConfig: (adapterType, agent) =>
        readManagedMcpConfig(adapterType, {
          env,
          expectedEndpoint: mcpLocalEndpoint(),
          workspace: adapterType === 'trae' ? traeWorkspace(agent?.cwd) : undefined,
        }),
      repairConfig: (agent, reason) => {
        if (agent.deviceId || agent.scope !== 'local') {
          return { ok: false, note: '远程设备的配置不能在本地改写' };
        }
        const note = ensureLocalAgentMcp(
          {
              id: agent.id,
              adapterType: agent.adapterType,
              platformId: agent.platformId,
              deviceId: agent.deviceId,
              enabled: true,
              teamId: agent.teamId,
              cwd: agent.cwd,
          },
          agent.ownerUserId || 'local-user',
          true,
          true,
        );
        return { ok: true, note: note ?? `已修复受管配置（${reason}）` };
      },
      credential: {
        inspect: (token) => getMcpAuthService().inspectCredential(token),
        renew: (token, ttlSeconds) => getMcpAuthService().renewCredential(token, ttlSeconds),
        restore: (credentialId, previousExpiresAt) =>
          getMcpAuthService().restoreCredentialExpiry(credentialId, previousExpiresAt),
      },
      backupDir: (() => {
        try {
          return join(dirname(getRunHandle().path), 'mcp-backups');
        } catch {
          return null;
        }
      })(),
      log: {
        warn: (message, detail) => app.log.warn(detail ?? {}, message),
      },
    });
    return mcpRecovery;
  };

  const getMcpDispatchGate = (): McpDispatchGate => {
    if (mcpDispatchGate) return mcpDispatchGate;
    mcpDispatchGate = new McpDispatchGate({
      loadIssue: (issueId) => {
        try {
          return getRunHandle().sqlite.prepare(
            'SELECT id, title, description FROM issues WHERE id = ?',
          ).get(issueId) as { id: string; title: string; description: string | null } | undefined;
        } catch {
          return undefined;
        }
      },
      patrol: () => (mcpPatrolEnabled() ? getMcpPatrol() : undefined),
      recovery: () => (mcpPatrolEnabled() ? getMcpRecovery() : undefined),
    });
    return mcpDispatchGate;
  };

  if ((env['ELECTRON_RUN_AS_NODE'] === '1' || env['DAEX_ENABLE_LOCAL_MCP'] === '1') && env['NODE_ENV'] !== 'test') {
    let relayStopped = false;
    let relayTimer: ReturnType<typeof setTimeout> | undefined;
    const pollRelay = () => {
      if (relayStopped) return;
      void syncLocalMemoryRelaysOnce({ db: () => getRunHandle(), memory: () => agentMemory })
        .catch(() => {})
        .finally(() => {
          if (!relayStopped) relayTimer = setTimeout(pollRelay, 20_000).unref();
        });
    };
    app.addHook('onListen', async () => { pollRelay(); });
    let lastMcpAuditAt = 0;
    const reconcileLocalAgentMcps = (force = false) => {
      if (relayStopped) return;
      const now = Date.now();
      if (!force && now - lastMcpAuditAt < 10_000) return;
      lastMcpAuditAt = now;
      try {
        const rows = getRunHandle().sqlite.prepare(
          `SELECT id, adapter_type AS adapterType, platform_id AS platformId, cwd,
                  device_id AS deviceId, enabled, team_id AS teamId, owner_user_id AS ownerUserId
           FROM agents WHERE enabled = 1 AND device_id IS NULL
             AND (adapter_type IN ('antigravity', 'codex', 'dsh', 'claude', 'gemini')
               OR (adapter_type = 'acp' AND platform_id IN ('grok', 'trae')))`,
        ).all() as Array<{
          id: string; adapterType: string; platformId: string | null; cwd: string | null;
          deviceId: string | null; enabled: number; teamId: string | null; ownerUserId: string | null;
        }>;
        for (const row of rows) {
          ensureLocalAgentMcp(
            {
              id: row.id, adapterType: row.adapterType, platformId: row.platformId, cwd: row.cwd,
              deviceId: row.deviceId, enabled: Boolean(row.enabled), teamId: row.teamId,
            },
            row.ownerUserId || 'local-user',
          );
        }
      } catch {
        // 不阻塞主流程
      }
    };
    let mcpAuditTimer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onListen', async () => {
      // 写配置是本地文件操作，但仍放到下一拍，服务就绪不等待任何智能体。
      setImmediate(() => reconcileLocalAgentMcps(true));
      mcpAuditTimer = setInterval(() => reconcileLocalAgentMcps(true), 5 * 60_000);
      mcpAuditTimer.unref();
      if (mcpPatrolEnabled()) {
        try {
          getMcpPatrol().start();
        } catch {
          // 巡检不可用不能拖垮启动；等首次请求再懒建。
          app.log.warn('MCP 巡检启动失败，等待按需触发');
        }
      }
    });
    app.addHook('onSend', async (request, _reply, payload) => {
      if (!request.url.endsWith('/health-check') && /^\/api\/(agents|chat|runs|dispatch)(?:[/?]|$)/.test(request.url)) {
        reconcileLocalAgentMcps(false);
      }
      // 接入/重连/升级后补一次 MCP 巡检；同智能体并发由巡检自己合并。
      if (mcpPatrolEnabled() && /^(POST|PATCH|PUT)$/.test(request.method)) {
        const pathname = request.url.split('?')[0] ?? '';
        const match = /^\/api\/agents\/([^/]{1,128})(?:\/(probe|enabled))?$/.exec(pathname);
        const triggering = match && (match[2] === 'probe' || match[2] === 'enabled' || request.method === 'PATCH');
        if (triggering && match?.[1]) {
          try {
            void getMcpPatrol()
              .check(
                decodeURIComponent(match[1]),
                match[2] === 'probe' ? 'reconnect' : match[2] === 'enabled' ? 'connect' : 'upgrade',
              )
              .catch(() => app.log.debug('MCP 巡检触发失败'));
          } catch {
            app.log.debug('MCP 巡检尚未就绪');
          }
        }
      }
      return payload;
    });
    app.addHook('preClose', async () => {
      relayStopped = true;
      clearTimeout(relayTimer);
      clearInterval(mcpAuditTimer);
      // 退出时同时清掉进程内共享实例，避免同进程新建的 app/测试读到已停止的旧巡检。
      if (mcpPatrol) {
        mcpPatrol.stop();
        setActiveMcpPatrol(undefined, undefined);
      }
    });
  }

  const managedCodexToken = env['ELECTRON_RUN_AS_NODE'] === '1' && env['DAEX_ENABLE_LOCAL_MCP'] === '1'
    ? env['DAEX_DESKTOP_CODEX_MCP_TOKEN'] : undefined;
  const managedCodexAgent = (): AgentRecord | undefined => {
    if (!managedCodexToken) return;
    const rows = getRunHandle().sqlite.prepare(
      `SELECT id, platform_id AS platformId, adapter_type AS adapterType, adapter_config AS adapterConfig, args, command, cwd,
              device_id AS deviceId, team_id AS teamId, env, enabled, model_ref AS modelRef
       FROM agents WHERE adapter_type = 'codex' AND enabled = 1 AND device_id IS NULL
       AND (cwd IS NULL OR trim(cwd) = '')`,
    ).all() as unknown as AgentRecord[];
    const eligible = rows.filter(automaticNativeMcp);
    // The built-in workspace is shared. Never silently pick a team when
    // multiple registrations could own that workspace.
    return eligible.length === 1 ? eligible[0] : undefined;
  };
  const resolveManagedCodex = (): McpIdentity => {
    const agent = managedCodexAgent();
    if (!agent) throw appError('FORBIDDEN', '本机工作目录未绑定唯一的 Codex 智能体');
    const teamId = agent.teamId ?? undefined;
    const userId = 'local-user';
    if (teamId && !can(resolveRole(getRunHandle(), teamId, userId), 'team.read')) {
      throw appError('FORBIDDEN', '本机身份没有绑定团队的访问权限');
    }
    let teamMemory = false;
    let writeMemory = false;
    if (teamId && agentMemory.status(teamId).configured) {
      try {
        const access = memoryConnections.assertAllowed({ id: agent.id, teamId });
        teamMemory = true;
        writeMemory = access.writePolicy === 'read_write' && can(resolveRole(getRunHandle(), teamId, userId), 'issue.write');
      } catch { /* Team MCP remains usable when Daxe Memory is unavailable. */ }
    }
    return {
      kind: 'agent', id: agent.id, displayName: '本机 Codex', authMethod: 'worker_key',
      credentialId: null, scopes: teamId ? ['read', 'write'] : ['read'],
      teamIds: teamId ? [teamId] : [], binding: 'local', personal: !teamId,
      actingUserId: userId, allowedTools: nativeMcpTools(teamId, teamMemory, writeMemory),
    };
  };
  let managedWorkspaceSetup: Promise<boolean> | undefined;
  const prepareManagedWorkspace = () => {
    if (managedWorkspaceSetup) return managedWorkspaceSetup;
    const agent = managedCodexAgent();
    if (!agent) return;
    managedWorkspaceSetup = Promise.resolve().then(() =>
      nativeChatProvider(getRunHandle(), agent, env)?.trustManagedWorkspace?.() ?? false,
    ).then((ready) => {
      if (!ready) managedWorkspaceSetup = undefined;
      return ready;
    }).catch(() => {
      managedWorkspaceSetup = undefined;
      app.log.warn('本机 Codex 工作目录的 MCP 配置尚未就绪');
      return false;
    });
    return managedWorkspaceSetup;
  };
  app.addHook('onListen', async () => { prepareManagedWorkspace(); });
  const checkManagedMcp = async () => {
    const address = app.server.address();
    if (!managedCodexToken || !address || typeof address === 'string') return false;
    const url = `http://127.0.0.1:${address.port}/api/mcp`;
    const path = join(dirname(getRunHandle().path), '..', 'connections', 'codex-local.json');
    try {
      const descriptor = JSON.parse(await readFile(path, 'utf8')) as { url?: string; token?: string };
      if (descriptor.url !== url || descriptor.token !== managedCodexToken || !await prepareManagedWorkspace()) return false;
      const check = await discoverMcpEndpoint(url, managedCodexToken, 'local');
      return check.ok && check.tools.includes('get_workspace_info');
    } catch {
      return false;
    }
  };
  const agentMemoryAccess = (identity: McpIdentity, options: { write?: boolean } = {}) =>
    identity.kind === 'agent' && identity.teamIds.length === 1
      ? memoryConnections.assertAllowed(
          { id: identity.id, teamId: identity.teamIds[0]! },
          options,
        )
      : null;
  if (env['DAEX_ENABLE_LOCAL_MCP'] === '1') {
    registerLocalMcpRoutes(app, {
      runs: () => getRunService(),
      patrol: () => getPatrol(),
      delegation: getMcpDelegation,
      studio: {
        runtime: getStudioManager,
        scaffolder: () => getStudioScaffolderService(),
        templates: () => getStudioTemplateMarketService(),
        screenshots: () => studioScreenshotService,
        deployRepo: () => studioDeployRepo,
      },
      onConnect: seedMcpDelegationMemory,
      commonMemory: env['ELECTRON_RUN_AS_NODE'] === '1',
      db: getMcpAuthHandle,
      dispatcher: () => getDispatcherService(),
      memory: () => agentMemory,
      agentMemory: agentMemoryAccess,
      verifyUser: (accessToken) => {
        const { user } = authService().me(accessToken);
        return { userId: user.id, displayName: user.name };
      },
      countUserTeams: (actor) => new TeamsService(getDemoHandle()).listTeams(actor.userId).length,
      resolveIdentity: (authorization) => {
        const header = typeof authorization === 'string' ? /^Bearer (\S+)$/i.exec(authorization)?.[1] : undefined;
        if (header && header === managedCodexToken) return resolveManagedCodex();
        return (header ? nativeMemoryLeases.get(header) : undefined) ?? getMcpAuthService().resolve(authorization);
      },
      authorizeTool: (identity, tool, args) => {
        getMcpAuthService().authorizeTool(identity, tool, args);
      },
      revokeOwnCredential: (identity) => getMcpAuthService().revokeOwn(identity),
      getTeam: (teamId) => {
        const row = getMcpAuthHandle().sqlite
          .prepare('SELECT id, name, key FROM teams WHERE id = ?')
          .get(teamId) as { id: string; name: string; key: string } | undefined;
        return row ?? null;
      },
      audit: (entry) => {
        writeMcpAudit(getMcpAuthHandle(), entry);
        if (!mcpPatrol || entry.method !== 'tools/call' || entry.outcome !== 'allowed' || !entry.tool) return;
        for (const [id, credentialId] of [...patrolCredentialIds]) {
          if (credentialId === entry.identity?.credentialId && mcpPatrol.snapshot(id)?.state !== 'healthy') {
            void mcpPatrol.checkAfterReport(id).catch(() => app.log.debug('工具调用后复查失败'));
          }
        }
      },
      trustForwardedProto: env['DAEX_MCP_TRUST_PROXY'] === '1',
      remoteEnabled: () => env['DAEX_MCP_REMOTE_ENABLED'] === '1',
    });
  }
  // 团队/成员/角色/邀请（TAN-9889）：与 auth 共用库。
  // 身份：优先 M7-1 access token（AuthService.me 校验签名/会话/归属）；
  // 无 token 时回退到本地占位用户 local-user，支持桌面本地模式免登录创建团队。
  // 生产环境不回退，仍要求真实登录。团队主页资源复用同一身份解析。
  const resolveTeamActor = (accessToken: string, request?: FastifyRequest): string => {
    if (accessToken.trim()) {
      try {
        return authService().me(accessToken).user.id;
      } catch (error) {
        if (error instanceof AuthError) {
          // TAN-11176：团队接口也必须保留 TOKEN_EXPIRED，云端刷新器才能续期重放。
          if (error.code === 'TOKEN_EXPIRED') {
            throw new TeamError('TOKEN_EXPIRED', error.message, 401);
          }
          throw new TeamError('UNAUTHORIZED', error.message, error.status);
        }
        throw error;
      }
    }
    if (env['ELECTRON_RUN_AS_NODE'] === '1' && config.authEnabled && request?.headers['x-daex-token'] === config.authToken) return 'local-user';
    if (env['NODE_ENV'] === 'production') throw new TeamError('UNAUTHORIZED', '请先登录', 401);
    return 'local-user';
  };
  registerTeamRoutes(app, {
    service: () => new TeamsService(getDemoHandle()),
    // TAN-11005：层级与继承复用同一套成员/角色校验，不另立权限体系。
    hierarchy: () => new TeamHierarchyService(getDemoHandle(), new TeamsService(getDemoHandle())),
    authenticate: resolveTeamActor,
    mailer: () => authMailer,
    isProduction: () => env['NODE_ENV'] === 'production',
  });
  registerTeamResourceRoutes(app, {
    service: () => new TeamResourceService(getDemoHandle(), new TeamsService(getDemoHandle())),
    authenticate: resolveTeamActor,
  });
  // TAN-11178：自动同步状态面板。状态接口只读本机 worker，不接受浏览器直连云端。
  registerAutoSyncRoutes(app, {
    worker: getAutoSyncWorker,
    authorize: (request) => {
      if (!config.authEnabled) return true;
      if (isDesktopRequest(request as FastifyRequest)) return true;
      const header = request.headers.authorization;
      const token =
        typeof header === 'string' && header.startsWith('Bearer ')
          ? header.slice('Bearer '.length).trim()
          : '';
      if (!token) return false;
      try {
        authService().me(token);
        return true;
      } catch {
        return false;
      }
    },
  });
  if (desktopCloudEnabled) {
    registerDesktopCloudRoutes(app, {
      manager: getDesktopCloudManager,
      authorize: (request) => {
        if (!config.authEnabled) return true;
        if (isDesktopRequest(request)) return true;
        const localToken = request.headers['x-daex-token'];
        if (
          typeof localToken === 'string' &&
          config.authToken &&
          localToken === config.authToken
        ) {
          return true;
        }
        const header = request.headers.authorization;
        const token =
          typeof header === 'string' && header.startsWith('Bearer ')
            ? header.slice('Bearer '.length).trim()
            : '';
        if (!token) return false;
        try {
          authService().me(token);
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  const authMailer = options.auth?.mailer ?? createMailer();
  registerAuthRoutes(app, {
    service: authService,
    mailer: () => authMailer,
    ...(centralAuthBaseUrl
      ? { centralAuthBaseUrl }
      : {}),
    ...(cloudSession ? { cloudSession } : {}),
    ...(options.auth?.rateLimits ? { rateLimits: options.auth.rateLimits } : {}),
    ...(options.auth?.now ? { now: options.auth.now } : {}),
  });
  registerAdminUserRoutes(app, {
    db: getIssueHandle,
    auth: () => authService(),
    ...(env['ELECTRON_RUN_AS_NODE'] === '1' && centralAuthBaseUrl && env['DAEX_CLOUD_MODE'] !== '1' ? {
      forwardFeedback: async (request, body) => {
        if (!isDesktopRequest(request) || !cloudSession) return null;
        return cloudSession.requestWithAuth('/api/feedback', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(12_000), redirect: 'error',
        });
      },
    } : {}),
    adminEmails: () =>
      (env['DAEX_ADMIN_EMAILS'] ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
  });
  // TAN-11118 / F01：技术论坛。公开读、作者私有版本与论坛审核使用独立路由树；
  // 论坛角色在服务端重新解析，不复用团队 ACL，也不授予主站后台权限。
  registerForumRoutes(app, {
    db: getIssueHandle,
    auth: () => authService(),
    ...(options.auth?.now ? { now: options.auth.now } : {}),
  });
  app.addHook('onClose', async () => {
    if (authHandle && authHandle !== options.dbHandle) {
      closeDatabase(authHandle);
      authHandle = undefined;
    }
  });

  // 设备注册/配对/反向隧道（M8-1 / AND-4）：WS 插件必须先注册，再在子插件里挂路由。
  let deviceHandle: DbHandle | undefined;
  let deviceLeasesRecovered = false;
  const ensureDeviceHandle = (): DbHandle => {
    if (!deviceHandle) {
      deviceHandle = options.dbHandle ?? openDatabase(resolveDbPath(env));
      migrateDatabase(deviceHandle);
    }
    return deviceHandle;
  };
  const devices = (): DeviceService => {
    const service = new DeviceService(ensureDeviceHandle(), {
      ...(options.devices?.now ? { now: options.devices.now } : {}),
      ...(options.devices?.pairingTtlMs ? { pairingTtlMs: options.devices.pairingTtlMs } : {}),
      ...(options.devices?.leaseTtlMs ? { leaseTtlMs: options.devices.leaseTtlMs } : {}),
    });
    // AND-4：租约持久化后，进程重启时没有 TunnelRegistry 可对应；首次取服务时清理孤儿租约。
    if (!deviceLeasesRecovered) {
      deviceLeasesRecovered = true;
      service.recoverOrphanedLeases();
    }
    return service;
  };
  const tunnelRegistry = options.devices?.registry ?? new TunnelRegistry();
  const tunnelTickets = new TunnelTicketStore(options.devices?.now);
  // 管理接口鉴权：dashboard 静态 token 或 M7 用户 JWT（审计归属 owner）。
  const authorizeDeviceManager = (request: {
    headers: Record<string, unknown>;
  }): { ownerId: string; teamId: string | null; teamIds: readonly string[] } | null => {
    const staticToken = request.headers['x-daex-token'];
    if (
      typeof staticToken === 'string' &&
      config.authToken &&
      staticToken === config.authToken
    ) {
      return { ownerId: 'dashboard', teamId: null, teamIds: [] };
    }
    const header = request.headers['authorization'];
    if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header)) {
      try {
        const me = authService().me(header.replace(/^Bearer\s+/i, ''));
        const db = ensureDeviceHandle();
        // M7-2：JWT + x-daex-team，且必须是该 team 的成员才生效（防伪造团队越权）。
        const requested = request.headers['x-daex-team'];
        if (typeof requested === 'string' && requested.trim()) {
          const row = db.sqlite
            .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
            .get(requested.trim(), me.user.id) as { role: string } | undefined;
          if (row) {
            return { ownerId: me.user.id, teamId: requested.trim(), teamIds: [requested.trim()] };
          }
        }
        // 未指定团队时，手机/桌面默认可见自己所属全部团队的设备与个人设备。
        const rows = db.sqlite
          .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ? ORDER BY created_at')
          .all(me.user.id) as Array<{ teamId: string }>;
        return {
          ownerId: me.user.id,
          teamId: null,
          teamIds: rows.map((row) => row.teamId).filter(Boolean),
        };
      } catch {
        return null;
      }
    }
    return null;
  };
  // 回显 daex.device.<token> 子协议，浏览器/Node WS 客户端才能完成握手。
  app.register(websocket, {
    options: {
      handleProtocols: (protocols: Set<string>) => protocols.values().next().value ?? false,
    },
  });
  app.register(async (instance) => {
    registerDeviceAgentRoutes(instance, {
      service: devices,
      authorize: options.devices?.authorize ?? authorizeDeviceManager,
      registry: tunnelRegistry,
    });
    registerDeviceRoutes(instance, {
      service: devices,
      registry: tunnelRegistry,
      tickets: tunnelTickets,
      authorize: options.devices?.authorize ?? authorizeDeviceManager,
      ...(options.devices?.now ? { now: options.devices.now } : {}),
    });
    registerDeviceTunnelRoutes(instance, {
      service: devices,
      registry: tunnelRegistry,
      tickets: tunnelTickets,
      ...(options.devices?.now ? { now: options.devices.now } : {}),
    });
  });
  app.addHook('onClose', async () => {
    if (deviceHandle && deviceHandle !== options.dbHandle) {
      closeDatabase(deviceHandle);
      deviceHandle = undefined;
    }
  });

  // AND-15：云端会话。团队范围从 JWT + membership 推导，发送前校验设备租约与智能体连接。
  registerCloudChatRoutes(app, {
    tunnel: tunnelRegistry,
    db: getIssueHandle,
    auth: () => authService(),
    devices: () => devices(),
    ...(options.chatCloud?.now ? { now: options.chatCloud.now } : {}),
    ...(options.chatCloud?.bus ? { bus: options.chatCloud.bus } : {}),
    ...(options.chatCloud?.eventRetention
      ? { eventRetention: options.chatCloud.eventRetention }
      : {}),
    ...(options.chatCloud?.stream ? { stream: options.chatCloud.stream } : {}),
  });

  // 自然语言操作闭环（TAN-9857）：写工具统一过 M3-4 策略门禁。
  let chatHandle: DbHandle | undefined;
  const workBuddyLogin = new WorkBuddyLogin(safeEnv({ ...env }));
  registerNativeChatRoutes(app, {
    vault: getSecretVault,
    workBuddyLogin,
    db: getIssueHandle, isDesktopRequest, env, visibleAgentIds: requestAgentIds,
    ...(options.nativeCatalogPrewarm ? {
      prewarmCatalogs: true,
      ...(typeof options.nativeCatalogPrewarm === 'object' ? { prewarmDelayMs: options.nativeCatalogPrewarm.delayMs } : {}),
    } : {}),
    projectContext: async (request, agent, prompt) => {
      const userId = agent.teamId ? authorizeAgentTeam(request, agent.teamId, 'team.read') : agentAccount(request);
      const teamId = agent.teamId ?? personalMemoryWorkspace(userId);
      const { scope } = memoryConnections.assertAllowed({ id: agent.id, teamId });
      if (scope.userId !== userId || scope.connectionId || !getRunHandle().sqlite.prepare(
        'SELECT 1 FROM agents WHERE id=? AND owner_user_id=?').get(agent.id, userId)) return [];
      const project = identifyProject(projectCatalog(getRunHandle(), scope), prompt, '', agent.cwd ?? '');
      return project ? projectContext(project.teamId, userId, project.id, prompt, true) : [];
    },
    archiveMemory: (request, agent, snapshot) => {
      let userId: string;
      try { userId = agent.teamId ? authorizeAgentTeam(request, agent.teamId, 'team.read') : agentAccount(request); }
      catch { return; }
      // TAN-11223：原生会话回写按会话去重、节流，并入单并发后台队列，不阻塞聊天流。
      void backgroundTasks.enqueue(
        `memory:archive:${agent.id}:${snapshot.session.id}`,
        () => archiveNativeConversation(agent, snapshot, userId),
        // 归档快照是整份覆盖写：同一会话只保留最新快照，执行中收到的新快照补跑一次。
        { minIntervalMs: 10_000, coalesceLatest: true },
      )
        .catch(() => request.log.debug('原生会话记忆暂未同步'));
    },
    memoryAvailable: (request, agent, supportsNativeMemory) => {
      if (!nativeChatMcp(agent, supportsNativeMemory) || !agent.teamId || !agentMemory.status(agent.teamId).configured) return false;
      try {
        authorizeAgentTeam(request, agent.teamId, 'issue.write');
        memoryConnections.assertAllowed({ id: agent.id, teamId: agent.teamId }, { write: true });
        return true;
      } catch { return false; }
    },
    mcpAvailable: nativeChatMcp,
    memory: (request, agent, requestedTeam, write, supportsNativeMemory) => {
      if (!nativeChatMcp(agent, supportsNativeMemory)) {
        if (write) throw appError('FORBIDDEN', '当前会话未接入 Daxe MCP');
        return;
      }
      if (agent.adapterType === 'codex' && !agent.cwd) prepareManagedWorkspace();
      const address = app.server.address();
      if (!address || typeof address === 'string') return;
      let actingUserId: string | undefined;
      let teamId: string | undefined;
      const candidate = requestedTeam || agent.teamId;
      if (candidate) {
        const member = candidate === agent.teamId || getRunHandle().sqlite.prepare(
          'SELECT 1 FROM agent_team_memberships WHERE agent_id = ? AND team_id = ?',
        ).get(agent.id, candidate);
        if (member) {
          try {
            actingUserId = authorizeAgentTeam(request, candidate, 'team.read');
            teamId = candidate;
          } catch (error) { if (write) throw error; }
        }
      }
      let teamMemory = false;
      if (teamId && agentMemory.status(teamId).configured) {
        try {
          memoryConnections.ensure(agent.id);
          memoryConnections.assertAllowed({ id: agent.id, teamId });
          teamMemory = true;
        } catch (error) { if (write) throw error; }
      }
      if (write && teamId && teamMemory) {
        authorizeAgentTeam(request, teamId, 'issue.write');
        memoryConnections.assertAllowed({ id: agent.id, teamId }, { write: true });
      } else if (write) throw appError('FORBIDDEN', '当前会话没有可写入的团队记忆连接');

      const delegationTools = teamId ? [
        'list_agents', 'list_agent_models', 'list_agent_sessions', 'read_agent_session', 'dispatch_issue_to_agent',
        'get_dispatch_status', 'list_runs', 'get_run', 'list_run_events', 'cancel_run',
        'list_patrol_tasks', 'get_patrol_status', 'list_patrol_blockers', 'list_patrol_logs',
        'get_patrol_health', 'get_patrol_queue', 'scan_patrol', 'rename_patrol', 'set_patrol_archived',
        'create_patrol_task', 'update_patrol_capacity', 'set_patrol_enabled', 'resolve_patrol_blocker',
        'run_patrol_blocker_action', 'cancel_patrol_execution', 'stop_failed_patrol_review',
      ] : [];
      if (supportsNativeMemory && !teamMemory && !delegationTools.length) return;
      const tools = supportsNativeMemory
        ? [...delegationTools, ...(teamMemory ? ['search_team_memory', ...(write ? ['save_team_memory'] : [])] : [])]
        : nativeMcpTools(teamId, teamMemory, write);
      const token = randomBytes(32).toString('base64url');
      nativeMemoryLeases.set(token, {
        kind: 'agent', id: agent.id, displayName: 'Daxe 智能体', authMethod: 'worker_key',
        credentialId: `native-memory-${randomUUID()}`, scopes: teamId ? ['read', 'write'] : ['read'],
        teamIds: teamId ? [teamId] : [], binding: 'local', personal: !teamId,
        actingUserId: teamId ? actingUserId : agentAccount(request), allowedTools: tools,
      });
      return { url: `http://127.0.0.1:${address.port}/api/mcp`, token, tools,
        writable: write && teamMemory, teamMemory, close: () => { nativeMemoryLeases.delete(token); } };
    },
  });
  registerChatRoutes(app, {
    actor: (request) => {
      const staticToken = request.headers['x-daex-token'];
      if (typeof staticToken === 'string' && config.authToken && staticToken === config.authToken) {
        return { id: 'dashboard', teamId: null, admin: true };
      }
      const header = request.headers['authorization'];
      if (typeof header !== 'string' || !/^Bearer\s+\S+$/i.test(header)) return null;
      try {
        const me = authService().me(header.replace(/^Bearer\s+/i, ''));
        const requested = request.headers['x-daex-team'];
        let teamId: string | null = null;
        if (typeof requested === 'string' && requested.trim()) {
          const handle = options.dbHandle ?? openDatabase(resolveDbPath(env));
          migrateDatabase(handle);
          const row = handle.sqlite
            .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
            .get(requested.trim(), me.user.id) as { role: string } | undefined;
          if (row) teamId = requested.trim();
        }
        return { id: me.user.id, teamId, admin: false };
      } catch {
        return null;
      }
    },
    db: () => {
      if (options.dbHandle) return options.dbHandle;
      if (!chatHandle) {
        chatHandle = openDatabase(resolveDbPath(env));
        migrateDatabase(chatHandle);
      }
      return chatHandle;
    },
    // E2E 专用：显式开启后跳过确认（Playwright 主路径无法人工点批准），
    // 生产不设置该 env，仍走 mcp-policy 确认。
    policy:
      options.chat?.policy ??
      (env['E2E_AUTO_APPROVE_CHAT'] === '1'
        ? () => ({ decision: 'allow' as const })
        : (input) => {
      const verdict = mcpPolicyService.evaluate({
        tool: input.tool,
        args: input.args,
        sessionId: 'chat-dock',
        actor: 'user',
      });
      return {
        decision: verdict.decision,
        confirmationId: verdict.confirmationId,
            reason: verdict.reason,
          };
        }),
  });
  app.addHook('onClose', async () => {
    if (chatHandle && chatHandle !== options.dbHandle) {
      closeDatabase(chatHandle);
      chatHandle = undefined;
    }
  });

  // 标签体系：懒初始化，复用同一套 DB 打开/迁移逻辑。
  let labelHandle: DbHandle | undefined;
  let labelService: LabelService | undefined;
  let labelGroupService: LabelGroupService | undefined;
  const getLabelService = (): LabelService => {
    if (!labelService) {
      const dbPath = resolveDbPath(env);
      labelHandle = openDatabase(dbPath);
      migrateDatabase(labelHandle);
      labelService = new LabelService(labelHandle);
      labelGroupService = new LabelGroupService(labelHandle);
    }
    return labelService;
  };
  const getLabelGroupService = (): LabelGroupService => {
    getLabelService();
    return labelGroupService as LabelGroupService;
  };
  /**
   * TAN-11011 返修：标签体系按凭据区分两条兼容路径。
   * - 云端：Bearer JWT + x-daex-team（真实团队），按成员关系/角色校验；非成员与跨团队拒绝。
   * - 桌面：有效 x-daex-token 或本地无凭据 = 本地管理员；无团队头时保持旧版"全部可见"。
   */
  const labelAccess: LabelAccess = {
    resolve(request, declaredTeamId) {
      const authorization = request.headers.authorization;
      const raw = Array.isArray(authorization) ? authorization[0] : authorization;
      const match = /^Bearer\s+(\S+)$/i.exec(String(raw ?? '').trim());
      let userId = 'local-user';
      let jwt = false;
      if (match?.[1]) {
        try {
          userId = authService().me(match[1]).user.id;
          jwt = true;
        } catch {
          throw new TeamError('UNAUTHORIZED', '登录已失效', 401);
        }
      } else if (
        env['NODE_ENV'] === 'production' &&
        !(
          env['ELECTRON_RUN_AS_NODE'] === '1' &&
          config.authEnabled &&
          request.headers['x-daex-token'] === config.authToken
        )
      ) {
        throw new TeamError('UNAUTHORIZED', '请先登录', 401);
      }
      // 桌面静态令牌/本地模式：沿用其它模块的 local-user 管理员语义，不做成员校验。
      const localAdmin = !jwt;
      const header = request.headers['x-daex-team'];
      const headerTeam = typeof header === 'string' && header.trim() ? header.trim() : null;
      if (jwt && !headerTeam) throw new TeamError('VALIDATION_ERROR', '缺少 x-daex-team', 400);
      if (jwt && headerTeam && declaredTeamId && headerTeam !== declaredTeamId) {
        throw new TeamError('NOT_FOUND', '资源不存在', 404);
      }
      const teamId = headerTeam ?? declaredTeamId ?? (localAdmin ? null : DEFAULT_TEAM_ID);
      return { userId, teamId, jwt, localAdmin };
    },
    authorize(request, teamId, action) {
      const ctx = labelAccess.resolve(request, teamId);
      // 桌面本地管理员：允许读取所有团队标签/组，且不要求 memberships 中有 local-user。
      if (ctx.localAdmin) return;
      const teams = new TeamsService(getDemoHandle());
      if (teamId === null) {
        // 全局组/标签被所有团队继承：读只需团队成员身份，写只允许 owner。
        const role = teams.requirePermission(ctx.teamId ?? DEFAULT_TEAM_ID, ctx.userId, 'team.read');
        if (action === 'admin' && role !== 'owner') {
          throw new TeamError('FORBIDDEN', '全局标签/标签组仅团队 owner 可修改', 403);
        }
        return;
      }
      teams.requirePermission(
        teamId,
        ctx.userId,
        action === 'read'
          ? 'team.read'
          : action === 'issueWrite'
            ? 'issue.write'
            : 'settings.update',
      );
    },
  };
  registerLabelRoutes(app, {
    service: getLabelService,
    groupService: getLabelGroupService,
    access: labelAccess,
  });

  // TAN-11012：事项模板与标签共用身份/团队门禁，与 issue 共用同一个已迁移的 DB 句柄。
  let issueTemplateService: IssueTemplateService | undefined;
  const getIssueTemplateService = (): IssueTemplateService =>
    (issueTemplateService ??= new IssueTemplateService(getIssueHandle()));
  registerIssueTemplateRoutes(app, {
    service: getIssueTemplateService,
    access: labelAccess,
  });

  // TAN-11004：团队状态配置与 issue 共用同一个延迟初始化的 DB 连接。
  let workflowStateService: WorkflowStateService | undefined;
  const getWorkflowStateService = (): WorkflowStateService =>
    (workflowStateService ??= new WorkflowStateService(getIssueHandle()));
  registerWorkflowStateRoutes(app, {
    service: getWorkflowStateService,
    // 与团队/成员路由同一身份规则：只信任 M7-1 Bearer；本地桌面模式允许占位用户。
    authorize: (request, teamId, action) => {
      const header = request.headers.authorization;
      const raw = Array.isArray(header) ? header[0] : header;
      const match = /^Bearer\s+(.+)$/i.exec(String(raw ?? '').trim());
      let actor = 'local-user';
      if (match?.[1]) {
        actor = authService().me(match[1]).user.id;
      } else if (
        env['ELECTRON_RUN_AS_NODE'] === '1' &&
        config.authEnabled &&
        request.headers['x-daex-token'] === config.authToken
      ) {
        actor = 'local-user';
      } else if (env['NODE_ENV'] === 'production') {
        throw new TeamError('UNAUTHORIZED', '请先登录', 401);
      }
      new TeamsService(getDemoHandle()).requirePermission(
        teamId,
        actor,
        action === 'read' ? 'team.read' : 'settings.update',
      );
    },
  });

  app.addHook('onClose', async () => {
    if (labelHandle) {
      closeDatabase(labelHandle);
      labelHandle = undefined;
      labelService = undefined;
      labelGroupService = undefined;
      issueTemplateService = undefined;
    }
  });

  app.addHook('onClose', async () => {
    if (issueHandle) {
      closeDatabase(issueHandle);
      issueHandle = undefined;
      issueServices = undefined;
    }
  });
  app.addHook('onClose', async () => {
    if (secretHandle) {
      closeDatabase(secretHandle);
      secretHandle = undefined;
      secretVault = undefined;
    }
  });

  // 智能体注册表：同样懒初始化，避免 /health 等基础路径建库。
  let agentHandle: DbHandle | undefined;
  let agentService: AgentService | undefined;
  let capabilities: AgentCapabilityChecks | undefined;
  const getAgentService = (): AgentService => {
    if (!agentService) {
      const dbPath = resolveDbPath(env);
      agentHandle = openDatabase(dbPath);
      migrateDatabase(agentHandle);
      const localBuddy = env['ELECTRON_RUN_AS_NODE'] === '1' && env['LOCALAPPDATA'] && process.platform === 'win32';
      capabilities = new AgentCapabilityChecks(agentHandle, env, memoryConnections, agentMemory);
      agentService = new AgentService(agentHandle, {
        capabilities,
        memory: () => agentMemory,
        vault: getSecretVault,
        workBuddyLogin: localBuddy ? workBuddyLogin : undefined,
      });
      // Upgrade existing registrations without making desktop startup wait for the ACP process.
      if (localBuddy && env['NODE_ENV'] !== 'test') {
        for (const agent of agentService.list()) {
          if (agent.adapterType === 'workbuddy' && agent.enabled && agent.scope === 'local' && !agent.deviceId && !agent.command) {
            void agentService.probe(agent.id).catch(() => app.log.warn('WorkBuddy 启动检测未完成'));
          }
        }
      }
    }
    return agentService;
  };
  // 后台仅枚举本机注册，不阻塞启动和状态请求。
  if (env['ELECTRON_RUN_AS_NODE'] === '1' && env['NODE_ENV'] !== 'test') {
    const refresh = async () => {
      try {
        const local = getAgentService().list({ scope: 'local', enabled: true });
        await capabilities?.refresh(local);
      } catch { app.log.debug('本机智能体能力检查稍后重试'); }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onListen', async () => {
      void refresh();
      timer = setInterval(() => void refresh(), 30_000).unref();
    });
    app.addHook('onClose', async () => { clearInterval(timer); });
  }
  /**
   * TAN-11172（M02）：平台能力矩阵。告诉界面/客户端“能不能查运行时工具、
   * 是否按需注入、如何安全重载”，没有可靠证据时保持尚未验证。
   */
  app.get('/api/mcp/platforms', { config: { daexMcp: true } }, async (request, reply) => {
    const desktop = isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor && !desktop) throw appError('UNAUTHORIZED', '需要登录');
    return reply.header('cache-control', 'no-store').send({ items: listMcpPlatformCapabilities() });
  });
  /**
   * TAN-11172（M02）：DSH 当前 profile 的只读事实（bundle/外部插件/版本/MCP 入口）。
   * 不 import 插件、不启动会话、不读令牌值；会话工具可见性仍等客户端回报。
   */
  app.get('/api/mcp/dsh/profile', { config: { daexMcp: true } }, async (request, reply) => {
    const desktop = isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor && !desktop) throw appError('UNAUTHORIZED', '需要登录');
    return reply.header('cache-control', 'no-store').send(readDshProfileEvidence({ env }));
  });
  app.get('/api/mcp/agents', { config: { daexMcp: true } }, async (request, reply) => {
    const desktop = isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor && !desktop) throw appError('UNAUTHORIZED', '需要登录');
    const userId = actor ?? 'local-user';
    const db = getRunHandle();
    const teams = new Map(new TeamsService(db).listTeams(userId).map((team) => [team.id, team.name]));
    const accessibleAgents = desktop
      ? allDeviceAgentIds(db)
      : visibleAgentIds(db, userId, [...teams.keys()]);
    const agents = getAgentService().list().filter((agent) => accessibleAgents.has(agent.id) &&
      agent.enabled &&
      (desktop || (agent.teamIds?.length ? agent.teamIds.some((id) => teams.has(id))
        : agent.teamId ? teams.has(agent.teamId) : false)));
    const managedId = desktop ? managedCodexAgent()?.id : undefined;
    if (desktop) void capabilities?.refresh(agents).catch(() => app.log.debug('自动检查稍后重试'));
    const managedReady = Boolean(managedId && agents.some(({ id }) => id === managedId) && await checkManagedMcp());
    if (desktop && env['DAEX_ENABLE_LOCAL_MCP'] === '1') {
      for (const agent of agents) {
        if (!agent.deviceId) {
          ensureLocalAgentMcp(agent, userId);
          const patrol = mcpPatrolEnabled() ? getMcpPatrol() : undefined;
          const checked = patrol?.snapshot(agent.id)?.checkedAt;
          if (patrol && (!checked || Date.now() - Date.parse(checked) >= patrol.intervalMs)) {
            void patrol.check(agent.id, 'interval').catch(() => app.log.debug('工作台 MCP 复查失败'));
          }
        }
      }
    }
    const authorized = new Set((db.sqlite.prepare(
      `SELECT c.agent_id AS id, c.binding FROM mcp_connections c
       JOIN mcp_worker_credentials w ON w.connection_id = c.id AND w.agent_id = c.agent_id
       WHERE c.user_id = ? AND c.revoked_at IS NULL AND w.revoked_at IS NULL
       AND w.expires_at > ?`,
    ).all(userId, new Date().toISOString()) as Array<{ id: string; binding: string }>)
      .filter((item) => item.binding === 'local' || env['DAEX_MCP_REMOTE_ENABLED'] === '1')
      .map((item) => item.id));
    return reply.header('cache-control', 'no-store').send({
      items: agents.map((agent) => {
        const teamName = teams.get(agent.teamId ?? '')
          ?? agent.teamIds?.map((id) => teams.get(id)).filter(Boolean).join('、');
        const snapshot = mcpPatrolEnabled()
          ? (getMcpPatrol().snapshot(agent.id) ?? emptyMcpSnapshot(agent.id))
          : emptyMcpSnapshot(agent.id);
        const base = {
          id: agent.id,
          name: agent.name,
          teamName: teamName || null,
          client: mcpPlatformForAgent(mcpPlatformKey(agent)),
          health: publicMcpHealth(snapshot),
          recovery: mcpPatrolEnabled()
            ? getMcpRecovery().state(agent.id)
            : null,
        };
        if (agent.id === managedId && managedReady) return { ...base, kind: 'managed', state: 'connected' };
        if (desktop && automaticNativeMcp(agent)) return { ...base, kind: 'native', state: 'on-demand' };
        if (authorized.has(agent.id)) return { ...base, kind: 'worker', state: 'authorized' };
        return { ...base, kind: null, state: 'pending' };
      }),
    });
  });

  /**
   * TAN-11171：批量手动检查。同一智能体的并发请求由巡检合并，最多 50 个，
   * 只检查调用者可见的智能体，不需要前端再拼团队/设备条件。
   */
  app.post('/api/mcp/agents/check', { config: { daexMcp: true } }, async (request, reply) => {
    const desktop = isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor && !desktop) throw appError('UNAUTHORIZED', '需要登录');
    if (!mcpPatrolEnabled()) throw appError('VALIDATION_ERROR', '本机未启用 MCP 巡检');
    const body = z
      .object({ ids: z.array(z.string().trim().min(1).max(128)).min(1).max(50).optional() })
      .strict()
      .parse(request.body ?? {});
    const userId = actor ?? 'local-user';
    const db = getRunHandle();
    const teams = new Map(new TeamsService(db).listTeams(userId).map((team) => [team.id, team.name]));
    const visible = desktop
      ? allDeviceAgentIds(db)
      : visibleAgentIds(db, userId, [...teams.keys()]);
    const ids = (body.ids ?? [...visible]).filter((id) => visible.has(id));
    const snapshots = await getMcpPatrol().checkMany(ids, 'manual');
    return reply.header('cache-control', 'no-store').send({
      items: snapshots.map((snapshot) => ({ id: snapshot.agentId, ...publicMcpHealth(snapshot) })),
    });
  });

  /**
   * TAN-11172（M02）：原生客户端回报工具可见性。
   * 只接受状态、工具清单、平台/版本、检查时间与失败类别；不接收令牌、请求头或会话正文。
   * 远程智能体必须走已认证设备通道，不能在本机接口替远端作证。
   */
  app.post<{ Params: { id: string } }>('/api/mcp/agents/:id/evidence', { config: { daexMcp: true } }, async (request, reply) => {
    const desktop = isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor && !desktop) throw appError('UNAUTHORIZED', '需要登录');
    const isoish = z.string().trim().max(64).refine((value) => Number.isFinite(Date.parse(value)), {
      message: '必须是可解析的 ISO 时间',
    });
    const body = z
      .object({
        state: z.enum(['ready', 'error', 'unavailable', 'configured', 'unverified']),
        toolCount: z.number().int().min(0).max(2000).optional(),
        tools: z.array(z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,200}$/)).max(200).optional(),
        keyTools: z.array(z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,200}$/)).max(50).optional(),
        detail: z.string().trim().max(300).optional(),
        connectionId: z.string().trim().min(1).max(128).optional(),
        platform: z.string().trim().min(1).max(64).optional(),
        clientVersion: z.string().trim().min(1).max(64).optional(),
        checkedAt: isoish.optional(),
        sequence: z.number().int().min(0).max(1_000_000_000).optional(),
        failure: z.enum(['auth', 'timeout', 'protocol', 'tools_missing', 'client_unavailable', 'version_unsupported', 'stale', 'other']).optional(),
      })
      .strict()
      .parse(request.body ?? {});
    const userId = actor ?? 'local-user';
    const db = getRunHandle();
    const teams = new Map(new TeamsService(db).listTeams(userId).map((team) => [team.id, team.name]));
    const visible = desktop
      ? allDeviceAgentIds(db)
      : visibleAgentIds(db, userId, [...teams.keys()]);
    if (!visible.has(request.params.id)) throw appError('NOT_FOUND', '智能体不存在');
    const agent = getAgentService().get(request.params.id);
    if (agent.deviceId || agent.scope === 'remote') {
      throw appError('VALIDATION_ERROR', '远程智能体的工具证据必须通过已认证设备通道上报', {
        reason: 'remote_evidence_requires_device_channel',
      });
    }
    const agentPlatform = canonicalMcpPlatform(mcpPlatformKey(agent));
    const reportedPlatform = body.platform ? canonicalMcpPlatform(body.platform) : agentPlatform;
    if (body.platform && (!reportedPlatform || reportedPlatform !== agentPlatform)) {
      throw appError('VALIDATION_ERROR', '回报的平台与智能体类型不一致', {
        expected: agentPlatform,
        reported: body.platform,
      });
    }
    const checkedMs = body.checkedAt ? Date.parse(body.checkedAt) : Date.now();
    if (checkedMs > Date.now() + 5 * 60_000) {
      throw appError('VALIDATION_ERROR', '检查时间不能晚于当前时间 5 分钟');
    }
    const checkedAt = new Date(checkedMs).toISOString();
    const connection = body.connectionId
      ? (db.sqlite.prepare('SELECT id FROM agent_connections WHERE id = ? AND agent_id = ?')
          .get(body.connectionId, request.params.id) as { id: string } | undefined)
      : (db.sqlite.prepare('SELECT id FROM agent_connections WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(request.params.id) as { id: string } | undefined);
    if (!connection) throw appError('NOT_FOUND', '尚未建立可回报的连接记录');
    // 同一连接上只接受更新的证据；乱序/过期回报不能覆盖较新的结论。
    const previous = db.sqlite.prepare(
      `SELECT e.detail AS detail, e.created_at AS at
         FROM agent_connection_events e JOIN agent_connections c ON c.id = e.connection_id
        WHERE c.agent_id = ? AND e.kind = 'mcp'
        ORDER BY e.created_at DESC LIMIT 20`,
    ).all(request.params.id) as Array<{ detail: string; at: string }>;
    let latestAt = 0;
    let latestSequence = -1;
    for (const event of previous) {
      try {
        const parsed = JSON.parse(event.detail) as { checkedAt?: unknown; sequence?: unknown };
        const at = typeof parsed.checkedAt === 'string' && Number.isFinite(Date.parse(parsed.checkedAt))
          ? Date.parse(parsed.checkedAt)
          : Date.parse(event.at);
        if (at > latestAt || (at === latestAt && Number.isInteger(parsed.sequence) && (parsed.sequence as number) > latestSequence)) {
          latestAt = Number.isFinite(at) ? at : latestAt;
          latestSequence = Number.isInteger(parsed.sequence) ? (parsed.sequence as number) : -1;
        }
      } catch {
        // 历史自由文本事件不参与排序，避免误拒绝新证据。
      }
    }
    if (latestAt > 0 && (checkedMs < latestAt || (checkedMs === latestAt && (body.sequence ?? -1) <= latestSequence))) {
      throw appError('CONFLICT', '工具证据乱序或已过期，未覆盖较新结论', {
        accepted: false,
        reason: 'stale_evidence',
        latestAt: new Date(latestAt).toISOString(),
      });
    }
    new AgentConnectionService(db, { vault: { get: (id) => getSecretVault().get(id) } }).recordCapability(
      connection.id,
      'mcp',
      body.state,
      // 客户端回报正文可能误带请求头/凭据，落库前统一脱敏。
      redactMcpDetail(body.detail) ?? '',
      {
        toolCount: body.toolCount ?? body.tools?.length ?? null,
        ...(body.tools === undefined ? {} : { tools: body.tools }),
        ...(body.keyTools === undefined ? {} : { keyTools: body.keyTools }),
        platform: reportedPlatform ?? agent.adapterType,
        ...(body.clientVersion === undefined ? {} : { clientVersion: body.clientVersion }),
        checkedAt,
        ...(body.sequence === undefined ? {} : { sequence: body.sequence }),
        ...(body.failure === undefined ? {} : { failure: body.failure }),
        channel: 'local',
        reportedBy: desktop ? 'desktop' : 'account',
      },
    );
    const snapshot = mcpPatrolEnabled()
      ? await getMcpPatrol().checkAfterReport(request.params.id)
      : emptyMcpSnapshot(request.params.id);
    return reply.header('cache-control', 'no-store').send({
      id: request.params.id,
      accepted: true,
      ...publicMcpHealth(snapshot),
    });
  });

  /**
   * TAN-11173（M03）预留：一键恢复入口。复用既有本机配置修复，修复后立刻复查。
   */
  app.post<{ Params: { id: string } }>('/api/mcp/agents/:id/recover', { config: { daexMcp: true } }, async (request, reply) => {
    if (!isDesktopRequest(request)) throw appError('FORBIDDEN', '请在本机桌面端执行修复');
    const db = getRunHandle();
    const userId = actorIdFromRequest(request, () => authService()) ?? 'local-user';
    const visible = allDeviceAgentIds(db);
    if (!visible.has(request.params.id)) throw appError('NOT_FOUND', '智能体不存在');
    const agent = getAgentService().get(request.params.id);
    if (!agent.enabled) throw appError('VALIDATION_ERROR', '智能体已停用，请先启用');
    const recovered = mcpPatrolEnabled()
      ? await getMcpRecovery().recover(request.params.id, 'repair')
      : null;
    const repairNote = agent.deviceId
      ? '已刷新远端状态。离线时请在对应设备启动桥接服务。'
      : recovered?.state.nextStep
        ? recovered.state.message
        : recovered?.state.status === 'blocked'
          ? recovered.state.message
          : ensureLocalAgentMcp(agent, userId, true);
    const snapshot = recovered?.snapshot
      ?? (mcpPatrolEnabled()
        ? await getMcpPatrol().check(request.params.id, 'repair')
        : emptyMcpSnapshot(request.params.id));
    return reply.header('cache-control', 'no-store').send({
      id: request.params.id,
      repairNote: repairNote ?? '此平台需在客户端管理 MCP，已复查连接状态。',
      ...publicMcpHealth(snapshot),
      recovery: recovered?.state ?? null,
    });
  });
  registerAgentRoutes(app, {
    service: getAgentService,
    memory: () => agentMemory,
    onAgentCreated: agent => seedAgentDelegationMemory(agent.id),
    authorizeRegistration: (request, input) => {
      if (config.authEnabled && request.headers['x-daex-token'] === config.authToken) return;
      if (!request.headers.authorization && !config.authEnabled) return;
      if (!actorIdFromRequest(request, () => authService())) throw appError('UNAUTHORIZED', '注册远程智能体需要登录');
      if (input.adapterType !== 'external' || input.scope !== 'remote' || !input.teamId) {
        throw appError('FORBIDDEN', '远程注册只允许接入所属团队的 Worker 智能体');
      }
    },
    accountId: agentAccount,
    isDesktopRequest,
    visibleAgentIds: requestAgentIds,
    canDetectInstalled: (request) =>
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) &&
      (isDesktopRequest(request) || env['NODE_ENV'] !== 'production'),
    authorizeTeam: authorizeAgentTeam,
    visibleTeamIds,
    auditSharing: (teamId, actorId, agentId, shared) => {
      new TeamsService(getDemoHandle()).recordAudit(teamId, actorId, 'agent.shared', { agentId, shared });
    },
    // TAN-11034：豆包档案复用 mcp-connect 的入口规则，不另编地址。
    mcpOrigin: (binding) => {
      if (binding === 'remote') return env['DAEX_MCP_PUBLIC_ORIGIN'] ?? `http://127.0.0.1:${config.port}`;
      const address = app.server.address();
      const port = typeof address === 'object' && address ? address.port : config.port;
      return `http://127.0.0.1:${port}`;
    },
    publicOrigin: () => env['DAEX_MCP_PUBLIC_ORIGIN'] ?? null,
    repairLocalMcp: (agent, request) => {
      if (!isDesktopRequest(request)) return '请在本机桌面端执行修复。';
      return ensureLocalAgentMcp(agent, agentAccount(request), true) ?? '此平台需在客户端管理 MCP，已复查连接状态。';
    },
    refreshCapabilities: (agent, request) => isDesktopRequest(request) ? capabilities?.refresh([agent], true) : undefined,
    refreshMcp: async (agentId) => {
      if (!mcpPatrolEnabled()) return;
      try {
        await getMcpPatrol().check(agentId, 'manual').catch(() => undefined);
      } catch {
        app.log.debug('MCP 巡检尚未就绪');
      }
    },
    onLocalAgentCreated: (agent, accountId) => {
      ensureLocalAgentMcp(agent, accountId);
      if (mcpPatrolEnabled()) {
        try {
          void getMcpPatrol().check(agent.id, 'connect').catch(() => app.log.debug('MCP 巡检触发失败'));
        } catch {
          app.log.debug('MCP 巡检尚未就绪');
        }
      }
    },
    hasWorkerKey: (agentId) => {
      try {
        return Boolean(
          getDemoHandle().sqlite
            .prepare('SELECT 1 FROM mcp_worker_credentials WHERE agent_id = ? AND revoked_at IS NULL LIMIT 1')
            .get(agentId),
        );
      } catch {
        return false;
      }
    },
    workerScopes: (agentId) => {
      try {
        const row = getDemoHandle().sqlite
          .prepare('SELECT scopes_json FROM mcp_worker_credentials WHERE agent_id = ? AND revoked_at IS NULL LIMIT 1')
          .get(agentId) as { scopes_json?: string } | undefined;
        const parsed: unknown = JSON.parse(row?.scopes_json ?? '[]');
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
      } catch {
        return [];
      }
    },
    hasArkCredential: () => {
      if (env['DAEX_ARK_API_KEY'] || env['ARK_API_KEY']) return true;
      try {
        return Boolean(
          getDemoHandle().sqlite
            .prepare("SELECT 1 FROM keys WHERE provider IN ('doubao', 'ark', 'volcengine') LIMIT 1")
            .get(),
        );
      } catch {
        return false;
      }
    },
    // TAN-11037：OpenClaw 档案用真实 DB 统计调度配置，并给出对外可达的 MCP 地址。
    db: () => getDemoHandle(),
    origin: () => String(env['DAEX_MCP_PUBLIC_ORIGIN'] ?? 'http://127.0.0.1:5181'),
  });

  // TAN-11213：账号 Profile / 接力策略。目录根默认与数据库同级的 account-profiles/；
  // 可用 DAEX_ACCOUNT_PROFILES_DIR 覆盖，但任何 profileDir 都必须严格落在该根目录内。
  const accountRelayProfilesRoot = (): string => {
    const configured = env['DAEX_ACCOUNT_PROFILES_DIR']?.trim();
    if (configured) return resolve(configured);
    const dbPath = env['DAEX_DB_PATH']?.trim() || resolveDbPath(env);
    return resolve(dirname(dbPath), 'account-profiles');
  };
  const authorizeAccountRelayTeam = (
    request: FastifyRequest,
    teamId: string,
    permission: 'team.read' | 'settings.update',
  ): void => {
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor) {
      // 本地单租户模式：无 JWT 时沿用本地 token / 桌面运行态口径；带团队头的云端请求必须已登录。
      const token = request.headers['x-daex-token'];
      const localAllowed =
        env['ELECTRON_RUN_AS_NODE'] === '1' ||
        !config.authEnabled ||
        (typeof token === 'string' && token === config.authToken);
      if (!localAllowed) throw appError('UNAUTHORIZED', '请先登录 Daxe');
      return;
    }
    try {
      new TeamsService(getDemoHandle()).requirePermission(teamId, actor, permission);
    } catch (error) {
      if (error instanceof TeamError) {
        throw appError(error.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', error.message);
      }
      throw error;
    }
  };
  registerAccountRelayRoutes(app, {
    vault: getSecretVault,
    db: getIssueHandle,
    profilesRoot: accountRelayProfilesRoot,
    isDesktopRequest,
    authorizeTeam: authorizeAccountRelayTeam,
    visibleTeamIds,
  });

  function authorizeAgentTeam(request: unknown, teamId: string, permission: 'team.read' | 'settings.update' | 'issue.write' | 'run.execute'): string {
      const header = (request as { headers?: Record<string, unknown> }).headers?.authorization;
      const match = /^Bearer\s+(.+)$/i.exec(String(Array.isArray(header) ? header[0] : (header ?? '')).trim());
      if (!match?.[1] && env['ELECTRON_RUN_AS_NODE'] !== '1') {
        throw appError('UNAUTHORIZED', '请先登录 Daxe');
      }
      let actorId: string;
      try {
        const desktopHeaders = (request as { headers?: Record<string, unknown> }).headers;
        if (!match?.[1] && config.authEnabled && desktopHeaders?.['x-daex-token'] !== config.authToken) {
          throw appError('UNAUTHORIZED', '请先登录 Daxe');
        }
        actorId = match?.[1] ? authService().me(match[1]).user.id : 'local-user';
      } catch {
        throw appError('UNAUTHORIZED', '登录态无效');
      }
      const teams = new TeamsService(getDemoHandle());
      try {
        teams.requirePermission(teamId, actorId, permission);
      } catch (error) {
        if (error instanceof TeamError) throw appError(error.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', error.message);
        throw error;
      }
      return actorId;
  }

  // 全局搜索（TAN-9835）：懒打开同一个库，FTS 由迁移安装。
  let searchHandle: DbHandle | undefined;
  registerSearchRoutes(app, {
    db: () => {
      if (options.dbHandle) return options.dbHandle;
      if (!searchHandle) {
        searchHandle = openDatabase(resolveDbPath(env));
        migrateDatabase(searchHandle);
      }
      return searchHandle;
    },
  });
  app.addHook('onClose', async () => {
    if (searchHandle) {
      closeDatabase(searchHandle);
      searchHandle = undefined;
    }
  });

  // 智能体状态：复用 agent registry 的句柄；首次访问时对账僵尸 run。
  let statusService: AgentStatusService | undefined;
  const getStatusService = (): AgentStatusService => {
    if (!statusService) {
      getAgentService();
      if (!agentHandle) throw new Error('DB_NOT_READY');
      statusService = new AgentStatusService(agentHandle, {
        capabilities,
        memory: () => agentMemory,
        checkLocalCli: env['ELECTRON_RUN_AS_NODE'] === '1',
      });
      statusService.reconcile();
    }
    return statusService;
  };
  registerAgentStatusRoutes(app, {
    service: getStatusService,
    authorizeQuery: (request) => {
      const query = request.query as { teamId?: string; deviceId?: string };
      if (!query.deviceId && !query.teamId) return;
      const owner = authorizeDeviceManager(request);
      if (!owner) throw appError('UNAUTHORIZED', '需要登录后查询设备/团队智能体状态');
      if (query.teamId) {
        const teams = visibleTeamIds(request);
        if (teams && !teams.includes(query.teamId)) {
          throw appError('FORBIDDEN', '无权访问该团队的智能体状态');
        }
      }
      if (query.deviceId) {
        const device = devices().get(query.deviceId, scopeForOwner(owner));
        if (!device) throw appError('NOT_FOUND', '设备不存在');
        if (query.teamId && device.teamId !== query.teamId) {
          throw appError('FORBIDDEN', '设备不属于该团队');
        }
      }
    },
    filter: (request, items) => {
      const desktop = isDesktopRequest(request);
      const allowed = requestAgentIds(request);
      const query = request.query as { teamId?: string; deviceId?: string };
      const teams = desktop ? undefined : visibleTeamIds(request);
      // SSE 广播定时器也会调用本过滤器；越权查询返回空集而不是抛错，避免后台定时器崩溃。
      if (query.teamId && teams && !teams.includes(query.teamId)) return [];
      let deviceAgentIds: Set<string> | null = null;
      if (query.deviceId) {
        const rows = agentHandle
          ? (agentHandle.sqlite
              .prepare('SELECT id FROM agents WHERE device_id = ?')
              .all(query.deviceId) as Array<{ id: string }>)
          : [];
        deviceAgentIds = new Set(rows.map((row) => row.id));
      }
      return items.filter((item) =>
        allowed.has(item.agentId) &&
        (!query.teamId || item.teamId === query.teamId) &&
        (!deviceAgentIds || deviceAgentIds.has(item.agentId)),
      );
    },
  });

  // 审批与沙箱策略（TAN-9848）：懒初始化，复用 DB；策略规则可用 DAEX_POLICY_* 覆盖（见 docs）。
  let policyHandle: DbHandle | undefined;
  let policyService: PolicyService | undefined;
  const getPolicyService = (): PolicyService => {
    if (!policyService) {
      // 复用测试注入的句柄（dbHandle / runs.db），否则同一 DB 文件会被打开两次，
      // 第二个句柄跑迁移时会 database is locked。
      policyHandle = options.dbHandle ?? options.runs?.db ?? openDatabase(resolveDbPath(env));
      migrateDatabase(policyHandle);
      policyService = new PolicyService(policyHandle);
    }
    return policyService;
  };
  registerPolicyRoutes(app, { service: getPolicyService });
  app.addHook('onClose', async () => {
    if (policyHandle && policyHandle !== options.dbHandle && policyHandle !== options.runs?.db) {
      closeDatabase(policyHandle);
      policyHandle = undefined;
      policyService = undefined;
    }
  });

  // 用量与成本（TAN-9865）：懒初始化，避免 /health 等基础路径建库。
  let usageHandle: DbHandle | undefined = options.usage?.db;
  const getUsageHandle = (): DbHandle => {
    if (options.usage?.db) return options.usage.db;
    if (!usageHandle) {
      usageHandle = openDatabase(resolveDbPath(env));
      migrateDatabase(usageHandle);
    }
    return usageHandle;
  };
  /**
   * TAN-11096：团队预算/用量读用 team.read，更新沿用 settings.update（owner/admin）。
   * 静态 dashboard token 保持既有管理语义；JWT 用户按真实成员角色校验。
   */
  const authorizeUsageScope = (
    request: FastifyRequest,
    teamId: string | undefined,
    permission: 'team.read' | 'settings.update',
  ): void => {
    const actorId = usageActor(request);
    if (!actorId) {
      if (!hasUsageAdminToken(request)) throw appError('UNAUTHORIZED', '需要登录或提供本地管理凭据');
      return;
    }
    if (!teamId) throw appError('FORBIDDEN', '未归属用量仅对本地管理员开放');
    requireUsageTeamPermission(teamId, actorId, permission);
  };
  // 预算审批通过后立即唤醒轮巡；实现延后到 getPatrol 初始化完成再绑定。
  let wakePatrolAfterBudgetUnlock: (teamId: string | null) => void = () => undefined;
  registerUsageRoutes(app, {
    db: getUsageHandle,
    authorizeScope: authorizeUsageScope,
    onBudgetUnlocked: (teamId) => wakePatrolAfterBudgetUnlock(teamId),
  });
  app.addHook('onClose', async () => {
    if (usageHandle && usageHandle !== options.usage?.db) {
      closeDatabase(usageHandle);
      usageHandle = undefined;
    }
  });

  // 项目/里程碑：懒初始化，复用同一套 DB 打开/迁移逻辑。
  let projectHandle: DbHandle | undefined;
  let projectService: ProjectService | undefined;
  const getProjectService = (): ProjectService => {
    if (!projectService) {
      const dbPath = resolveDbPath(env);
      projectHandle = openDatabase(dbPath);
      migrateDatabase(projectHandle);
      projectService = new ProjectService(projectHandle);
    }
    return projectService;
  };
  const projectAuthorize = options.projects?.authorize ?? ((request: { headers: Record<string, unknown> }) => {
      // 真实登录用户优先：Web/桌面写请求会同时带静态 token，不能因此把 JWT 用户当 admin。
      const header = request.headers['authorization'];
      if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header)) {
        try {
          const me = authService().me(header.replace(/^Bearer\s+/i, ''));
          // 成员关系必须与项目数据来自同一业务库：mcpHandle 只在 MCP 路由首次访问后
          // 才初始化，不能作为项目鉴权的数据源。
          getProjectService();
          if (!projectHandle) throw new Error('project db 未就绪');
          const memberships = projectHandle.sqlite
            .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ?')
            .all(me.user.id) as Array<{ teamId: string }>;
          const teamIds = memberships.map((row) => row.teamId);
          const requested = request.headers['x-daex-team'];
          let teamId: string | null = null;
          if (typeof requested === 'string' && requested.trim() && teamIds.includes(requested.trim())) {
            teamId = requested.trim();
          }
          return { actorId: me.user.id, teamId, teamIds, admin: false };
        } catch {
          return null;
        }
      }
      const staticToken = request.headers['x-daex-token'];
      if (typeof staticToken === 'string' && config.authToken && staticToken === config.authToken) {
        return { actorId: 'dashboard', teamId: null, admin: true };
      }
      return null;
    });
  registerProjectRoutes(app, {
    service: getProjectService,
    sqlite: () => {
      getProjectService();
      if (!projectHandle) throw new Error('project db 未就绪');
      return projectHandle.sqlite;
    },
    authorize: projectAuthorize,
    agents: () => {
      getProjectService();
      if (!projectHandle) throw new Error('project db 未就绪');
      return new ProjectAgentService(projectHandle);
    },
    members: () => {
      getProjectService();
      if (!projectHandle) throw new Error('project db 未就绪');
      return new ProjectMemberService(projectHandle);
    },
  });

  // TAN-11023：计划组合与项目共用同一个业务库，权限口径与项目路由一致。
  const getInitiativeService = (): InitiativeService => {
    getProjectService();
    if (!projectHandle) throw new Error('project db 未就绪');
    return new InitiativeService(projectHandle, projectService);
  };
  registerInitiativeRoutes(app, {
    service: getInitiativeService,
    sqlite: () => {
      getProjectService();
      if (!projectHandle) throw new Error('project db 未就绪');
      return projectHandle.sqlite;
    },
    authorize: projectAuthorize,
  });

  // TAN-11015：项目标签与项目共用 DB/身份，保持与项目相同的成员/管理语义。
  let projectLabelService: ProjectLabelService | undefined;
  const getProjectLabelService = (): ProjectLabelService => {
    getProjectService();
    if (!projectHandle) throw new Error('project db 未就绪');
    return (projectLabelService ??= new ProjectLabelService(projectHandle));
  };
  registerProjectLabelRoutes(app, {
    service: getProjectLabelService,
    authorize: projectAuthorize,
  });
  app.addHook('onClose', async () => {
    projectLabelService = undefined;
  });
  app.addHook('onClose', async () => {
    if (projectHandle) {
      closeDatabase(projectHandle);
      projectHandle = undefined;
      projectService = undefined;
    }
  });
  app.addHook('onClose', async () => {
    if (agentHandle) {
      capabilities?.stop();
      closeDatabase(agentHandle);
      agentHandle = undefined;
      agentService = undefined;
      statusService = undefined;
    }
  });

  // Run 编排：懒初始化；默认执行器从 agent registry 构造真实 Claude/Codex 适配器。
  let runHandle: DbHandle | undefined = options.runs?.db ?? options.dbHandle;
  const getRunHandle = (): DbHandle => {
    if (options.runs?.db) return options.runs.db;
    if (!runHandle) {
      const dbPath = resolveDbPath(env);
      runHandle = openDatabase(dbPath);
      migrateDatabase(runHandle);
    }
    return runHandle;
  };
  const agentMemory = new MemoryEngine({
    db: getRunHandle,
    env,
    vault: getSecretVault,
    ...(options.memoryEngine?.fetchImpl ? { fetchImpl: options.memoryEngine.fetchImpl } : {}),
    ...(options.memoryEngine?.now ? { now: options.memoryEngine.now } : {}),
  });
  app.addHook('onClose', async () => {
    agentMemory.close();
  });
  // TAN-11004：run 与派单共用同一套团队状态规则，避免目标状态口径不一致。
  const teamStateRules = () => createTeamStateRules(getRunHandle());
  // TAN-11216：手动 Run 与自动轮巡共享同一个账号接力运行时（同一 AccountRelayScheduler），
  // 这样同厂商订阅串行锁、粘性与冷却唤醒才能跨两种执行入口生效。
  let accountRelayRuntime: AccountRelayRuntime | undefined;
  const getAccountRelayRuntime = (): AccountRelayRuntime =>
    (accountRelayRuntime ??= new AccountRelayRuntime(getRunHandle(), {
      profilesRoot: accountRelayProfilesRoot(),
      env,
    }));
  let runService: RunService | undefined;
  const getRunService = () => runService ??= new RunService(getRunHandle(), {
    executorEnv: env,
    profilesRoot: accountRelayProfilesRoot(),
    accountRelay: getAccountRelayRuntime(),
    ...(options.runs?.executor ? { executor: options.runs.executor } : {}),
    ...(options.runs?.defaultTimeoutMs ? { defaultTimeoutMs: options.runs.defaultTimeoutMs } : {}),
    // TAN-11067 返修：授权 Worker run 取消时按 runId 下发停止指令（懒解析，避开构造顺序环）。
    onCancelRequest: (runId) => getDispatchSessionService().requestCancellation(runId),
    policy: getPolicyService(),
    stateRules: teamStateRules(),
    // TAN-11059：配置网关地址后，WorkBuddy Agent 的 run 走 CLI HTTP Jobs/ACP；
    // 凭据只从进程环境读取，不落库、不进仓库；未配置时保持原本机 shim 语义。
    ...(env['DAEX_WORKBUDDY_GATEWAY_URL']?.trim()
      ? {
          workbuddyGateway: {
            baseUrl: env['DAEX_WORKBUDDY_GATEWAY_URL']!.trim(),
            token: () =>
              env['CODEBUDDY_GATEWAY_PASSWORD']?.trim() ||
              env['DAEX_WORKBUDDY_GATEWAY_TOKEN']?.trim() ||
              '',
            identity: (runInput) => ({
              deviceId: runInput.deviceId ?? '',
              accountRef: runInput.accountRef ?? '',
              cwd: runInput.workdir,
            }),
          },
        }
      : {}),
    // TAN-11056：run 启动/事件持久化共用连接记录服务；vault 懒加载以复用主密钥与账号引用校验。
    agentConnections: new AgentConnectionService(getRunHandle(), {
      vault: { get: (id) => getSecretVault().get(id) },
    }),
    ...(agentMemory.injectContext ? {
      memoryContext: async (teamId: string, title: string, projectId: string | null) => {
        const scope = { teamId, userId: 'local-user', shared: true };
        const query = title.slice(0, 1000);
        const project = projectId ? await agentMemory.search(teamId, query, 3, { ...scope, projectId }) : [];
        const notes = project.length ? project : await agentMemory.search(teamId, query, 3, scope);
        return notes.map((item) => item.content.slice(0, 900));
      },
    } : {}),
  });
  registerRunRoutes(app, {
    service: getRunService,
    // 运行前预算检查（TAN-9865 验收 3）：与 usage 模块共用库。
    budgetCheck: () => new UsageService(options.usage?.db ?? getRunHandle()).checkBudget(),
    // 策略闸门：run 启动前静态检查，运行中 tool_call 逐个拦截（TAN-9848）。
    policy: () => getPolicyService(),
    capabilityGate: (issueId, agentId) => getMcpDispatchGate().check(issueId, agentId),
  });
  // TAN-11070 (D03)：C01 连接记录的最小只读查询；JWT/团队隔离由路由自身校验。
  registerAgentConnectionRoutes(app, {
    db: getRunHandle,
    auth: () => authService(),
    service: () => new AgentConnectionService(getRunHandle(), {
      vault: { get: (id) => getSecretVault().get(id) },
    }),
    vault: () => getSecretVault(),
    onUnverifiedConnection: pauseSchedulingForUnverified,
    // TAN-11073 (D06)：会话侧栏按原回执查任务，并只允许以 resume 模式续接同一会话。
    runs: getRunService,
  });
  // TAN-11085：云 Open API 独立模块；未配置时也注册能力路由，返回可操作的禁用提示。
  const cloudConfig: WorkBuddyCloudConfig = options.workbuddyCloud?.config ?? {
    enabled: /^(1|true|yes)$/i.test(env['DAEX_WORKBUDDY_CLOUD_ENABLED']?.trim() ?? ''),
    baseUrl: env['DAEX_WORKBUDDY_CLOUD_BASE_URL']?.trim() || 'https://www.workbuddy.cn',
    clientId: env['DAEX_WORKBUDDY_CLOUD_CLIENT_ID']?.trim() ?? '',
    clientSecretRef: env['DAEX_WORKBUDDY_CLOUD_CLIENT_SECRET_REF']?.trim() ?? '',
    redirectUri: env['DAEX_WORKBUDDY_CLOUD_REDIRECT_URI']?.trim() ?? '',
    scopes: (env['DAEX_WORKBUDDY_CLOUD_SCOPES']?.trim() ||
      'user.task.readable user.task.invokable user.localassistant.readable user.localassistant.invokable')
      .split(/\s+/)
      .filter(Boolean),
  };
  const workbuddyCloudService = new WorkBuddyCloudService({
    config: cloudConfig,
    transport: options.workbuddyCloud?.transport ?? new FetchCloudTransport(),
    credentials: options.workbuddyCloud?.credentials ?? new VaultCloudCredentialStore(getSecretVault()),
    stateStore: options.workbuddyCloud?.stateStore ?? new MemoryOAuthStateStore(),
    secretResolver: getSecretVault(),
    connections: new AgentConnectionService(getRunHandle(), {
      vault: { get: (id) => getSecretVault().get(id) },
    }),
  });
  registerWorkBuddyCloudRoutes(app, {
    db: getRunHandle,
    auth: () => authService(),
    service: () => workbuddyCloudService,
  });
  // TAN-11065 (C10)：Gateway 授权会话与旧标识迁移；transport 可由测试注入，缺省用本地 WebSocket。
  const openClawGateway = new OpenClawGatewayService({
    db: getRunHandle,
    agentConnections: () => new AgentConnectionService(getRunHandle(), {
      vault: { get: (id) => getSecretVault().get(id) },
    }),
    vault: () => getSecretVault(),
    ...(options.openclawGateway?.transportFactory
      ? { transportFactory: options.openclawGateway.transportFactory }
      : {
          transportFactory: (input) => createOpenClawWebSocketTransport({
            url: process.env['DAEX_OPENCLAW_GATEWAY_URL'] ?? 'ws://127.0.0.1:18789',
            token: input.vault?.resolve(input.credentialRef) ?? '',
            requestTimeoutMs: 15_000,
          }),
        }),
  });
  registerOpenClawGatewayRoutes(app, {
    db: getRunHandle,
    auth: () => authService(),
    vault: () => getSecretVault(),
    service: () => openClawGateway,
  });
  // TAN-11229：历史日志/终态队列清理只挂在监听之后的低频定时器上：
  // onListen 里只挂 unref 定时器，不查库、不扫描历史表；真正的清理默认 60s 后
  // 进入与其它后台写共用的单并发队列，绝不阻塞 /health 的冷启动同步链路。
  let maintenanceScheduler: DatabaseMaintenanceScheduler | undefined;
  const maintenanceSettings = resolveDatabaseMaintenanceSettings(env);
  if (options.dbMaintenance?.enabled ?? maintenanceSettings.enabled) {
    maintenanceScheduler = createDatabaseMaintenanceScheduler({
      db: getRunHandle,
      env,
      ...(options.dbMaintenance?.initialDelayMs !== undefined
        ? { initialDelayMs: options.dbMaintenance.initialDelayMs }
        : {}),
      ...(options.dbMaintenance?.intervalMs !== undefined
        ? { intervalMs: options.dbMaintenance.intervalMs }
        : {}),
      ...(options.dbMaintenance?.batchSize !== undefined
        ? { batchSize: options.dbMaintenance.batchSize }
        : {}),
      ...(options.dbMaintenance?.patrolLogRetentionDays !== undefined
        ? { patrolLogRetentionDays: options.dbMaintenance.patrolLogRetentionDays }
        : {}),
      ...(options.dbMaintenance?.patrolLogKeepPerTeam !== undefined
        ? { patrolLogKeepPerTeam: options.dbMaintenance.patrolLogKeepPerTeam }
        : {}),
      ...(options.dbMaintenance?.outboxRetentionDays !== undefined
        ? { outboxRetentionDays: options.dbMaintenance.outboxRetentionDays }
        : {}),
      ...(options.dbMaintenance?.convertLegacyAutoVacuum !== undefined
        ? { convertLegacyAutoVacuum: options.dbMaintenance.convertLegacyAutoVacuum }
        : {}),
      ...(options.dbMaintenance?.now ? { now: options.dbMaintenance.now } : {}),
      ...(options.dbMaintenance?.yieldFn ? { yieldFn: options.dbMaintenance.yieldFn } : {}),
      enqueue: (task) => backgroundTasks.enqueue('db:maintenance', task),
      log: (event, detail) => {
        if (event === 'failed') {
          app.log.warn({ dbMaintenance: detail.error }, '数据库空闲维护失败');
        } else if (event === 'completed') {
          if (detail.result && detail.result.warnings.length > 0) {
            app.log.warn({ dbMaintenance: detail.result }, '数据库空闲维护完成但有告警');
          } else {
            app.log.info({ dbMaintenance: detail.result }, '数据库空闲维护完成');
          }
        }
      },
    });
    app.addHook('onListen', async () => {
      maintenanceScheduler?.start();
    });
    app.addHook('onClose', async () => {
      await maintenanceScheduler?.stop();
      maintenanceScheduler = undefined;
    });
  }
  app.addHook('onClose', async () => {
    if (runHandle && runHandle !== options.runs?.db && runHandle !== options.dbHandle) {
      closeDatabase(runHandle);
      runHandle = undefined;
    }
  });

  // 自动派单（TAN-9850）：与 run 共用库；默认不自动起循环，需 DAEX_DISPATCH_LOOP=1 才开（避免测试/本地意外写数据）。
  let dispatcherService: DispatcherService | undefined;
  const getDispatcherService = (): DispatcherService => {
    if (!dispatcherService) {
      dispatcherService = new DispatcherService(getRunHandle(), {
        runService: getRunService(),
        stateRules: teamStateRules(),
        capabilityGate: (issueId, agentId) => getMcpDispatchGate().check(issueId, agentId),
      });
    }
    return dispatcherService;
  };
  registerDispatcherRoutes(app, {
    service: getDispatcherService,
    loopEnabled: env['DAEX_DISPATCH_LOOP']?.trim() === '1',
    authorizeMode: (request, agentId) => {
      const agent = getAgentService().get(agentId);
      if (agent.adapterType === 'external' && agent.teamId) authorizeAgentTeam(request, agent.teamId, 'settings.update');
    },
    // TAN-11029：人工接管记录真实操作人；无 Authorization 时保持本机 token 模式（回退到请求头）。
    actor: (request) => {
      const header = request.headers.authorization;
      if (!header) return null;
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      if (!match?.[1]) throw appError('UNAUTHORIZED', '登录态无效');
      try {
        return { type: 'user', id: authService().me(match[1]).user.id };
      } catch {
        throw appError('UNAUTHORIZED', '登录态无效');
      }
    },
  });
  let patrol: PatrolService | undefined;
  const getPatrol = () => patrol ??= new PatrolService({
    db: getRunHandle(), env, issues: () => getIssueServices().service,
    accountRelay: getAccountRelayRuntime(),
    eligible: (issue) => getDispatcherService().eligibleForSchedule(issue),
    authorizeOwner: (teamId, actorId) => new TeamsService(getDemoHandle()).requirePermission(teamId, actorId, 'settings.update'),
    workspace: readDefaultWorkspace,
    archiveConversation: async (teamId, userId, projectId, agentId, sessionId, record) => {
      const access = conversationScope(agentId, teamId, sessionId);
      if (!access || access.scope.userId !== userId || access.scope.projectId && access.scope.projectId !== projectId) return;
      await agentMemory.rememberRecords({ teamId: personalMemoryWorkspace(userId), userId }, access.sourceIdentity, [record]);
      const snapshot = { session: { id: sessionId, title: record.title, cwd: '', updatedAt: '' }, busy: false,
        messages: [{ id: record.key, status: 'done' as const, role: 'assistant' as const, createdAt: '',
          content: record.content.split('\n智能体：').at(-1) ?? '' }] };
      await saveConversation(agentMemory, access.scope, access.sourceIdentity, agentId, snapshot,
        projectCatalog(getRunHandle(), { teamId, userId, projectId }), true);
    },
    writeProjectMemory: async (teamId, userId, projectId, records: MemoryRecord[]) => {
      if (agentMemory.status(teamId).configured) {
        await agentMemory.rememberRecords({ teamId, userId, projectId, shared: true }, 'daxe-patrol', records);
      }
    },
    readProjectHandoff: async (teamId, userId, projectId, agentId, query) => {
      if (!agentMemory.status(teamId).configured) return [];
      const { scope } = memoryConnections.assertAllowed({ id: agentId, teamId });
      if (scope.connectionId || scope.projectId && scope.projectId !== projectId) return [];
      const owned = getRunHandle().sqlite.prepare('SELECT 1 FROM agents WHERE id=? AND owner_user_id=?').get(agentId, userId);
      return projectContext(teamId, userId, projectId, query, scope.userId === userId && !!owned);
    },
    projectMemory: async (teamId, userId, projectId) => {
      if (!agentMemory.status(teamId).configured) return [];
      const groups = await Promise.all([true, false].map((shared) =>
        agentMemory.search(teamId, 'Git 代码仓库地址 repository URL', 10, { userId, teamId, projectId, shared })));
      return groups.flat().map(({ content }) => content);
    },
  });
  // TAN-11195：事项级交付追溯、行级评论直发与安全回滚。
  let deliveryService: IssueDeliveryService | undefined;
  const getDeliveryService = (): IssueDeliveryService => deliveryService ??= new IssueDeliveryService(getIssueHandle(), {
    verifyRollback: (path, base) => verifyMergedProject(path, base),
    dispatcher: async (input) => {
      // 有轮巡任务时优先进入返修队列，下一轮续接原会话；否则用最近一次 run 的连接记录续接。
      try {
        const task = getPatrol().task(input.teamId, input.issueId);
        if (task) {
          const receipt = getPatrol().queueCodeReview(input.teamId, input.issueId, {
            commentId: input.commentId,
            filePath: input.filePath,
            lineNumber: input.lineNumber,
            body: input.body,
            instruction: input.instruction,
          });
          return {
            status: 'queued', channel: 'patrol',
            target: receipt.sessionId ?? receipt.patrolId,
            receipt: JSON.stringify(receipt),
          };
        }
      } catch (error) {
        // 没有轮巡配置/任务时回退到单次运行的原会话；其它错误继续交给 run 回退并记录失败回执。
        if (error instanceof AppError && error.code === 'NOT_FOUND') {
          // fall through
        } else {
          return {
            status: 'failed', channel: 'none',
            error: error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800),
          };
        }
      }
      const connection = getIssueHandle().sqlite.prepare(`
        SELECT r.agent_id AS agentId, c.cwd AS cwd, c.session_key AS sessionKey
          FROM runs r
          JOIN agent_connections c ON c.last_run_id = r.id
         WHERE r.issue_id = ? AND c.session_key <> ''
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
      `).get(input.issueId) as { agentId: string; cwd: string | null; sessionKey: string } | undefined;
      if (!connection?.sessionKey) {
        return { status: 'failed', channel: 'none', error: '没有可续接的原执行会话，也没有轮巡返修队列' };
      }
      try {
        const run = getRunService().start(input.issueId, {
          agentId: connection.agentId,
          ...(connection.cwd ? { repoPath: connection.cwd } : {}),
          sessionKey: connection.sessionKey,
          sessionMode: 'resume',
          prompt: input.instruction,
        });
        return {
          status: 'dispatched', channel: 'session', target: run.id,
          receipt: JSON.stringify({ runId: run.id, sessionKey: connection.sessionKey }),
        };
      } catch (error) {
        return {
          status: 'failed', channel: 'none',
          error: error instanceof Error ? error.message.slice(0, 800) : String(error).slice(0, 800),
        };
      }
    },
  });
  registerIssueDeliveryRoutes(app, {
    service: getDeliveryService,
    guard: (request, id, action) => {
      const actor = guardWrite(getIssueHandle(), request, () => authService(), {
        resourceType: 'issue', resourceId: id, action: action === 'read' ? 'read' : 'write',
      });
      if (action === 'rollback' && actor) {
        const row = getIssueHandle().sqlite.prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
          .get(id) as { teamId: string } | undefined;
        if (!row) throw appError('NOT_FOUND', '资源不存在');
        // 回滚会改写目标分支，必须与轮巡配置同级的 settings.update 权限。
        const permitted = authorizeTeam(getIssueHandle(), {
          userId: actor, teamId: row.teamId, resourceType: 'agent', action: 'write',
        });
        if (!permitted.allowed) throw appError('FORBIDDEN', '一键回滚需要团队管理员权限');
      }
      return actor;
    },
  });
  wakePatrolAfterBudgetUnlock = (teamId) => {
    if (!teamId) return;
    try {
      getPatrol().notify(teamId, { kind: 'settings' });
    } catch {
      // 团队尚未配置轮巡时无需唤醒；预算策略本身已生效。
    }
  };
  registerSmartIssues(app, {
    db: getIssueHandle, issues: () => getIssueServices().service, authorize: authorizeAgentTeam,
    devices,
    draft: (...args) => getPatrol().draftIssues(...args),
    catalog: async (team, actor, agentId) => {
      const { name } = getPatrol().authorizedAgent(team, actor, { agentId, permission: 'read-only' });
      const { models } = await getPatrol().models(team, actor, agentId);
      return { name, models };
    },
    desktop: request => isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip),
  });
  // TAN-11187：手机预览/推荐/确认通道。预览只排队到已配对电脑，云端不写业务数据。
  registerSmartPreviewRoutes(app, {
    db: getIssueHandle,
    devices,
    authorize: authorizeAgentTeam,
  });
  registerMobileExecution(app, getRunHandle, tunnelRegistry, authorizeAgentTeam);
  registerPatrolRoutes(app, {
    overviewDb: getRunHandle,
    overviewDevice: request => {
      const device = resolveRequestDevice(request, deviceAccessDeps);
      return device?.source === 'device-token' ? device : null;
    },
    service: getPatrol, authorize: authorizeAgentTeam, dbPath: () => getRunHandle().path,
    desktop: (request) => isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip),
    // AND-20: mobile sessions may configure and control patrol; the route still enforces settings.update.
    remote: (request) => {
      const header = request.headers.authorization;
      if (typeof header !== 'string' || !header.trim()) return false;
      actorIdFromRequest(request, () => authService());
      return true;
    },
    // AND-20: lease routes resolve the paired PC from a device token or JWT + device header.
    device: (request) => {
      const context = resolveRequestDevice(request, deviceAccessDeps);
      return context ? { deviceId: context.deviceId, teamId: context.teamId } : null;
    },
  });
  // TAN-11183：桌面自动入云已按设备/智能体托管桥接时，不再启动旧的单智能体环境变量桥，
  // 避免同一智能体被两个循环重复领取。手工环境变量仅保留给非桌面/旧客户端。
  if (env['DAEX_CHAT_CLOUD_URL'] && !desktopCloudEnabled) {
    let stopChat: (() => void) | undefined;
    app.addHook('onReady', async () => {
      try {
        stopChat = startCloudBridge({
          db: getRunHandle(),
          env,
          warn: (reason) => app.log.warn({ reason }, '云聊桥'),
        });
      } catch (error) {
        // 配置错误不能让整个本地服务起不来；桥保持关闭，日志给出可读原因。
        app.log.error(
          { err: error instanceof Error ? error.message : String(error) },
          '云聊桥未启动',
        );
      }
    });
    app.addHook('onClose', async () => { stopChat?.(); });
  }
  const patrolCloudUrl = env['DAEX_PATROL_CLOUD_URL']?.trim();
  const patrolDeviceToken = env['DAEX_PATROL_DEVICE_TOKEN']?.trim();
  const patrolCloudScope = (env['DAEX_PATROL_CLOUD_SCOPE'] ?? env['DAEX_PATROL_TEAM'])?.trim();
  const patrolCloudConfigured = Boolean(patrolCloudUrl && patrolDeviceToken && patrolCloudScope);
  let patrolCloud: PatrolCloudExecutor | undefined;
  if ((env['ELECTRON_RUN_AS_NODE'] === '1' && env['DAEX_PATROL_LOOP'] !== '0') || patrolCloudConfigured) {
    app.addHook('onReady', async () => {
      getPatrol().start();
      if (!patrolCloudConfigured) return;
      // AND-21：PC 以配对设备身份领取云端租约和命令，复用本机调度器执行。
      patrolCloud = new PatrolCloudExecutor({
        baseUrl: patrolCloudUrl!,
        token: patrolDeviceToken!,
        scope: patrolCloudScope!,
        local: getPatrol(),
        actorId: env['DAEX_PATROL_ACTOR']?.trim() || 'local-user',
        logger: (message) => app.log.warn({ patrolCloud: true }, message),
      });
      patrolCloud.start();
    });
  }
  // TAN-11187：桌面侧领取手机预览任务，复用本机规划智能体；未配置时保持关闭。
  const smartCloudUrl = env['DAEX_SMART_CLOUD_URL']?.trim();
  const smartCloudToken = env['DAEX_SMART_DEVICE_TOKEN']?.trim();
  const smartCloudTeam = env['DAEX_SMART_TEAM_ID']?.trim();
  let smartPreviewCloud: SmartPreviewCloudExecutor | undefined;
  if (smartCloudUrl && smartCloudToken && smartCloudTeam) {
    app.addHook('onReady', async () => {
      smartPreviewCloud = new SmartPreviewCloudExecutor({
        baseUrl: smartCloudUrl,
        deviceToken: smartCloudToken,
        teamId: smartCloudTeam,
        ...(env['DAEX_SMART_CLAIM_ID']?.trim()
          ? { claimId: env['DAEX_SMART_CLAIM_ID']!.trim() }
          : {}),
        resolveAgentId: (item) => {
          if (!item.localAgentId) return item.agentId;
          const localTeam =
            findIdMapByCloud(getRunHandle().sqlite, 'team', item.teamId)?.localId ?? item.teamId;
          const row = getRunHandle().sqlite
            .prepare(
              `SELECT id FROM agents
                WHERE local_agent_id = ? AND (team_id = ? OR team_id IS NULL)
                ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(item.localAgentId, localTeam) as { id: string } | undefined;
          return row?.id ?? item.agentId;
        },
        resolveTeamId: (item) =>
          findIdMapByCloud(getRunHandle().sqlite, 'team', item.teamId)?.localId ?? item.teamId,
        resolveProjectId: (item) => {
          if (!item.project.id) return undefined;
          return (
            findIdMapByCloud(getRunHandle().sqlite, 'project', item.project.id)?.localId ??
            item.project.id
          );
        },
        draft: (input, signal) =>
          getPatrol().draftIssues(
            input.teamId,
            env['DAEX_SMART_ACTOR_ID']?.trim() || input.actorId,
            {
              agentId: input.agentId,
              model: input.model,
              prompt: input.prompt,
              projectId: input.projectId,
              projectName: input.projectName,
            },
            signal,
          ),
        logger: (message) => app.log.warn({ smartPreviewCloud: true }, message),
      });
      smartPreviewCloud.start();
    });
  }
  app.addHook('preClose', async () => {
    smartPreviewCloud?.stop();
    await patrolCloud?.stop();
    await patrol?.close();
  });
  // TAN-11027：周期同步与调度 Agent；与派单共用库，默认关闭循环，需 DAEX_SCHEDULE_LOOP=1。
  let scheduleService: ScheduleService | undefined;
  const getScheduleService = (): ScheduleService => {
    if (!scheduleService) {
      scheduleService = new ScheduleService(getRunHandle(), {
        deliver: (config, issueIds) => {
          const dispatcher = getDispatcherService();
          const delivered: string[] = [];
          const pending: string[] = [];
          const failed: string[] = [];
          const skipped: string[] = [];
          const deliveredRuns: Record<string, string> = {};
          for (const issueId of issueIds) {
            // 只有 Worker 从真实入口领取并留下 runId 才算确认交付。
            const confirmed = dispatcher.confirmScheduleDelivery(issueId, config.agentId);
            if (confirmed) {
              delivered.push(issueId);
              deliveredRuns[issueId] = confirmed;
              continue;
            }
            const receipt = dispatcher.deliverToAgent(issueId, config.agentId, 'schedule', config.id);
            if (!receipt) {
              // 实时资格拒绝不是投递失败：不写指派/run/队列/调度状态，直接跳过。
              if (dispatcher.eligibleForSchedule(issueId)) failed.push(issueId);
              else skipped.push(issueId);
            } else if (receipt.pending) pending.push(issueId);
            else {
              delivered.push(issueId);
              if (receipt.runId) deliveredRuns[issueId] = receipt.runId;
            }
          }
          return { delivered, failed, pending, skipped, deliveredRuns, detail: `调度 Agent ${config.agentId}` };
        },
      });
    }
    return scheduleService;
  };
  const scheduleActor = (request: unknown): { actorId: string; teamId: string | null; teamIds: string[]; admin: boolean } | null => {
    const headers = (request as { headers?: Record<string, unknown> }).headers ?? {};
    const header = headers['authorization'];
    const match = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (match?.[1]) {
      try {
        const { user } = authService().me(match[1]);
        getProjectService();
        if (!projectHandle) throw new Error('project db 未就绪');
        const teamIds = (projectHandle.sqlite
          .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ?')
          .all(user.id) as Array<{ teamId: string }>).map((row) => row.teamId);
        return { actorId: user.id, teamId: teamIds[0] ?? null, teamIds, admin: false };
      } catch {
        // 用户凭据无效时继续回退到桌面静态令牌。
      }
    }
    const staticToken = headers['x-daex-token'];
    if (typeof staticToken === 'string' && config.authToken && staticToken === config.authToken) {
      return { actorId: 'dashboard', teamId: null, teamIds: [], admin: true };
    }
    return null;
  };
  const authorizeSchedule = (
    request: unknown,
    scope: 'team' | 'project',
    refId: string,
    permission: 'read' | 'write',
  ): void => {
    const actor = scheduleActor(request);
    if (!actor) throw appError('UNAUTHORIZED', '请先登录 Daxe');
    if (scope === 'team') {
      if (!actor.admin && !actor.teamIds.includes(refId)) throw appError('FORBIDDEN', '无权访问该团队');
      return;
    }
    getProjectService();
    if (!projectHandle) throw new Error('project db 未就绪');
    if (!canAccessProject(projectHandle.sqlite, refId, actor)) {
      throw appError('NOT_FOUND', '项目不存在或无权访问');
    }
    if (permission === 'write' && !actor.admin) {
      const teams = new TeamsService(getDemoHandle());
      const projectTeams = (projectHandle.sqlite
        .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ?')
        .all(refId) as Array<{ teamId: string }>).map((row) => row.teamId);
      const legacy = projectHandle.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(refId) as { teamId: string | null } | undefined;
      const candidates = projectTeams.length ? projectTeams : [legacy?.teamId].filter((id): id is string => Boolean(id));
      const allowed = candidates.some((teamId) => {
        try {
          teams.requirePermission(teamId, actor.actorId, 'issue.write');
          return true;
        } catch {
          return false;
        }
      });
      if (!allowed) throw appError('FORBIDDEN', '没有该项目的调度配置权限');
    }
  };
  const visibleScheduleScopes = (request: unknown): Set<string> | null => {
    const actor = scheduleActor(request);
    if (!actor) return new Set<string>();
    if (actor.admin) return null;
    getProjectService();
    if (!projectHandle) throw new Error('project db 未就绪');
    const projects = (projectHandle.sqlite.prepare('SELECT id FROM projects').all() as Array<{ id: string }>)
      .filter((row) => canAccessProject(projectHandle!.sqlite, row.id, actor))
      .map((row) => `project:${row.id}`);
    return new Set([...actor.teamIds.map((teamId) => `team:${teamId}`), ...projects]);
  };
  registerScheduleRoutes(app, {
    service: getScheduleService,
    authorize: authorizeSchedule,
    visibleScopes: visibleScheduleScopes,
  });
  if (env['DAEX_SCHEDULE_LOOP']?.trim() === '1') {
    app.addHook('onReady', async () => getScheduleService().startLoop());
  }
  app.addHook('onClose', async () => {
    scheduleService?.stopLoop();
    scheduleService = undefined;
  });
  // TAN-11028：调度计划的 REST 入口，与 MCP 工具共用同一 service 与分析逻辑。
  let dispatchPlanService: DispatchPlanService | undefined;
  const getDispatchPlanService = (): DispatchPlanService => {
    if (!dispatchPlanService) {
      dispatchPlanService = new DispatchPlanService(getRunHandle(), { stateRules: teamStateRules() });
    }
    return dispatchPlanService;
  };
  const authorizeDispatchPlan = (request: unknown, teamId: string, permission: 'read' | 'write') => {
    const actor = scheduleActor(request);
    if (!actor) throw appError('UNAUTHORIZED', '请先登录 Daxe');
    if (!actor.admin) {
      if (!actor.teamIds.includes(teamId)) throw appError('FORBIDDEN', '无权访问该团队');
      if (permission === 'write') {
        new TeamsService(getDemoHandle()).requirePermission(teamId, actor.actorId, 'issue.write');
      }
    }
    return { type: 'user' as const, id: actor.actorId };
  };
  registerDispatchPlanRoutes(app, {
    service: getDispatchPlanService,
    authorize: authorizeDispatchPlan,
    visibleTeams: (request) => {
      const actor = scheduleActor(request);
      return actor?.admin ? null : (actor?.teamIds ?? []);
    },
  });
  // TAN-11077：周期快照提案。生成只试运行，人工审批后才写事项并推进游标。
  let scheduleProposalService: ScheduleProposalService | undefined;
  const getScheduleProposalService = (): ScheduleProposalService => {
    if (!scheduleProposalService) {
      scheduleProposalService = new ScheduleProposalService({
        handle: getRunHandle(),
        schedule: getScheduleService(),
        plans: getDispatchPlanService(),
        authorize: authorizeDispatchPlan,
      });
    }
    return scheduleProposalService;
  };
  registerScheduleProposalRoutes(app, { service: getScheduleProposalService });
  // TAN-11074：设备级 Worker 授权。设备 token 只交给 DeviceService 校验，注册记录只存 device_id。
  const workerAccess = new WorkerAccessService({
    db: getRunHandle,
    ...(options.workerAccess?.now ? { now: options.workerAccess.now } : {}),
    ...(options.workerAccess?.offlineAfterMs !== undefined
      ? { offlineAfterMs: options.workerAccess.offlineAfterMs }
      : {}),
    ...(options.workerAccess?.lookupAccount ? { lookupAccount: options.workerAccess.lookupAccount } : {}),
    authenticateDevice: (token) => devices().authenticate(token),
  });
  // TAN-11078：在既有派单/授权之上串起 issue-run-session 绑定与恢复。
  let dispatchSessionService: DispatchSessionService | undefined;
  const getDispatchSessionService = (): DispatchSessionService =>
    (dispatchSessionService ??= new DispatchSessionService({
      handle: getRunHandle(),
      dispatcher: getDispatcherService(),
      access: workerAccess,
      connections: new AgentConnectionService(getRunHandle(), {
        vault: { get: (id) => getSecretVault().get(id) },
      }),
      ...(options.workerAccess?.now ? { now: options.workerAccess.now } : {}),
    }));
  registerAgentWorkerRoutes(app, {
    auth: getMcpAuthService,
    access: workerAccess,
    sessions: getDispatchSessionService(),
    authorizeTeam: authorizeAgentTeam,
    trustForwardedProto: env['DAEX_MCP_TRUST_PROXY'] === '1',
    remoteEnabled: () => env['DAEX_MCP_REMOTE_ENABLED'] === '1',
  });
  const isRelayDesktop = env['ELECTRON_RUN_AS_NODE'] === '1';
  if (!isRelayDesktop) registerRelayHub(app, jwt => authService().me(jwt).user.id);
  const scanRelays = isRelayDesktop ? registerDesktopRelay(app, getRunHandle, cloudSession) : undefined;
  registerAgentMemoryRoutes(app, {
    scanRelays,
    relayCloud: isRelayDesktop && cloudSession && centralAuthBaseUrl?.startsWith('https://') ? centralAuthBaseUrl : null,
    remoteLanOrigins: () => {
      const address = app.server.address();
      const port = typeof address === 'object' && address ? address.port : config.port;
      return collectLanOrigins(port);
    },
    delegation: getMcpDelegation,
    onMcpConnect: seedMcpDelegationMemory,
    discoverLocalSources: options.localMemorySources,
    isDesktopRequest,
    accountId: agentAccount,
    authorizePersonal: (request) => {
      const actor = actorIdFromRequest(request, () => authService());
      if (actor) return actor;
      if (isDesktopRequest(request) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip)) return 'local-user';
      throw appError('UNAUTHORIZED', '请先登录 Daxe');
    },
    ...(env['ELECTRON_RUN_AS_NODE'] === '1' && {
      authorizeCommon: (request: FastifyRequest) => {
        if (!isDesktopRequest(request) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip)) {
          throw appError('FORBIDDEN', '共有记忆仅供当前桌面工作区使用');
        }
        return 'local-user';
      },
    }),
    db: getRunHandle,
    dispatcher: getDispatcherService,
    memory: agentMemory,
    engine: agentMemory,
    connections: memoryConnections,
    access: workerAccess,
    sessions: getDispatchSessionService(),
    auth: getMcpAuthService,
    authorizeTeam: authorizeAgentTeam,
    trustForwardedProto: env['DAEX_MCP_TRUST_PROXY'] === '1',
    remoteEnabled: () => env['DAEX_MCP_REMOTE_ENABLED'] === '1',
  });
  // 重启恢复：幂等对齐会话与 run/job，失败不阻断服务启动。
  app.addHook('onReady', async () => {
    try {
      getDispatchSessionService().recover();
    } catch {
      // 启动恢复失败只留审计缺失，下一次 claim / 显式 recover 会重试。
    }
  });
  if (env['DAEX_DISPATCH_LOOP']?.trim() === '1') {
    app.addHook('onReady', async () => getDispatcherService().startLoop());
  }
  app.addHook('onClose', async () => {
    dispatcherService?.stopLoop();
    dispatcherService = undefined;
  });

  // Daxe Studio 模板库、DESIGN.md 风格库、服务端脚手架/导入探测引擎（TAN-11264）
  // 与用户模板市场 / 版本历史 / registry.json 源 / 自定义视觉风格（TAN-11271）。
  const studioTemplateStoreDir =
    options.studioTemplates?.storageDir ??
    env['DAEX_STUDIO_TEMPLATE_DIR']?.trim() ??
    join(dirname(resolveDbPath(env)), 'studio-template-store');
  let studioTemplateMarketService: StudioTemplateMarketService | undefined;
  const getStudioTemplateMarketService = (): StudioTemplateMarketService => {
    if (!studioTemplateMarketService) {
      getProjectService();
      if (!projectHandle) throw new Error('project db 未就绪');
      studioTemplateMarketService = new StudioTemplateMarketService({
        sqlite: projectHandle.sqlite,
        storageDir: studioTemplateStoreDir,
        ...(options.studioTemplates ?? {}),
      });
    }
    return studioTemplateMarketService;
  };

  let studioScaffolderService: StudioScaffolderService | undefined;
  const getStudioScaffolderService = (): StudioScaffolderService => {
    if (!studioScaffolderService) {
      const market = getStudioTemplateMarketService();
      studioScaffolderService = new StudioScaffolderService({
        projects: getProjectService,
        sqlite: () => {
          getProjectService();
          if (!projectHandle) throw new Error('project db 未就绪');
          return projectHandle.sqlite;
        },
        memory: agentMemory,
        templateLibrary: {
          resolveForScaffold: (templateId, version, actor) =>
            market.resolveForScaffold(templateId, version, actor),
          recordUsage: (templateId) => market.recordUsage(templateId),
        },
        designPresetLibrary: {
          list: (filter, actor) => market.listDesignPresetsForScaffold(filter, actor),
          get: (id, actor) => market.getCustomDesignPreset(id, actor),
        },
        ...(options.studioScaffolder ?? {}),
      });
      for (const resolver of market.createSourceResolvers()) {
        if (!studioScaffolderService.resolverRegistry.has(resolver.sourceType)) {
          studioScaffolderService.registerTemplateSourceResolver(resolver);
        }
      }
    }
    return studioScaffolderService;
  };
  registerStudioScaffolderRoutes(app, {
    service: getStudioScaffolderService,
    authorize: projectAuthorize,
    allowAnonymous: !config.authEnabled,
  });
  registerStudioTemplateRoutes(app, {
    service: getStudioTemplateMarketService,
    authorize: projectAuthorize,
    allowAnonymous: !config.authEnabled,
  });
  app.addHook('onClose', async () => {
    studioScaffolderService?.close();
    studioScaffolderService = undefined;
    studioTemplateMarketService = undefined;
  });

  // 首次启动引导的示例数据（TAN-9868）：逻辑在 scripts/demo.ts，这里只做懒初始化接线。
  app.get('/api/onboarding/workspace', async (request) => {
    if (env['NODE_ENV'] === 'production' && !isDesktopRequest(request)) {
      throw appError('FORBIDDEN', '请在 Daxe 桌面版设置本机工作目录');
    }
    return { path: readDefaultWorkspace() };
  });
  app.post('/api/onboarding/workspace', async (request, reply) => {
    if (env['NODE_ENV'] === 'production' && !isDesktopRequest(request)) {
      throw appError('FORBIDDEN', '请在 Daxe 桌面版设置本机工作目录');
    }
    const body = request.body as { path?: unknown } | undefined;
    const path = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!path) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'path 必填' } });
    try {
      const resolved = writeDefaultWorkspace(path);
      return reply.send({ ok: true, path: resolved });
    } catch (error) {
      return reply
        .status(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: error instanceof Error ? error.message : '路径不合法' } });
    }
  });
  let demoHandle: DbHandle | undefined;
  const getDemoHandle = (): DbHandle => {
    if (!demoHandle) {
      demoHandle = options.dbHandle ?? openDatabase(resolveDbPath(env));
      migrateDatabase(demoHandle);
    }
    return demoHandle;
  };
  app.get('/api/demo/status', async () => demoStatus(getDemoHandle()));
  app.post('/api/demo/seed', async () => seedDemo(getDemoHandle()));
  app.post('/api/demo/reset', async () => resetDemo(getDemoHandle()));

  // 测试用内置团队只在显式开启时创建。
  if (config.bootstrapDefaultTeam) {
    new TeamsService(getDemoHandle()).ensureDefaultTeam();
  } else if (env['ELECTRON_RUN_AS_NODE'] === '1') {
    new TeamsService(getDemoHandle()).removeUnusedBootstrapTeam();
  }

  /**
   * 兼容旧引导客户端：需要明确选中团队，复用正常事项路由及权限。
   */
  app.post('/api/onboarding/issue', async (request, reply) => {
    const body = request.body as { title?: unknown; description?: unknown } | undefined;
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    if (!title) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'title 必填' } });
    }
    const teamId = request.headers['x-daex-team'];
    if (typeof teamId !== 'string' || !teamId.trim()) {
      throw appError('VALIDATION_ERROR', '请先创建或加入团队，再创建事项');
    }
    const actor = actorIdFromRequest(request, () => authService());
    if (!actor) throw appError('UNAUTHORIZED', '请先登录');
    requireIssueCreatePermission(teamId, actor);
    const description = typeof body?.description === 'string' ? body.description.trim() : '';
    const issue = getIssueServices().service.create(
      { teamId, title, ...(description ? { description } : {}) },
      { type: 'user', id: actor },
    );
    return reply.status(201).send(issue);
  });
  app.addHook('onClose', async () => {
    if (demoHandle && demoHandle !== options.dbHandle) {
      closeDatabase(demoHandle);
      demoHandle = undefined;
    }
  });

  const hub = new SseHub();

  // SSE：支持 Last-Event-ID 断线重放；EventSource 不能带自定义头，故同时接受 query。
  app.get('/events', (request, reply) => {
    reply.hijack();
    const query = request.query as { lastEventId?: string };
    const raw = request.headers['last-event-id'] ?? query.lastEventId;
    const lastEventId = typeof raw === 'string' ? Number.parseInt(raw, 10) || 0 : 0;
    hub.attach(reply, lastEventId);
  });

  // SSE 发布入口（非 GET，需要 x-daex-token）。
  app.post('/events/publish', async (request) => {
    const body = request.body as { data?: string; event?: string } | undefined;
    if (!body?.data || typeof body.data !== 'string') {
      throw appError('VALIDATION_ERROR', 'data 必须是非空字符串');
    }
    return hub.publish(body.data, body.event);
  });

  // 验收用受保护写接口。
  app.post('/echo', async (request) => ({ ok: true, echo: request.body ?? null }));

  registerDevSourceUpdateRoutes(app, {
    env,
    repoRoot: env['DAEX_REPO_ROOT']?.trim() || resolve(import.meta.dirname, '../../..'),
    ...(env['DAEX_SOURCE_UPDATE_STATE']?.trim()
      ? { statePath: env['DAEX_SOURCE_UPDATE_STATE'].trim() }
      : {}),
  });

  return app;
}
