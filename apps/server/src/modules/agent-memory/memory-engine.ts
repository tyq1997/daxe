import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { SecretVault } from '../secrets/vault.ts';
import type {
  MemoryBackend,
  MemoryBackendCheck,
  MemoryBackendStatus,
  MemoryListedMessage,
  MemoryMessage,
  MemoryRecord,
  MemoryScopeKey,
  MemorySearchHit,
} from './backend.ts';
import { createOpenAiChatLlm, DEFAULT_DERIVER_TIMEOUT_MS, type DeriverOptions } from './deriver.ts';
import {
  MemoryEngineConfigStore,
  type MemoryEngineConfigPatch,
  type MemoryEngineConfigView,
  type MemoryEngineMode,
  type ResolvedMemoryEngineConfig,
} from './engine-config.ts';
import { HonchoMemory } from './honcho.ts';
import {
  createHonchoSdkSourceFactory,
  migrateHonchoToSqlite,
  type HonchoMigrationProgress,
  type HonchoMigrationSourceFactory,
  type HonchoMigrationStats,
} from './migrate.ts';
import { SqliteMemoryBackend, type SqliteMemoryBackendOptions } from './sqlite-memory.ts';
import { createOpenAiEmbedding } from './vector-search.ts';

export interface MemoryEngineOptions {
  db: () => DbHandle;
  env: NodeJS.ProcessEnv;
  /** 懒初始化密钥保险库：只有真正读写 API Key 时才触发。 */
  vault?: () => SecretVault | undefined;
  /** 兼容 TAN-11076 的本地导入判定（Honcho 搜索带本地导入时扩大过滤范围）。 */
  hasLocalImports?: (teamId: string) => boolean;
  /** 测试可注入 fetch 与迁移源。 */
  fetchImpl?: typeof fetch;
  honchoSource?: HonchoMigrationSourceFactory;
  now?: () => Date;
}

interface ActiveBackend {
  fingerprint: string;
  mode: MemoryEngineMode;
  backend: MemoryBackend;
  sqlite?: SqliteMemoryBackend;
}

/**
 * TAN-11226：Daxe 记忆后端统一路由器。
 *
 * - 默认模式 `builtin`：内置 SQLite + FTS5 + 可选向量/Deriver，不依赖任何 Honcho 进程；
 * - `honcho` 模式：继续使用外置/云端或用户显式启用的旧本机 Honcho；
 * - 每次调用按持久化配置 + env 解析出有效模式，配置变更（PUT engine-config / 迁移切回）
 *   立即生效；旧的 SqliteMemoryBackend 会被关闭以清理 Deriver 定时器。
 *
 * 实现 MemoryBackend 后，所有现有调用方（7 类 Harness 原生钩子、MCP 工具、远端 DSH 桥接、
 * 记忆库页面）无需修改即可在两种后端间切换。
 */
export class MemoryEngine implements MemoryBackend {
  readonly config: MemoryEngineConfigStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly db: () => DbHandle;
  private readonly fetchImpl?: typeof fetch;
  private readonly honchoSource?: HonchoMigrationSourceFactory;
  private readonly now: () => Date;
  private readonly hasLocalImports?: (teamId: string) => boolean;
  private active?: ActiveBackend;
  private resolvedCache?: { key: string; resolved: ResolvedMemoryEngineConfig };

  constructor(options: MemoryEngineOptions) {
    this.env = options.env;
    this.db = options.db;
    this.fetchImpl = options.fetchImpl;
    this.honchoSource = options.honchoSource;
    this.hasLocalImports = options.hasLocalImports;
    this.now = options.now ?? (() => new Date());
    this.config = new MemoryEngineConfigStore({
      db: options.db,
      env: options.env,
      ...(options.vault ? { vault: options.vault } : {}),
      now: this.now,
    });
  }

  /** 不触库：仅显式设置环境变量时启用自动上下文注入。 */
  get injectContext(): boolean {
    return this.env['DAEX_HONCHO_INJECT_CONTEXT'] === '1';
  }

  configView(): MemoryEngineConfigView {
    return this.config.view();
  }

  updateConfig(patch: MemoryEngineConfigPatch): MemoryEngineConfigView {
    const view = this.config.update(patch);
    this.invalidate();
    return view;
  }

