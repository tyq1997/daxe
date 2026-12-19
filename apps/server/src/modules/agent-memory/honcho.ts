import { createHash } from 'node:crypto';
import { Honcho } from '@honcho-ai/sdk';
import { z } from 'zod';
import { AppError, appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';

const ScopeRef = {
  projectId: z.string().trim().min(1).max(128).nullish(),
  connectionId: z.string().trim().min(1).max(128).nullish(),
};
export const MemorySearch = z.object({
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(10).optional(),
  ...ScopeRef,
}).strict();
export const MemorySave = z.object({
  content: z.string().trim().min(1).max(4000),
  ...ScopeRef,
}).strict();
export const COMMON_MEMORY_WORKSPACE = 'daxe-installation-common';
// 本机个人账号沿用原安装的记忆分区，已有导入索引和 Honcho 消息无需复制。
export const personalMemoryWorkspace = (ownerId: string) =>
  ownerId === 'local-user' ? COMMON_MEMORY_WORKSPACE : 'daxe-personal-' + digest(ownerId);
export const MemoryDestination = z.enum(['team', 'common', 'personal']);

export type HonchoFailureKind = 'timeout' | 'permission' | 'unavailable';

/**
 * TAN-11076：长期记忆的分区键。团队决定 Honcho workspace（跨团队拒绝），
 * 用户 + 项目决定 workspace 内的 session（同一用户跨设备共享，不同项目隔离）。
 * connection 只作来源与回执，不参与分区，避免记忆覆盖 C01 的原会话标识。
 */
export interface MemoryScopeKey {
  userId: string;
  teamId: string;
  projectId?: string | null;
  shared?: boolean;
}

export interface MemoryRecord {
  key: string;
  title: string;
  content: string;
}

export class HonchoMemory {
  private readonly pendingRecords = new Map<string, Promise<void>>();
  private readonly recentRecords = new Map<string, number>();
  readonly injectContext: boolean;

  private readonly hasLocalImports?: (teamId: string) => boolean;
  private readonly env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv, hasLocalImports?: (teamId: string) => boolean) {
    this.env = env;
    this.hasLocalImports = hasLocalImports;
    this.injectContext = env['DAEX_HONCHO_INJECT_CONTEXT'] === '1';
  }

  private get key() { return this.env['DAEX_HONCHO_API_KEY']?.trim() || undefined; }
  private get url() { return this.env['DAEX_HONCHO_BASE_URL']?.trim() || 'https://api.honcho.dev'; }
  private get prefix() { return this.env['DAEX_HONCHO_WORKSPACE_PREFIX']?.trim() || 'daxe'; }
  private get timeoutMs() { return parseTimeout(this.env['DAEX_HONCHO_TIMEOUT_MS']); }

  status(teamId: string) {
    let configured = false;
    try {
      const url = new URL(this.url);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      configured = (url.protocol === 'https:' && !!this.key || url.protocol === 'http:' && loopback) &&
        !url.username && !url.password && !url.search && !url.hash &&
        /^[a-zA-Z0-9_-]{1,32}$/.test(this.prefix);
    } catch {
      // Invalid base URL is shown as unconfigured.
    }
    return { configured, workspace: this.workspace(teamId), injectContext: this.injectContext };
  }

  async search(teamId: string, query: string, limit = 5, scope?: MemoryScopeKey) {
    return this.request(teamId, async (client) => {
      const redacted = redactSecrets(query);
      if (scope && (scope.shared || scope.teamId === personalMemoryWorkspace(scope.userId)) && this.hasLocalImports?.(teamId)) {
        const session = this.sessionId(scope);
        const matches = await client.search(redacted, { limit, filters: {
          OR: [{ session_id: session }, { metadata: { daxeImportScope: session } }],
        } });
        return matches.map(({ id, content, peerId }) => ({ id, content: content.slice(0, 4000), peerId }));
      }
      // 有作用域时只搜该用户/项目的 session；无作用域保留 TAN-11026 的团队级行为。
      const matches = scope
        ? await (await client.session(this.sessionId(scope))).search(redacted, { limit })
        : await client.search(redacted, { limit });
      return matches.map(({ id, content, peerId }) => ({ id, content: content.slice(0, 4000), peerId }));
    });
  }

  async remember(teamId: string, author: string, content: string, scope?: MemoryScopeKey) {
    const { id, session } = await this.rememberEntries(teamId, author, [content], scope);
    return { id, session };
  }

  async rememberEntries(teamId: string, author: string, contents: readonly string[], scope?: MemoryScopeKey, fileName?: string) {
    return this.request(teamId, async (client) => {
      const peer = await client.peer(`daxe-${digest(author)}`);
      const session = await client.session(this.sessionId(scope));
      const metadata = fileName ? { fileName: redactSecrets(fileName) } : undefined;
      const messages = await session.addMessages(contents.map((content) => peer.message(redactSecrets(content), { metadata })));
      return { id: messages[0]?.id ?? null, session: session.id, count: messages.length };
    });
  }

  async rememberRecords(scope: MemoryScopeKey, author: string, records: readonly MemoryRecord[]) {
    const prefix = this.workspace(scope.teamId) + '/' + this.sessionId(scope) + '/';
    const unique = new Map(records.map(item => [digest(item.key), item]));
    const entries = [...unique].filter(([id]) => (this.recentRecords.get(prefix + id) ?? 0) <= Date.now());
    // 一次读取一小批去重标记，避免逐条回放长会话时阻塞新消息。
    for (let offset = 0; offset < entries.length; offset += 12) {
      const batch = entries.slice(offset, offset + 12);
      const waiting = batch.map(([id]) => this.pendingRecords.get(prefix + id)).filter(Boolean);
      if (waiting.length) {
        await Promise.all(waiting);
        await this.rememberRecords(scope, author, batch.map(([, item]) => item));
        continue;
      }
      const fresh = batch;
      const save = this.request(scope.teamId, async client => {
        const session = await client.session(this.sessionId(scope));
        const filters = fresh.map(([id]) => ({ metadata: { daxeRecord: id } }));
        const existing = new Set<unknown>();
        for (let page = 1; ; page++) {
          const found = await session.messages({ filters: filters.length === 1 ? filters[0] : { OR: filters }, size: 100, page });
          for (const item of found.items) existing.add(item.metadata?.['daxeRecord']);
          if (!found.hasNextPage) break;
        }
        const missing = fresh.filter(([id]) => !existing.has(id));
        if (!missing.length) return;
        const peer = await client.peer(`daxe-${digest(author)}`);
        const chunks = [];
        for (const [id, { content, title }] of missing) {
          const characters = Array.from(redactSecrets(content));
          for (let index = 0; index < characters.length; index += 3500) {
            chunks.push(peer.message(characters.slice(index, index + 3500).join(''),
              { metadata: { daxeRecord: id, fileName: redactSecrets(title) } }));
          }
        }
        if (chunks.length) await session.addMessages(chunks);
      });
      for (const [id] of fresh) this.pendingRecords.set(prefix + id, save);
      try {
        await save;
        for (const [id] of fresh) {
          if (this.recentRecords.size >= 8192) this.recentRecords.delete(this.recentRecords.keys().next().value!);
          this.recentRecords.set(prefix + id, Date.now() + 30 * 60_000);
        }
      } finally {
        for (const [id] of fresh) this.pendingRecords.delete(prefix + id);
      }
    }
  }

  async indexImport(scope: MemoryScopeKey, key: string, revision: string, offset: number, contents: string[], title: string) {
    return this.request(scope.teamId, async client => {
      const session = await client.session('import-' + digest(key + revision));
      const metadata = { daxeImportScope: this.sessionId(scope), batch: offset, fileName: redactSecrets(title) };
      // A timeout can arrive after Honcho committed. Check the batch before replaying it.
      const existing = await session.messages({ filters: { metadata: { batch: offset } }, size: 1 });
      if (existing.items.length) return;
      const peer = await client.peer('daxe-local-import');
      await session.addMessages(contents.map(text => peer.message(redactSecrets(text), { metadata })));
    });
  }

  async removeImportRevision(teamId: string, key: string, revision: string) {
    await this.request(teamId, async client => { await (await client.session('import-' + digest(key + revision))).delete(); });
  }

  async projectReferences(scope: MemoryScopeKey, query: string) {
    if (!scope.projectId) return [];
    return this.request(scope.teamId, async client => {
      const session = await client.session(this.sessionId(scope));
      const text = redactSecrets(query).replace(/相关实现决策、验收结果与交接$/, '');
      const words = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
        .filter(item => item.isWordLike && item.segment.length >= 2).map(item => item.segment);
      const terms = [...new Set([...(text.match(/[a-z][a-z0-9_]*-\d+/gi) ?? []), ...words])]
        .filter(term => !['项目', '帮我', '一下', '继续', '这个', '之前', '现在', '修改'].includes(term)).slice(0, 8);
      // 按关键词各取一组候选，避免常见项目名挤掉真正相关的事项和旧决策。
      const pages = await Promise.all(terms.map(term => session.messages({ size: 24, reverse: true,
        filters: { metadata: { fileName: { icontains: term } } } })));
      const candidates = new Map(pages.flatMap(page => page.items.map(row => [row.id, row.content] as const)));
      if (!candidates.size) return (await session.messages({ size: 3, reverse: true })).items.map(row => row.content);
      const rank = (content: string) => {
        // 只比正文，不让来源 ID 或后续查问记忆的对话挤掉原始决策。
        const body = content.split('\n来源：')[0]!.toLowerCase();
        const echo = /记忆.{0,12}(核验|查找|验证|来源)|(?:读取|查找|查询|回忆).{0,18}(记忆|交接资料)|(?:不|禁止).{0,5}调用.{0,4}工具|未找到就|找不到就/i.test(body);
        const matches = terms.reduce((sum, term) =>
          sum + (body.includes(term.toLowerCase()) ? (/\d+$/.test(term) ? 10 : 1) : 0), 0);
        const score = matches + (matches >= 2 && /\n约束：/.test(body) ? 1 : 0);
        return { content, echo, score };
      };
      const ranked = [...candidates.values()].map(rank).sort((a, b) => b.score - a.score);
      const facts = ranked.filter(item => !item.echo && item.score > 0);
      return (facts.length ? facts : ranked).slice(0, 3).map(item => item.content);
    });
  }

  async listMessages(scope: MemoryScopeKey, page: number, query?: string, peerIds?: readonly string[]) {
    if (peerIds && peerIds.length === 0) return { items: [], hasMore: false };
    return this.request(scope.teamId, async (client) => {
      const session = await client.session(this.sessionId(scope));
      const term = query && redactSecrets(query);
      const peerSet = peerIds ? new Set(peerIds) : null;
      const filters: Record<string, unknown> = {};
      if (term) filters['metadata'] = { fileName: { icontains: term } };
      if (peerIds && peerIds.length === 1) filters['peer_id'] = peerIds[0];
      else if (peerIds && peerIds.length > 1) filters['peer_id'] = { in: [...peerIds] };
      // 批量回填时向量索引可能滞后，优先读取本作用域内能直接命中的标题。
      const result = await session.messages({
        page, size: 20, reverse: true,
        ...(Object.keys(filters).length ? { filters } : {}),
      });
      const rawMessages = term && !result.items.length && page === 1
        ? await session.search(term, { limit: 20 }) : result.items;
      const messages = peerSet ? rawMessages.filter((msg) => !msg.peerId || peerSet.has(msg.peerId)) : rawMessages;
      return {
        items: messages.map(({ id, content, createdAt, metadata, peerId }) => ({
          id, title: typeof metadata?.['fileName'] === 'string' ? metadata['fileName']
            : Array.from(content.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 80).join(''),
          createdAt,
          ...(peerId ? { peerId } : {}),
        })),
        hasMore: result?.hasNextPage ?? false,
      };
    });
  }

  async getMessage(scope: MemoryScopeKey, id: string) {
    return this.request(scope.teamId, async (client) => {
      try {
        const session = await client.session(this.sessionId(scope));
        const { sessionId, content, createdAt } = await session.getMessage(id);
        if (sessionId !== session.id) throw appError('NOT_FOUND', '记忆条目不存在');
        return { id, content, createdAt };
      } catch (error) {
        if ((error as { status?: number } | undefined)?.status === 404) {
          throw appError('NOT_FOUND', '记忆条目不存在');
        }
        throw error;
      }
    });
  }

  /** TAN-11076：删除一个作用域的长期记忆 session，不触碰任何原生会话连接。 */
  async forget(teamId: string, scope: MemoryScopeKey): Promise<{ session: string; deleted: true }> {
    return this.request(teamId, async (client) => {
      const session = await client.session(this.sessionId(scope));
      await session.delete();
      return { session: session.id, deleted: true as const };
    });
  }

  private sessionId(scope?: MemoryScopeKey): string {
    if (scope && (scope.shared || scope.teamId === COMMON_MEMORY_WORKSPACE)) return `daxe-team-memory-${digest(`${scope.teamId}|${scope.projectId ?? ''}`)}`;
    return scope
      ? `daxe-memory-${digest(`${scope.teamId}|${scope.userId}|${scope.projectId ?? ''}`)}`
      : 'daxe-shared-memory';
  }

  /** TAN-11026：真实探测团队工作区连通性，供 Agent 记忆连接的「检测」使用。 */
  async check(teamId: string): Promise<{ ok: true; workspace: string }> {
    return this.request(teamId, async (client) => {
      await client.search('daxe-memory-connection-check', { limit: 1 });
      return { ok: true as const, workspace: this.workspace(teamId) };
    });
  }

  private workspace(teamId: string): string {
    return `${this.prefix}-${digest(teamId)}`;
  }

  private async request<T>(teamId: string, run: (client: Honcho) => Promise<T>): Promise<T> {
    if (!this.status(teamId).configured) throw new AppError('VALIDATION_ERROR', 'Honcho 尚未配置', 503);
    try {
      const client = new Honcho({
        workspaceId: this.workspace(teamId),
        baseURL: this.url,
        ...(this.key ? { apiKey: this.key } : {}),
        timeout: this.timeoutMs,
        maxRetries: 0,
      });
      return await withDeadline(run(client), this.timeoutMs);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapHonchoError(error);
    }
  }
}

