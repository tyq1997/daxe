/** 搜索深链 → issue 详情选择（`#/issues?issue=DCL-1`）。 */

import { ApiError, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import {
  API_PAGE_LIMIT,
  MAX_PAGES,
  type IssueApiPage,
  type IssueApiRow,
  mapApiIssue,
} from './data.ts';
import type { IssueRow } from './types.ts';

export interface IssueLike {
  id: string;
  identifier: string;
}

/** 从 search（`?issue=DCL-1`）或 hash（`#/issues?issue=DCL-1`）取出 issue 参数。 */
export function extractIssueParam(
  search: string | null | undefined,
  hash: string | null | undefined,
): string | null {
  const fromSearch = new URLSearchParams((search ?? '').replace(/^\?/, '')).get('issue');
  if (fromSearch?.trim()) return fromSearch.trim();
  const hashQuery = (hash ?? '').split('?')[1] ?? '';
  const fromHash = new URLSearchParams(hashQuery).get('issue');
  return fromHash?.trim() ? fromHash.trim() : null;
}

/** 按 identifier（DCL-1）或 id 找行；找不到返回 null（例如筛选后不在当前页）。 */
export function resolveSelectedIssue<T extends IssueLike>(
  rows: T[],
  identifier: string | null,
): T | null {
  if (!identifier) return null;
  const ref = normalizeIssueReference(identifier);
  return rows.find((row) => row.identifier === ref || row.id === ref) ?? null;
}

/**
 * 深链目标不在当前行集合时的旧提示。
 *
 * 注意：这里只表达「本地行集合未命中」，客户端还要用单项查询核对服务端，
 * 不能把筛选/分页后的局部数据当成「事项不存在」的证据。
 */
export function selectionNotice(rows: IssueLike[], identifier: string | null): string | null {
  if (!identifier) return null;
  if (resolveSelectedIssue(rows, identifier)) return null;
  return `未找到 ${identifier}（可能被当前筛选条件排除）`;
}

/** 去掉空白与 hash 前缀；内部 ID 与对外编号共用同一个入口参数。 */
export function normalizeIssueReference(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^#/, '');
}

/** `DCL-11087` 这类对外编号走 search；内部 id 优先走 GET /api/issues/:id。 */
export function isIdentifierLike(reference: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(reference);
}

export type IssueLookupStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'forbidden'
  | 'unauthorized'
  | 'not-found'
  | 'unverified'
  | 'offline'
  | 'error';

export interface IssueLookupResult {
  status: IssueLookupStatus;
  issue?: IssueRow;
  /** 具体错误（用于 toast / 调试），面向用户的文案由 issueLookupMessage 给出。 */
  detail?: string;
}

export interface IssueLookupOptions {
  client: ApiClient;
  /** 原团队参数：登录会话下写进 x-daex-team，避免串到别的团队。 */
  teamId?: string | null;
  signal?: AbortSignal;
}

function errorStatus(error: unknown): IssueLookupStatus {
  const apiError = ApiError.from(error);
  if (apiError.status === 401 || apiError.code === 'UNAUTHORIZED') return 'unauthorized';
  if (apiError.status === 403) return 'forbidden';
  if (apiError.status === 404 || apiError.code === 'NOT_FOUND') return 'not-found';
  if (apiError.code === 'NETWORK' || apiError.code === 'TIMEOUT') return 'offline';
  if (apiError.code === 'ABORTED') return 'error';
  return 'error';
}

function errorDetail(error: unknown): string {
  const apiError = ApiError.from(error);
  return `${apiError.code}: ${apiError.message}`;
}

/** 用户可读的深链状态文案；区分加载、无访问权、已删除/不存在、断网。 */
export function issueLookupMessage(status: IssueLookupStatus): string | null {
  switch (status) {
    case 'loading':
      return '正在从服务端核对…';
    case 'forbidden':
      return '无权访问（403），请切换账号或团队后重试';
    case 'unauthorized':
      return '登录状态已失效，请重新登录后再打开';
    case 'not-found':
      return '服务端也未找到，可能已删除或链接有误';
    case 'unverified':
      return '分页保护触发，尚未完整核对，请重试';
    case 'offline':
      return '网络不可用，无法核对，请重试';
    case 'error':
      return '核对失败，请重试';
    default:
      return null;
  }
}

type LookupAttempt =
  | { kind: 'ok'; row: IssueRow }
  | { kind: 'fail'; status: IssueLookupStatus; detail: string };

/**
 * 与 ApiIssueSource 一致：只有登录会话（JWT）才带团队头。
 * 本地静态 token 模式带 x-daex-team 会被 ACL 判成冒充成员（401）。
 */
function teamHeaders(teamId: string | null | undefined): Record<string, string> | undefined {
  if (!teamId) return undefined;
  try {
    if (!createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY)) return undefined;
  } catch {
    return undefined;
  }
  return { 'x-daex-team': teamId };
}