  status(teamId: string): MemoryBackendStatus {
    const { entry } = this.current();
    const status = entry.backend.status(teamId);
    if (entry.mode === 'builtin') {
      return {
        ...status,
        engine: status.engine ?? 'sqlite-fts5',
        configured: true,
        message: status.message ?? '内置轻量记忆引擎 · 在线',
      };
    }
    return { ...status, engine: status.engine ?? 'honcho' };
  }

  async search(teamId: string, query: string, limit?: number, scope?: MemoryScopeKey): Promise<MemorySearchHit[]> {
    return this.current().entry.backend.search(teamId, query, limit, scope);
  }

  async remember(teamId: string, author: string, content: string, scope?: MemoryScopeKey) {
    return this.current().entry.backend.remember(teamId, author, content, scope);
  }

  async rememberEntries(
    teamId: string,
    author: string,
    contents: readonly string[],
    scope?: MemoryScopeKey,
    fileName?: string,
  ) {
    return this.current().entry.backend.rememberEntries(teamId, author, contents, scope, fileName);
  }

  async rememberRecords(scope: MemoryScopeKey, author: string, records: readonly MemoryRecord[]): Promise<void> {
    return this.current().entry.backend.rememberRecords(scope, author, records);
  }

  async indexImport(
    scope: MemoryScopeKey,
    key: string,
    revision: string,
    offset: number,
    contents: string[],
    title: string,
  ): Promise<void> {
    return this.current().entry.backend.indexImport(scope, key, revision, offset, contents, title);
  }

  async removeImportRevision(teamId: string, key: string, revision: string): Promise<void> {
    return this.current().entry.backend.removeImportRevision(teamId, key, revision);
  }

  async projectReferences(scope: MemoryScopeKey, query: string): Promise<string[]> {
    return this.current().entry.backend.projectReferences(scope, query);
  }

  async listMessages(
    scope: MemoryScopeKey,
    page: number,
    query?: string,
    peerIds?: readonly string[],
  ): Promise<{ items: MemoryListedMessage[]; hasMore: boolean }> {
    return this.current().entry.backend.listMessages(scope, page, query, peerIds);
  }

  async getMessage(scope: MemoryScopeKey, id: string): Promise<MemoryMessage> {
    return this.current().entry.backend.getMessage(scope, id);
  }

  async forget(teamId: string, scope: MemoryScopeKey): Promise<{ session: string; deleted: true }> {
    return this.current().entry.backend.forget(teamId, scope);
  }

  async check(teamId: string): Promise<MemoryBackendCheck> {
    const { entry } = this.current();
    const result = await entry.backend.check(teamId);
    if (entry.mode === 'builtin') {
      return { ...result, engine: result.engine ?? 'sqlite-fts5', message: result.message ?? '内置轻量记忆引擎 · 在线' };
    }
    return { ...result, engine: result.engine ?? 'honcho' };
  }

  /** 当前生效的向量/Deriver 后台队列（仅内置模式有）。 */
  activeSqlite(): SqliteMemoryBackend | undefined {
    return this.current().entry.sqlite;
  }

  /** 等待已入队的向量写入/推演结束，供单测与关停前使用。 */
  async flush(): Promise<void> {
    await this.current().entry.sqlite?.flush();
  }

