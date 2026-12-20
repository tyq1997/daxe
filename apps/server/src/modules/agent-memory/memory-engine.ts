import type { DbHandle } from '../../db/client.ts';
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
  type ResolvedMemoryEngineConfig,
} from './engine-config.ts';
import { SqliteMemoryBackend, type SqliteMemoryBackendOptions } from './sqlite-memory.ts';
import { createOpenAiEmbedding } from './vector-search.ts';

export interface MemoryEngineOptions {
  db: () => DbHandle;
  env: NodeJS.ProcessEnv;
  /** 懒初始化密钥保险库：只有真正读写 API Key 时才触发。 */
  vault?: () => SecretVault | undefined;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class MemoryEngine implements MemoryBackend {
  readonly config: MemoryEngineConfigStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly db: () => DbHandle;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => Date;
  private active?: { key: string; backend: SqliteMemoryBackend };

  constructor(options: MemoryEngineOptions) {
    this.env = options.env;
    this.db = options.db;
    this.fetchImpl = options.fetchImpl;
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
    return this.env['DAEX_MEMORY_INJECT_CONTEXT'] === '1';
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
    return { ...this.current().status(teamId), injectContext: this.injectContext };
  }

  async search(teamId: string, query: string, limit?: number, scope?: MemoryScopeKey): Promise<MemorySearchHit[]> {
    return this.current().search(teamId, query, limit, scope);
  }

  async remember(teamId: string, author: string, content: string, scope?: MemoryScopeKey) {
    return this.current().remember(teamId, author, content, scope);
  }

  async rememberEntries(
    teamId: string,
    author: string,
    contents: readonly string[],
    scope?: MemoryScopeKey,
    fileName?: string,
  ) {
    return this.current().rememberEntries(teamId, author, contents, scope, fileName);
  }

  async rememberRecords(scope: MemoryScopeKey, author: string, records: readonly MemoryRecord[]): Promise<void> {
    return this.current().rememberRecords(scope, author, records);
  }

  async indexImport(
    scope: MemoryScopeKey,
    key: string,
    revision: string,
    offset: number,
    contents: string[],
    title: string,
  ): Promise<void> {
    return this.current().indexImport(scope, key, revision, offset, contents, title);
  }

  async removeImportRevision(teamId: string, key: string, revision: string): Promise<void> {
    return this.current().removeImportRevision(teamId, key, revision);
  }

  async projectReferences(scope: MemoryScopeKey, query: string): Promise<string[]> {
    return this.current().projectReferences(scope, query);
  }

  async listMessages(
    scope: MemoryScopeKey,
    page: number,
    query?: string,
    peerIds?: readonly string[],
  ): Promise<{ items: MemoryListedMessage[]; hasMore: boolean }> {
    return this.current().listMessages(scope, page, query, peerIds);
  }

  async getMessage(scope: MemoryScopeKey, id: string): Promise<MemoryMessage> {
    return this.current().getMessage(scope, id);
  }

  async forget(teamId: string, scope: MemoryScopeKey): Promise<{ session: string; deleted: true }> {
    return this.current().forget(teamId, scope);
  }

  async check(teamId: string): Promise<MemoryBackendCheck> {
    return this.current().check(teamId);
  }

  /** 当前生效的向量/Deriver 后台队列（仅内置模式有）。 */
  activeSqlite(): SqliteMemoryBackend {
    return this.current();
  }

  /** 等待已入队的向量写入/推演结束，供单测与关停前使用。 */
  async flush(): Promise<void> {
    await this.current().flush();
  }

  close(): void {
    this.invalidate();
  }

  private invalidate(): void {
    this.active?.backend.close();
    this.active = undefined;
  }

  private current(): SqliteMemoryBackend {
    // Only memory settings can invalidate the local backend. Avoid serializing unrelated secrets.
    const env = Object.entries(this.env).filter(([name]) => /^DAEX_(MEMORY|EMBEDDING)_/.test(name));
    const key = JSON.stringify([this.config.readStored(), env]);
    if (this.active?.key === key) return this.active.backend;
    const options = this.sqliteOptions(this.config.resolve());
    this.invalidate();
    const backend = new SqliteMemoryBackend(this.db(), options);
    this.active = { key, backend };
    return backend;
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
}