async function getById(reference: string, options: IssueLookupOptions): Promise<LookupAttempt> {
  try {
    const row = await options.client.get<IssueApiRow>(
      `/api/issues/${encodeURIComponent(reference)}`,
      {
        ...(teamHeaders(options.teamId) ? { headers: teamHeaders(options.teamId) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (row?.id !== reference && row?.identifier?.toLowerCase() !== reference.toLowerCase()) {
      return { kind: 'fail', status: 'not-found', detail: '单条查询返回了不一致的事项' };
    }
    return { kind: 'ok', row: mapApiIssue(row) };
  } catch (error) {
    return { kind: 'fail', status: errorStatus(error), detail: errorDetail(error) };
  }
}

/**
 * 公开编号只在列表数据中暴露：`GET /api/issues/:id` 按内部主键查，不能拿它的 404
 * 证明编号不存在。`search` 是模糊匹配，标题里含编号的事项会把第一页占满，因此必须
 * 沿 nextCursor 逐页找精确编号，直到命中、耗尽或触及分页保护上限。
 */
async function searchByIdentifier(
  reference: string,
  options: IssueLookupOptions,
): Promise<LookupAttempt> {
  const headers = teamHeaders(options.teamId);
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let exhausted = false;
  try {
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      if (options.signal?.aborted) {
        return { kind: 'fail', status: 'error', detail: '请求已取消' };
      }
      const page: IssueApiPage = await options.client.get<IssueApiPage>('/api/issues', {
        query: {
          search: reference,
          limit: API_PAGE_LIMIT,
          includeArchived: true,
          ...(options.teamId ? { teamId: options.teamId } : {}),
          ...(cursor ? { cursor } : {}),
        },
        ...(headers ? { headers } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const items = Array.isArray(page?.items) ? page.items : [];
      const exact = items.find(
        (row: IssueApiRow) =>
          row.identifier.toLowerCase() === reference.toLowerCase() || row.id === reference,
      );
      if (exact) return { kind: 'ok', row: mapApiIssue(exact) };
      // 401/403/断网不能被后续请求吞掉，也不能被当成 not-found。
      const next: string | null = page?.nextCursor ?? null;
      if (!next) {
        exhausted = true;
        break;
      }
      if (seenCursors.has(next)) {
        return { kind: 'fail', status: 'unverified', detail: '分页游标重复，未完整核对' };
      }
      if (pageIndex === MAX_PAGES - 1) {
        return { kind: 'fail', status: 'unverified', detail: '达到分页上限，未完整核对' };
      }
      seenCursors.add(next);
      cursor = next;
    }
    if (!exhausted) {
      return { kind: 'fail', status: 'unverified', detail: '分页未完整核对，请重试' };
    }
    return { kind: 'fail', status: 'not-found', detail: '逐页核对后仍没有精确匹配的编号' };
  } catch (error) {
    return { kind: 'fail', status: errorStatus(error), detail: errorDetail(error) };
  }
}

/**
 * 列表未加载目标时的单项查询：规范化内部 ID / 对外编号 / 原团队参数，
 * 用当前会话客户端核对服务端；局部筛选或分页结果不作为「不存在」的证据。
 */
export async function fetchIssueByReference(
  rawReference: string | null | undefined,
  options: IssueLookupOptions,
): Promise<IssueLookupResult> {
  const reference = normalizeIssueReference(rawReference);
  if (!reference) return { status: 'not-found', detail: '链接没有指定事项' };

  const identifierFirst = isIdentifierLike(reference);
  const first = identifierFirst
    ? await searchByIdentifier(reference, options)
    : await getById(reference, options);
  if (first.kind === 'ok') return { status: 'ready', issue: first.row };
  // 401/403/断网不能被第二次查询覆盖成「不存在」。
  if (first.status !== 'not-found') return { status: first.status, detail: first.detail };

  const second = identifierFirst
    ? await getById(reference, options)
    : await searchByIdentifier(reference, options);
  if (second.kind === 'ok') return { status: 'ready', issue: second.row };
  // 按 id 查询的 404 只说明内部主键不存在；编号的缺失由逐页精确核对给出依据。
  if (second.status === 'not-found' && first.status === 'not-found') {
    return { status: 'not-found', detail: first.detail };
  }
  return { status: second.status, detail: second.detail };
}

/** 返回地址只认应用内的收件箱或项目路由，并由应用写入 history.state。 */
const SAFE_PROJECT_HASH = /^#\/project\/([A-Za-z0-9._~%-]+)(?:\?[^#]*)?$/;

function isIssueOrigin(value: string): boolean {
  if (value === '#/inbox') return true;
  if (!SAFE_PROJECT_HASH.test(value)) return false;
  const query = value.includes('?') ? value.slice(value.indexOf('?') + 1) : '';
  return !new URLSearchParams(query).has('issue');
}

/** 从通知或项目卡片打开事项时，记住可返回的原范围。 */
export function captureIssueReturn(fromHash: string, toHash: string, state: unknown): unknown {
  if (!isIssueOrigin(fromHash)) return state;
  const to = toHash || '';
  if (!/^#\/issues(?:\?|$)/.test(to)) return state;
  const issue = new URLSearchParams(to.split('?')[1] ?? '').get('issue');
  if (!issue?.trim()) return state;
  const base = state && typeof state === 'object' ? state : {};
  return { ...(base as Record<string, unknown>), daexIssueReturn: fromHash };
}

/** 只允许返回应用记录的来源。 */
export function readSafeReturnHash(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const value = (state as Record<string, unknown>)['daexIssueReturn'];
  return typeof value === 'string' && isIssueOrigin(value) ? value : null;
}