  /**
   * 旧 Honcho → 内置 SQLite 一键迁移。成功后（configStore 存在时）切回 builtin 并返回
   * switchedToBuiltin=true；所有写入按稳定主键幂等，重复执行不会产生重复记录。
   */
  async migrateFromHoncho(
    teamId: string,
    options: { batchSize?: number; onProgress?: (progress: HonchoMigrationProgress) => void } = {},
  ): Promise<HonchoMigrationStats> {
    const resolved = this.config.resolve();
    if (!this.honchoSource && !honchoConfigured(resolved.honcho.baseUrl, resolved.honcho.apiKey)) {
      throw appError(
        'VALIDATION_ERROR',
        '旧 Honcho 尚未配置：请先在记忆引擎配置中填写外置 Honcho URL 与 API Key（或设置 DAEX_HONCHO_* 环境变量）',
      );
    }
    const source = this.honchoSource ?? createHonchoSdkSourceFactory({
      baseUrl: resolved.honcho.baseUrl,
      ...(resolved.honcho.apiKey ? { apiKey: resolved.honcho.apiKey } : {}),
      workspacePrefix: resolved.honcho.workspacePrefix,
      timeoutMs: resolved.honcho.timeoutMs,
    });
    const stats = await migrateHonchoToSqlite({
      db: this.db(),
      teamId,
      source,
      ...(options.batchSize ? { batchSize: options.batchSize } : {}),
      now: this.now,
      configStore: this.config,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    this.invalidate();
    return stats;
  }

  close(): void {
    this.invalidate();
  }

  private invalidate(): void {
    this.active?.sqlite?.close();
    this.active = undefined;
    this.resolvedCache = undefined;
  }

  private current(): { entry: ActiveBackend; resolved: ResolvedMemoryEngineConfig } {
    // 配置只在持久化行或 env 变化时重新解析（SecretVault.resolve 会更新 last_used_at，
    // 若每次 search 都解密会带来无意义的写放大）。
    const cacheKey = JSON.stringify({ stored: this.config.readStored(), env: this.env });
    let resolved = this.resolvedCache?.key === cacheKey ? this.resolvedCache.resolved : undefined;
    if (!resolved) {
      resolved = this.config.resolve();
      this.resolvedCache = { key: cacheKey, resolved };
    }
    const fingerprint = JSON.stringify({
      backend: resolved.backend,
      embedding: resolved.embedding,
      deriver: resolved.deriver,
      honcho: resolved.honcho,
      injectContext: this.injectContext,
    });
    if (this.active?.fingerprint === fingerprint) {
      return { entry: this.active, resolved };
    }
    this.invalidate();
    if (resolved.backend === 'builtin') {
      const sqlite = new SqliteMemoryBackend(this.db(), this.sqliteOptions(resolved));
      this.active = { fingerprint, mode: 'builtin', backend: sqlite, sqlite };
    } else {
      const honcho = new HonchoMemory(this.honchoEnv(resolved), this.hasLocalImports);
      this.active = { fingerprint, mode: 'honcho', backend: honcho };
    }
    return { entry: this.active, resolved };
  }

  private sqliteOptions(resolved: ResolvedMemoryEngineConfig): SqliteMemoryBackendOptions {
    const options: SqliteMemoryBackendOptions = {};
    if (resolved.embedding.baseUrl && resolved.embedding.model) {
      options.embedding = {
        model: resolved.embedding.model,
        embed: createOpenAiEmbedding({
          baseUrl: resolved.embedding.baseUrl,
          model: resolved.embedding.model,
          ...(resolved.embedding.apiKey ? { apiKey: resolved.embedding.apiKey } : {}),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        }),
      };
    }
    if (resolved.deriver.enabled) {
      const deriver: DeriverOptions = {
        enabled: true,
        batchThreshold: resolved.deriver.batchThreshold,
        cooldownMs: resolved.deriver.cooldownMs,
      };
      if (resolved.deriver.baseUrl && resolved.deriver.model) {
        deriver.llm = createOpenAiChatLlm({
          baseUrl: resolved.deriver.baseUrl,
          model: resolved.deriver.model,
          ...(resolved.deriver.apiKey ? { apiKey: resolved.deriver.apiKey } : {}),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        deriver.timeoutMs = DEFAULT_DERIVER_TIMEOUT_MS;
      }
      options.deriver = deriver;
    } else {
      options.deriver = { enabled: false };
    }
    return options;
  }

  private honchoEnv(resolved: ResolvedMemoryEngineConfig): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      DAEX_HONCHO_BASE_URL: resolved.honcho.baseUrl,
      DAEX_HONCHO_WORKSPACE_PREFIX: resolved.honcho.workspacePrefix,
      DAEX_HONCHO_TIMEOUT_MS: String(resolved.honcho.timeoutMs),
    };
    if (resolved.honcho.apiKey) env['DAEX_HONCHO_API_KEY'] = resolved.honcho.apiKey;
    if (this.env['DAEX_HONCHO_INJECT_CONTEXT']) {
      env['DAEX_HONCHO_INJECT_CONTEXT'] = this.env['DAEX_HONCHO_INJECT_CONTEXT'];
    }
    return env;
  }
}

function honchoConfigured(baseUrl: string, apiKey: string | undefined): boolean {
  try {
    const url = new URL(baseUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (
      ((url.protocol === 'https:' && Boolean(apiKey)) ||
        (url.protocol === 'http:' && loopback)) &&
      !url.username && !url.password && !url.search && !url.hash
    );
  } catch {
    return false;
  }
}