/** 服务可达性探测的超时上限，可由环境变量下调以便测试快速覆盖。 */
function parseTimeout(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 100 && value <= 30_000 ? Math.trunc(value) : 4500;
}

/** 显式超时兜底：SDK 的 timeout 与这里任一先到都会得到可区分的 timeout 结论。 */
class HonchoTimeoutError extends Error {
  readonly kind = 'timeout' as const;
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new HonchoTimeoutError('Honcho 请求超时')), ms + 50);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function failureKind(error: unknown): HonchoFailureKind {
  if (error instanceof HonchoTimeoutError) return 'timeout';
  const candidate = error as {
    status?: number;
    statusCode?: number;
    name?: string;
    code?: string;
    message?: string;
    cause?: { name?: string; code?: string; message?: string } | Error;
  } | null;
  if (!candidate || typeof candidate !== 'object') return 'unavailable';
  const status = candidate.status ?? candidate.statusCode;
  if (status === 401 || status === 403) return 'permission';
  const cause = candidate.cause;
  const causeParts: string[] = [];
  if (cause && typeof cause === 'object') {
    const extra = cause as { name?: unknown; code?: unknown; message?: unknown };
    causeParts.push(String(extra.name ?? ''), String(extra.code ?? ''), String(extra.message ?? ''));
  }
  const text = [candidate.name, candidate.code, candidate.message, ...causeParts]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return /timeout|timed out|etimedout|abort|econnreset|connection error/i.test(text)
    ? 'timeout'
    : 'unavailable';
}

/** 超时（504）、权限（403）与其他故障（502）分开，便于平台按错误码区分处理。 */
export function mapHonchoError(error: unknown): AppError {
  const kind = failureKind(error);
  if (kind === 'timeout') {
    return new AppError('INTERNAL', 'Honcho 请求超时，请检查网络或服务响应时间', 504, { kind });
  }
  if (kind === 'permission') {
    return appError('FORBIDDEN', 'Honcho 凭据无效或无权访问该工作区', { kind });
  }
  return new AppError('INTERNAL', 'Honcho 请求失败，请检查服务连接和凭据', 502, { kind });
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const input = schema.safeParse(value);
  if (!input.success) throw appError('VALIDATION_ERROR', '请检查输入参数', input.error.issues);
  return input.data;
}
