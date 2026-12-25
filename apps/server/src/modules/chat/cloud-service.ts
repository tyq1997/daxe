/**
 * AND-15：云端会话、消息、端侧映射、执行回执与待投递事件。
 *
 * 发送门禁顺序（全部在同一个 IMMEDIATE 事务内，失败即回滚）：
 * 1. 账号与线程访问权（线程创建者/端侧映射，且仍在团队内）；
 * 2. 团队写权限（member 及以上，viewer 只读）；
 * 3. 目标电脑在线租约（AND-4 `device_leases`，过期即离线）；
 * 4. 目标智能体在目标电脑上且已连接（`agents` + `device_agent_capabilities`）；
 * 5. 幂等键 `(thread_id, client_message_id)` 未占用；
 * 6. 原子写入用户消息、回合、`turn.accepted` 待投递事件与 accepted 回执。
 *
 * 离线时在第 3/4 步抛出 `DEVICE_OFFLINE` / `AGENT_OFFLINE`，此前没有任何写入，
 * 因此消息不会落库、事件不会排队；客户端保留草稿等用户手动重发。
 */

import { createHash, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { AppError, appError } from '../../http/errors.ts';
import { resolveRole } from '../authz/policy.ts';
import { can } from '../teams/roles.ts';
import {
  type ChatEventBus,
  type CloudChatEventType,
  type CloudChatEventView,
} from './cloud-events.ts';
import {
  CLOUD_NATIVE_AGENT_KINDS,
  CLOUD_NATIVE_AGENT_KIND_TEXT,
  type CloudNativeAgentKind,
} from './cloud-agent-kinds.ts';
import type { CloudAttachmentMeta } from './cloud-uploads.ts';

function parseAttachmentsJson(raw: string | null | undefined): CloudAttachmentMeta[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    return parsed as CloudAttachmentMeta[];
  } catch {
    return undefined;
  }
}

export { CLOUD_NATIVE_AGENT_KINDS } from './cloud-agent-kinds.ts';
export type { CloudNativeAgentKind } from './cloud-agent-kinds.ts';

export interface CloudChatIdentity {
  userId: string;
  sessionId: string;
  /** 当前账号可访问的全部团队；服务端从 memberships 推导。 */
  teamIds: readonly string[];
  /** 端侧来源：配对设备 ID，或登录会话绑定的安装 ID。 */
  originDeviceId: string;
}

export interface ChatThreadView {
  id: string;
  teamId: string;
  projectId: string | null;
  issueId: string | null;
  title: string;
  status: 'active' | 'archived';
  originDeviceId: string;
  targetDeviceId: string;
  agentId: string;
  agentName: string;
  model: string | null;
  lastSeq: number;
  unreadCount: number;
  lastMessagePreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatTurnView {
  id: string;
  threadId: string;
  clientMessageId: string;
  status: 'accepted' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  originDeviceId: string;
  targetDeviceId: string;
  agentId: string;
  model: string | null;
  seq: number;
  createdAt: string;
  acceptedAt: string | null;
  completedAt: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
}

export interface ChatMessageView {
  id: string;
  threadId: string;
  turnId: string | null;
  role: 'user' | 'assistant' | 'system';
  originDeviceId: string;
  content: string;
  seq: number;
  status: 'streaming' | 'final' | 'failed';
  attachments?: CloudAttachmentMeta[];
  createdAt: string;
}

export interface ChatThreadDetail {
  thread: ChatThreadView;
  messages: ChatMessageView[];
  turns: ChatTurnView[];
  cursor: number;
}

export interface ChatSendResult {
  turn: ChatTurnView;
  duplicate: boolean;
  cursor: number;
  receiptId: string;
}

/** AND-16：PC 上报 running/delta/final/failed 后的返回。 */
export interface ChatTurnEventResult {
  event: CloudChatEventView;
  turn: ChatTurnView;
  duplicate: boolean;
}

export interface ChatNativeThreadInput {
  agentKind: string;
  nativeThreadId: string;
}

export interface ChatNativeThreadView {
  threadId: string;
  userId: string;
  deviceId: string;
  agentId: string;
  agentKind: string;
  nativeThreadId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatNativeBindInput {
  teamId: string;
  agentId: string;
  agentKind: string;
  nativeThreadId: string;
  /** 已存在的云端线程；手机先发起的线程用它挂接，不会新建线程。 */
  threadId?: string;
  title?: string;
  projectId?: string | null;
  issueId?: string | null;
  model?: string;
  clientThreadId?: string;
}

export interface ChatNativeBindResult {
  thread: ChatThreadView;
  native: ChatNativeThreadView;
  created: boolean;
}

/** 一条本机回合：prompt 为用户可见提问，reply 为智能体最终可见回复。 */
export interface ChatBridgeSyncTurn {
  live?: boolean;
  createdAt?: string;
  clientMessageId: string;
  prompt: string;
  reply?: string;
  replyId?: string;
  /**
   * 来自云端的用户消息（手机发起的回合）在原生线程里的回显。
   * 带该字段的上行请求只用于消除回环，不创建新回合。
   */
  cloudTurnId?: string;
}

export interface ChatBridgeSyncResult {
  liveTurnId?: string;
  accepted: number;
  duplicates: number;
  skipped: number;
  cursor: number;
}

export interface ChatBridgeClaimInput {
  agentId: string;
  claimId: string;
  teamId?: string;
  limit?: number;
}

export interface ChatBridgeClaimItem {
  turn: ChatTurnView;
  teamId: string;
  threadId: string;
  clientMessageId: string;
  prompt: string;
  attachments?: CloudAttachmentMeta[];
  effort?: string;
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access';
  model: string | null;
  agentId: string;
  /** 已绑定的本机原生线程；null 表示 PC 桥需先绑定再执行。 */
  nativeThreadId: string | null;
  agentKind: string;
  /** true 表示该回合已在执行中：只续接/回传，不得重新触发原生模型。 */
  resume: boolean;
  claimId: string;
  expiresAt: string;
}

export interface ChatRunningInput {
  /** 只有该回合的目标电脑可以上报执行事件。 */
  deviceId: string;
}

export interface ChatDeltaInput extends ChatRunningInput {
  delta: string;
  /** PC 自带序号时按序号校验；重复的同一帧直接返回已存在事件。 */
  index?: number;
}

export interface ChatCompleteInput extends ChatRunningInput {
  content: string;
  finishReason: 'stop' | 'length' | 'cancelled';
}

export interface ChatFailInput extends ChatRunningInput {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ChatThreadCreateInput {
  clientThreadId?: string;
  teamId: string;
  projectId?: string | null;
  issueId?: string | null;
  title?: string;
  targetDeviceId: string;
  agentId: string;
  model?: string;
  /** AND-17：建线程时同时登记本机原生线程，保证重放不会另开线程。 */
  native?: ChatNativeThreadInput;
}

export interface ChatTurnInput {
  clientMessageId: string;
  prompt: string;
  model?: string;
  effort?: string;
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access';
  attachments?: CloudAttachmentMeta[];
}

interface ThreadRow {
  id: string;
  teamId: string;
  projectId: string | null;
  issueId: string | null;
  title: string;
  status: 'active' | 'archived';
  originDeviceId: string;
  targetDeviceId: string;
  agentId: string;
  agentName: string;
  model: string | null;
  lastSeq: number;
  unreadCount: number;
  lastMessagePreview: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface TurnRow {
  id: string;
  threadId: string;
  clientMessageId: string;
  status: ChatTurnView['status'];
  originDeviceId: string;
  targetDeviceId: string;
  agentId: string;
  model: string | null;
  seq: number;
  acceptedEventSeq: number;
  createdAt: string;
  acceptedAt: string | null;
  completedAt: string | null;
  errorJson: string | null;
}

interface EventRow {
  eventId: string;
  scope: string;
  entityId: string;
  version: number;
  seq: number;
  type: CloudChatEventType;
  occurredAt: string;
  payloadJson: string;
}

interface DeviceRow {
  id: string;
  status: string;
  revokedAt: string | null;
  ownerId: string | null;
  teamId: string | null;
  lastSeenAt: string | null;
  leaseState: string | null;
  leaseExpiresAt: string | null;
}

interface AgentRow {
  id: string;
  name: string;
  deviceId: string | null;
  teamId: string | null;
  ownerUserId: string;
  adapterType: string;
  connectionState: string;
  health: string;
  enabled: number;
  modelRef: string | null;
  lastHeartbeatAt: string | null;
}

interface NativeThreadRow {
  threadId: string;
  userId: string;
  deviceId: string;
  agentId: string;
  agentKind: string;
  nativeThreadId: string;
  createdAt: string;
  updatedAt: string;
}

const THREAD_COLUMNS = `id, team_id AS teamId, project_id AS projectId, issue_id AS issueId,
  title, status, origin_device_id AS originDeviceId, target_device_id AS targetDeviceId,
  agent_id AS agentId, agent_name AS agentName, model, last_seq AS lastSeq,
  unread_count AS unreadCount, last_message_preview AS lastMessagePreview,
  created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt`;

const TURN_COLUMNS = `id, thread_id AS threadId, client_message_id AS clientMessageId, status,
  origin_device_id AS originDeviceId, target_device_id AS targetDeviceId, agent_id AS agentId,
  model, seq, accepted_event_seq AS acceptedEventSeq, created_at AS createdAt,
  accepted_at AS acceptedAt, completed_at AS completedAt, error_json AS errorJson`;

const NATIVE_THREAD_COLUMNS = `thread_id AS threadId, user_id AS userId, device_id AS deviceId,
  agent_id AS agentId, agent_kind AS agentKind, native_thread_id AS nativeThreadId,
  created_at AS createdAt, updated_at AS updatedAt`;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function toThread(row: ThreadRow): ChatThreadView {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    issueId: row.issueId,
    title: row.title,
    status: row.status,
    originDeviceId: row.originDeviceId,
    targetDeviceId: row.targetDeviceId,
    agentId: row.agentId,
    agentName: row.agentName,
    model: row.model,
    lastSeq: Number(row.lastSeq),
    unreadCount: Number(row.unreadCount),
    lastMessagePreview: row.lastMessagePreview,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toTurn(row: TurnRow): ChatTurnView {
  let error: ChatTurnView['error'] = null;
  if (row.errorJson) {
    try {
      const parsed = JSON.parse(row.errorJson) as Partial<NonNullable<ChatTurnView['error']>>;
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        error = {
          code: parsed.code,
          message: parsed.message,
          retryable: parsed.retryable === true,
        };
      }
    } catch {
      error = null;
    }
  }
  return {
    id: row.id,
    threadId: row.threadId,
    clientMessageId: row.clientMessageId,
    status: row.status,
    originDeviceId: row.originDeviceId,
    targetDeviceId: row.targetDeviceId,
    agentId: row.agentId,
    model: row.model,
    seq: Number(row.seq),
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt,
    completedAt: row.completedAt,
    error,
  };
}

function toNativeThread(row: NativeThreadRow): ChatNativeThreadView {
  return {
    threadId: row.threadId,
    userId: row.userId,
    deviceId: row.deviceId,
    agentId: row.agentId,
    agentKind: row.agentKind,
    nativeThreadId: row.nativeThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toEvent(row: EventRow): CloudChatEventView {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payloadJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // 事件信封损坏时保留空 payload，客户端仍能按 seq/type 推进，不让整条流中断。
  }
  return {
    eventId: row.eventId,
    scope: row.scope,
    entityId: row.entityId,
    version: Number(row.version),
    seq: Number(row.seq),
    type: row.type,
    occurredAt: row.occurredAt,
    payload,
  };
}

const EVENT_COLUMNS = `id AS eventId, scope, entity_id AS entityId, version, seq, type,
  created_at AS occurredAt, payload_json AS payloadJson`;

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify([updatedAt, id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { updatedAt: parsed[0], id: parsed[1] };
    }
  } catch {
    /* fall through */
  }
  throw appError('VALIDATION_ERROR', 'cursor 无效');
}

export class CloudChatService {
  private readonly handle: DbHandle;
  private readonly now: () => number;
  private readonly bus: ChatEventBus | undefined;
  private readonly eventRetention: number;

  constructor(
    handle: DbHandle,
    options: { now?: () => number; bus?: ChatEventBus; eventRetention?: number } = {},
  ) {
    this.handle = handle;
    this.now = options.now ?? (() => Date.now());
    this.bus = options.bus;
    this.eventRetention =
      options.eventRetention && options.eventRetention > 0 ? Math.floor(options.eventRetention) : 0;
  }

  listThreads(
    identity: CloudChatIdentity,
    query: { teamId?: string; cursor?: string; limit: number },
  ): { items: ChatThreadView[]; nextCursor: string | null; directorySize?: number } {
    let teamIds = [...identity.teamIds];
    if (query.teamId) {
      if (!identity.teamIds.includes(query.teamId)) {
        throw appError('FORBIDDEN', '不是该团队成员');
      }
      teamIds = [query.teamId];
    }
    if (teamIds.length === 0) return { items: [], nextCursor: null };

    const placeholders = teamIds.map(() => '?').join(', ');
    const params: unknown[] = [...teamIds, identity.userId, identity.userId];
    let cursorSql = '';
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      cursorSql = 'AND (t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))';
      params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
    }
    params.push(query.limit + 1);
    const rows = this.handle.sqlite
      .prepare(
        `SELECT ${THREAD_COLUMNS}${query.cursor ? '' : ', COUNT(*) OVER () AS directorySize'}
           FROM chat_cloud_threads t
          WHERE t.status = 'active'
            AND t.team_id IN (${placeholders})
            AND (
              t.created_by = ?
              OR EXISTS (
                SELECT 1 FROM chat_cloud_thread_devices d
                 WHERE d.thread_id = t.id AND d.user_id = ?
              )
            )
            ${cursorSql}
          ORDER BY t.updated_at DESC, t.id DESC
          LIMIT ?`,
      )
      .all(...params) as (ThreadRow & { directorySize?: number })[];
    const hasMore = rows.length > query.limit;
    const items = (hasMore ? rows.slice(0, query.limit) : rows).map(toThread);
    const last = items.at(-1);
    return {
      items,
      ...(!query.cursor ? { directorySize: rows[0]?.directorySize ?? 0 } : {}),
      nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
    };
  }

  getThread(
    identity: CloudChatIdentity,
    threadId: string,
    query: { afterSeq: number; limit: number },
  ): ChatThreadDetail {
    const row = this.requireThreadAccess(identity, threadId);
    const lastSeq = Number(row.lastSeq);
    if (query.afterSeq > lastSeq) {
      throw appError('CURSOR_EXPIRED', '会话游标超过当前最大序号', {
        threadId,
        requestedCursor: query.afterSeq,
        earliestCursor: 0,
        latestCursor: lastSeq,
      });
    }
    const messages = this.handle.sqlite
      .prepare(
        `SELECT id, thread_id AS threadId, turn_id AS turnId, role,
                origin_device_id AS originDeviceId, content, seq, status,
                attachments_json AS attachmentsJson, created_at AS createdAt
           FROM chat_cloud_messages
          WHERE thread_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(threadId, query.afterSeq, query.limit) as Array<
        ChatMessageView & { attachmentsJson: string | null }
      >;
    // Do not let the independent turn limit advance the shared cursor
    // past unread messages in a full history page.
    const through = messages.length === query.limit ? messages.at(-1)!.seq : lastSeq;
    const turns = this.handle.sqlite
      .prepare(
        `SELECT ${TURN_COLUMNS}
           FROM chat_cloud_turns
          WHERE thread_id = ? AND seq > ? AND seq <= ?
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(threadId, query.afterSeq, through, query.limit) as TurnRow[];
    // cursor 是“下一次读取起点”，取本次实际返回的最大消息/回合 seq；
    // 空页保持原游标，避免客户端因为 accepted 事件 seq 跳过尚未读到的消息。
    const cursor = Math.max(
      query.afterSeq,
      Number(messages.at(-1)?.seq ?? 0),
      Number(turns.at(-1)?.seq ?? 0),
    );
    return {
      thread: toThread(row),
      messages: messages.map(({ attachmentsJson, ...message }) => {
        const attachments = parseAttachmentsJson(attachmentsJson);
        return {
          ...message,
          seq: Number(message.seq),
          ...(attachments ? { attachments } : {}),
        };
      }),
      turns: turns.map(toTurn),
      cursor,
    };
  }

  createThread(
    identity: CloudChatIdentity,
    input: ChatThreadCreateInput,
  ): { thread: ChatThreadView; created: boolean; native?: ChatNativeThreadView } {
    this.requireTeamWrite(identity, input.teamId);
    this.requireOriginDeviceForTeam(identity, input.teamId);
    this.requireTargetDeviceForAccount(identity, input.targetDeviceId, input.teamId);
    const agent = this.requireAgent(input.agentId, input.targetDeviceId, input.teamId);
    this.assertScopeRefs(input.teamId, input.projectId, input.issueId);
    const nativeInput = input.native
      ? this.normalizeNativeInput(input.native, agent.adapterType)
      : null;

    // 原生线程映射优先：PC 重放绑定（含进程重启）必须命中同一条云端线程，不能另开。
    if (nativeInput) {
      const linked = this.findNativeThread(
        identity.userId,
        identity.originDeviceId,
        input.agentId,
        nativeInput.nativeThreadId,
      );
      if (linked) {
        const row = this.requireThreadAccess(identity, linked.threadId);
        if (row.teamId !== input.teamId) {
          throw appError('CONFLICT', '本机原线程已绑定到其他团队的会话');
        }
        const title = input.title?.trim();
        if (title && title !== row.title && row.createdBy === identity.userId) {
          this.handle.sqlite.prepare('UPDATE chat_cloud_threads SET title=?,updated_at=? WHERE id=?').run(title, iso(this.now()), row.id);
          return { thread: toThread(this.requireThreadRow(row.id)), created: false, native: linked };
        }
        return { thread: toThread(row), created: false, native: linked };
      }
    }

    if (input.clientThreadId) {
      const existing = this.handle.sqlite
        .prepare(
          `SELECT t.id
             FROM chat_cloud_thread_devices d
             JOIN chat_cloud_threads t ON t.id = d.thread_id
            WHERE d.user_id = ? AND d.device_id = ? AND d.client_thread_id = ?`,
        )
        .get(identity.userId, identity.originDeviceId, input.clientThreadId) as
        | { id: string }
        | undefined;
      if (existing) {
        const row = this.requireThreadAccess(identity, existing.id);
        if (row.teamId !== input.teamId) {
          throw appError('CONFLICT', 'clientThreadId 已绑定到其他团队的会话');
        }
        const native = nativeInput
          ? this.attachNativeThread(
              identity,
              existing.id,
              input.agentId,
              nativeInput.agentKind,
              nativeInput.nativeThreadId,
            )
          : undefined;
        return {
          thread: toThread(row),
          created: false,
          ...(native ? { native } : {}),
        };
      }
    }

    const nowIso = iso(this.now());
    const id = `thr_${randomUUID()}`;
    const title =
      input.title?.trim().slice(0, 200) ||
      `与 ${agent.name}`.slice(0, 200);
    const model = (input.model?.trim() || agent.modelRef || null)?.slice(0, 160) || null;

    const tx = this.handle.sqlite.transaction(() => {
      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_threads
             (id, team_id, project_id, issue_id, title, status, origin_device_id,
              target_device_id, agent_id, agent_name, model, last_seq, unread_count,
              last_message_preview, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          input.teamId,
          input.projectId ?? null,
          input.issueId ?? null,
          title,
          identity.originDeviceId,
          input.targetDeviceId,
          input.agentId,
          agent.name.slice(0, 200),
          model,
          identity.userId,
          nowIso,
          nowIso,
        );
      this.upsertThreadDevice(
        id,
        identity.userId,
        identity.originDeviceId,
        'origin',
        input.clientThreadId ?? null,
        nowIso,
      );
      this.upsertThreadDevice(
        id,
        identity.userId,
        input.targetDeviceId,
        'target',
        null,
        nowIso,
      );
      if (nativeInput) {
        this.insertNativeThread(
          id,
          identity.userId,
          identity.originDeviceId,
          input.agentId,
          nativeInput.agentKind,
          nativeInput.nativeThreadId,
          nowIso,
        );
      }
      return id;
    });
    let createdId: string;
    try {
      createdId = tx.immediate();
    } catch (error) {
      // 多进程并发建同一 clientThreadId：唯一键兜底，返回已存在线程。
      if (
        input.clientThreadId &&
        /UNIQUE constraint failed: chat_cloud_thread_devices\./.test(String(error))
      ) {
        const raced = this.handle.sqlite
          .prepare(
            `SELECT t.id
               FROM chat_cloud_thread_devices d
               JOIN chat_cloud_threads t ON t.id = d.thread_id
              WHERE d.user_id = ? AND d.device_id = ? AND d.client_thread_id = ?`,
          )
          .get(identity.userId, identity.originDeviceId, input.clientThreadId) as
          | { id: string }
          | undefined;
        if (raced) {
          const native = nativeInput
            ? this.attachNativeThread(
                identity,
                raced.id,
                input.agentId,
                nativeInput.agentKind,
                nativeInput.nativeThreadId,
              )
            : undefined;
          return {
            thread: toThread(this.requireThreadAccess(identity, raced.id)),
            created: false,
            ...(native ? { native } : {}),
          };
        }
      }
      if (
        nativeInput &&
        /UNIQUE constraint failed: chat_cloud_native_threads\./.test(String(error))
      ) {
        const raced = this.findNativeThread(
          identity.userId,
          identity.originDeviceId,
          input.agentId,
          nativeInput.nativeThreadId,
        );
        if (raced) {
          return {
            thread: toThread(this.requireThreadAccess(identity, raced.threadId)),
            created: false,
            native: raced,
          };
        }
      }
      throw error;
    }
    const row = this.requireThreadAccess(identity, createdId);
    const native = nativeInput
      ? this.findNativeThread(
          identity.userId,
          identity.originDeviceId,
          input.agentId,
          nativeInput.nativeThreadId,
        )
      : undefined;
    return {
      thread: toThread(row),
      created: true,
      ...(native ? { native } : {}),
    };
  }

  /**
   * AND-17：把本机原生线程绑定到云端会话。
   * - 传 threadId 时只挂接已有会话（手机先发起的情况），不新建；
   * - 不传 threadId 时按 clientThreadId / 原生线程幂等创建或恢复；
   * - 同一原生线程或同一会话/设备/智能体只允许一条映射，重放返回原映射。
   */
  bindNativeThread(identity: CloudChatIdentity, input: ChatNativeBindInput): ChatNativeBindResult {
    this.requireTeamWrite(identity, input.teamId);
    this.requireOriginDeviceForTeam(identity, input.teamId);
    const target = input.threadId ? this.requireThreadAccess(identity, input.threadId) : null;
    if (target) {
      if (target.teamId !== input.teamId) {
        throw appError('CONFLICT', '会话不属于当前团队');
      }
      if (target.targetDeviceId !== identity.originDeviceId) {
        throw appError('FORBIDDEN', '只有会话的目标电脑可以绑定本机原线程');
      }
      if (target.agentId !== input.agentId) {
        throw appError('CONFLICT', '会话智能体与本机桥接智能体不一致');
      }
      const agent = this.requireAgent(input.agentId, identity.originDeviceId, input.teamId);
      const normalized = this.normalizeNativeInput(
        { agentKind: input.agentKind, nativeThreadId: input.nativeThreadId },
        agent.adapterType,
      );
      const native = this.attachNativeThread(
        identity,
        target.id,
        input.agentId,
        normalized.agentKind,
        normalized.nativeThreadId,
      );
      return { thread: toThread(target), native, created: false };
    }

    const created = this.createThread(identity, {
      ...(input.clientThreadId ? { clientThreadId: input.clientThreadId } : {}),
      teamId: input.teamId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.issueId !== undefined ? { issueId: input.issueId } : {}),
      ...(input.title ? { title: input.title } : {}),
      targetDeviceId: identity.originDeviceId,
      agentId: input.agentId,
      ...(input.model ? { model: input.model } : {}),
      native: { agentKind: input.agentKind, nativeThreadId: input.nativeThreadId },
    });
    const native =
      created.native ??
      this.findNativeThread(
        identity.userId,
        identity.originDeviceId,
        input.agentId,
        input.nativeThreadId,
      );
    if (!native) throw appError('CONFLICT', '本机原线程绑定失败');
    return { thread: created.thread, native, created: created.created };
  }

  // Only explicit desktop archive/delete preferences hide an existing binding. A partial
  // provider listing or a transient offline device must never remove a conversation.
  syncNativeVisibility(identity: CloudChatIdentity, teamId: string, agentId: string,
    items: { nativeThreadId: string; archived: boolean }[]) {
    this.requireTeamWrite(identity, teamId);
    const agent = this.requireBridgeAgent(agentId, identity);
    if (agent.teamId && agent.teamId !== teamId) throw appError('FORBIDDEN', '智能体不属于该团队');
    const update = this.handle.sqlite.prepare(`UPDATE chat_cloud_threads SET status = ?
      WHERE id = ? AND team_id = ? AND created_by = ? AND target_device_id = ? AND agent_id = ? AND status != ?`);
    return this.handle.sqlite.transaction(() => {
      let changed = 0;
      for (const item of items) {
        const link = this.findNativeThread(identity.userId, identity.originDeviceId, agentId, item.nativeThreadId);
        if (!link) continue;
        const status = item.archived ? 'archived' : 'active';
        changed += update.run(status, link.threadId, teamId, identity.userId, identity.originDeviceId, agentId, status).changes;
      }
      return { changed };
    })();
  }

  /**
   * AND-17：PC 本地发送同步上行。
   * 只接受用户可见的 prompt/reply；重复 clientMessageId 返回 duplicate，
   * 来自云端的回显（cloudTurnId 或手机发起的同 clientMessageId）标记 skipped，
   * 不创建新回合，避免 PC/手机互相回传形成执行回环。
   */
  syncLocalTurns(
    identity: CloudChatIdentity,
    threadId: string,
    nativeThreadId: string,
    agentId: string,
    turns: readonly ChatBridgeSyncTurn[],
  ): ChatBridgeSyncResult {
    const initial = this.requireThreadAccess(identity, threadId);
    this.requireTeamWrite(identity, initial.teamId);
    if (initial.targetDeviceId !== identity.originDeviceId) {
      throw appError('FORBIDDEN', '只有会话的目标电脑可以同步本机消息');
    }
    if (initial.agentId !== agentId) {
      throw appError('FORBIDDEN', '会话智能体与本机桥接智能体不一致');
    }
    const binding = this.findNativeThreadByThread(
      threadId,
      identity.originDeviceId,
      agentId,
    );
    if (!binding || binding.nativeThreadId !== nativeThreadId) {
      throw appError('CONFLICT', '会话尚未绑定到本机原线程，不能同步消息', {
        code: 'NATIVE_THREAD_NOT_BOUND',
        threadId,
      });
    }

    const tx = this.handle.sqlite.transaction((): ChatBridgeSyncResult => {
      let accepted = 0;
      let duplicates = 0;
      let skipped = 0;
      let liveTurnId: string | undefined;
      for (const input of turns) {
        const thread = this.requireThreadRow(threadId);
        const existing = this.findTurnByClientMessageId(threadId, input.clientMessageId);
        // 手机发起的回合回传到本机后会被读成一条 user 消息；带 cloudTurnId
        // 或已有非本机来源回合只做去重，绝不重新上行。
        if (input.cloudTurnId) {
          skipped += 1;
          continue;
        }
        if (existing) {
          if (existing.originDeviceId !== identity.originDeviceId) {
            skipped += 1;
            continue;
          }
          if (input.live && turns.length === 1 && existing.status === 'running') liveTurnId = existing.id;
          if (input.reply) {
            if (this.finishLocalTurn(threadId, existing, input.reply, iso(this.now()))) {
              accepted += 1;
            } else {
              duplicates += 1;
            }
          } else {
            duplicates += 1;
          }
          continue;
        }

        // A historical import must retain PC chronology without backdating subsequent phone activity.
        const sourceTime = Date.parse(input.createdAt ?? '');
        const now = this.now();
        const nowIso = iso(Number.isFinite(sourceTime) ? Math.min(now, sourceTime) : now);
        const seq = Number(thread.lastSeq) + 1;
        const turnId = `turn_${randomUUID()}`;
        const messageId = `msg_${randomUUID()}`;
        const status = input.reply ? 'accepted' : 'running';
        this.handle.sqlite
          .prepare(
            `INSERT INTO chat_cloud_turns
               (id, thread_id, client_message_id, status, origin_device_id, target_device_id,
                agent_id, model, seq, accepted_event_seq, created_at, accepted_at, completed_at,
                error_json, options_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '{}')`,
          )
          .run(
            turnId,
            threadId,
            input.clientMessageId,
            status,
            identity.originDeviceId,
            identity.originDeviceId,
            thread.agentId,
            thread.model,
            seq,
            seq,
            nowIso,
            nowIso,
          );
        this.handle.sqlite
          .prepare(
            `INSERT INTO chat_cloud_messages
               (id, thread_id, turn_id, role, origin_device_id, content, seq, status,
                attachments_json, created_at)
             VALUES (?, ?, ?, 'user', ?, ?, ?, 'final', NULL, ?)`,
          )
          .run(messageId, threadId, turnId, identity.originDeviceId, input.prompt, seq, nowIso);
        this.insertEvent({
          threadId,
          turnId,
          seq,
          type: 'turn.accepted',
          payload: {
            threadId,
            turnId,
            clientMessageId: input.clientMessageId,
            status: 'accepted',
            targetDeviceId: identity.originDeviceId,
            agentId: thread.agentId,
            origin: 'pc-local',
          },
          deliveryState: 'acked',
          nowIso,
        });
        this.upsertReceipt({
          threadId,
          turnId,
          deviceId: identity.originDeviceId,
          kind: 'accepted',
          status: 'accepted',
          eventId: null,
          payload: { seq, origin: 'pc-local' },
          nowIso,
        });
        if (input.reply) {
          this.finishLocalTurn(threadId, this.requireTurn(turnId), input.reply, nowIso);
        } else {
          if (input.live && turns.length === 1) liveTurnId = turnId;
          const runningSeq = this.allocateSeq(threadId);
          this.insertEvent({
            threadId,
            turnId,
            seq: runningSeq,
            type: 'turn.running',
            payload: {
              threadId,
              turnId,
              deviceId: identity.originDeviceId,
              agentId: thread.agentId,
              startedAt: nowIso,
              origin: 'pc-local',
            },
            deliveryState: 'acked',
            nowIso,
          });
        }
        if (thread.lastSeq > 0 && nowIso < thread.updatedAt) {
          this.handle.sqlite.prepare('UPDATE chat_cloud_threads SET updated_at=? WHERE id=?').run(thread.updatedAt, threadId);
        }
        accepted += 1;
      }
      const latest = this.handle.sqlite
        .prepare('SELECT last_seq AS lastSeq FROM chat_cloud_threads WHERE id = ?')
        .get(threadId) as { lastSeq: number } | undefined;
      return {
        accepted,
        duplicates,
        skipped,
        ...(liveTurnId ? { liveTurnId } : {}),
        cursor: Number(latest?.lastSeq ?? 0),
      };
    });
    const result = tx.immediate();
    if (result.accepted > 0) this.notify(threadId);
    return result;
  }

  /**
   * AND-17：PC 桥领取待执行回合。
   * 领取只写 delivery 回执并续租 claim；accepted 回合标记 delivery，
   * running 回合返回 resume=true，桥只能续接结果，不得再次触发原生模型。
   */
  claimBridgeTurns(
    identity: CloudChatIdentity,
    input: ChatBridgeClaimInput,
  ): { items: ChatBridgeClaimItem[]; claimExpiresAt: string; nextPollMs: number } {
    const agent = this.requireBridgeAgent(input.agentId, identity);
    if (input.teamId && !identity.teamIds.includes(input.teamId)) {
      throw appError('FORBIDDEN', '当前设备账号不属于指定团队');
    }
    const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
    const nowMs = this.now();
    const nowIso = iso(nowMs);
    const expiresAt = iso(nowMs + 60_000);

    const tx = this.handle.sqlite.transaction((): ChatBridgeClaimItem[] => {
      const rows = this.handle.sqlite
        .prepare(
          `SELECT ${TURN_COLUMNS}
             FROM chat_cloud_turns t
            WHERE t.target_device_id = ? AND t.agent_id = ?
              AND t.origin_device_id <> ?
              AND EXISTS (
                SELECT 1 FROM chat_cloud_threads th
                 WHERE th.id = t.thread_id AND th.status = 'active'
                  AND (? IS NULL OR th.team_id = ?)
              )
              AND t.status IN ('accepted', 'running')
            ORDER BY t.created_at ASC, t.id ASC
            LIMIT ?`,
        )
        .all(identity.originDeviceId, input.agentId, identity.originDeviceId, input.teamId ?? null,
          input.teamId ?? null, limit) as TurnRow[];

      const items: ChatBridgeClaimItem[] = [];
      for (const turn of rows) {
        const claim = this.handle.sqlite
          .prepare(
            `SELECT claim_id AS claimId, expires_at AS expiresAt
               FROM chat_cloud_bridge_claims WHERE turn_id = ?`,
          )
          .get(turn.id) as { claimId: string; expiresAt: string } | undefined;
        const claimedExpiry = claim ? Date.parse(claim.expiresAt) : NaN;
        if (claim && claim.claimId !== input.claimId) {
          if (Number.isFinite(claimedExpiry) && claimedExpiry > nowMs) continue;
        }
        if (claim) {
          this.handle.sqlite
            .prepare(
              `UPDATE chat_cloud_bridge_claims
                  SET claim_id = ?, expires_at = ?, updated_at = ?
                WHERE turn_id = ?`,
            )
            .run(input.claimId, expiresAt, nowIso, turn.id);
        } else {
          this.handle.sqlite
            .prepare(
              `INSERT INTO chat_cloud_bridge_claims
                 (turn_id, device_id, agent_id, claim_id, claimed_at, expires_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              turn.id,
              identity.originDeviceId,
              input.agentId,
              input.claimId,
              nowIso,
              expiresAt,
              nowIso,
            );
        }

        if (turn.status === 'accepted') {
          this.upsertReceipt({
            threadId: turn.threadId,
            turnId: turn.id,
            deviceId: identity.originDeviceId,
            kind: 'delivery',
            status: 'delivered',
            eventId: null,
            payload: { claimId: input.claimId, deliveredAt: nowIso },
            nowIso,
          });
          this.handle.sqlite
            .prepare(
              `UPDATE chat_cloud_events
                  SET delivery_state = 'delivered', delivered_at = coalesce(delivered_at, ?)
                WHERE turn_id = ? AND type = 'turn.accepted' AND delivery_state = 'pending'`,
            )
            .run(nowIso, turn.id);
        }

        const promptRow = this.handle.sqlite
          .prepare(
            `SELECT content, attachments_json AS attachmentsJson FROM chat_cloud_messages
              WHERE turn_id = ? AND role = 'user'
              ORDER BY seq ASC LIMIT 1`,
          )
          .get(turn.id) as { content: string; attachmentsJson: string | null } | undefined;
        // An older bridge bound an empty Codex draft before the first turn.
        // Only repair a new, explicit retry from its originating phone, where
        // every prior turn failed at resume and no reply ever existed.
        if (agent.adapterType === 'codex' && turn.status !== 'running') {
          this.handle.sqlite.prepare(`DELETE FROM chat_cloud_native_threads
            WHERE thread_id=? AND device_id=? AND agent_id=? AND agent_kind='codex'
            AND EXISTS (SELECT 1 FROM chat_cloud_threads h WHERE h.id=? AND h.origin_device_id=?
              AND h.origin_device_id<>h.target_device_id)
            AND EXISTS (SELECT 1 FROM chat_cloud_turns t WHERE t.thread_id=? AND t.id<>?)
            AND NOT EXISTS (SELECT 1 FROM chat_cloud_turns t WHERE t.thread_id=? AND t.id<>?
              AND (t.status<>'failed' OR t.origin_device_id<>? OR
              coalesce(t.error_json,'') NOT LIKE '%当前账号无法恢复原 Codex 会话%'))
            AND NOT EXISTS (SELECT 1 FROM chat_cloud_messages m WHERE m.thread_id=? AND m.role='assistant')`)
            .run(turn.threadId, identity.originDeviceId, input.agentId, turn.threadId, turn.originDeviceId,
              turn.threadId, turn.id, turn.threadId, turn.id, turn.originDeviceId, turn.threadId);
        }
        const binding = this.findNativeThreadByThread(
          turn.threadId,
          identity.originDeviceId,
          input.agentId,
        );
        const threadTeam = this.handle.sqlite
          .prepare('SELECT team_id AS teamId FROM chat_cloud_threads WHERE id = ?')
          .get(turn.threadId) as { teamId: string } | undefined;
        const options = this.handle.sqlite.prepare(
          "SELECT json_extract(options_json, '$.effort') AS effort, json_extract(options_json, '$.permission') AS permission FROM chat_cloud_turns WHERE id=?"
        ).get(turn.id) as { effort?: string; permission?: 'read-only' | 'workspace-write' | 'danger-full-access' };
        const attachments = parseAttachmentsJson(promptRow?.attachmentsJson);
        items.push({
          ...(options.effort ? { effort: options.effort } : {}),
          ...(options.permission ? { permission: options.permission } : {}),
          ...(attachments ? { attachments } : {}),
          turn: toTurn(turn),
          teamId: threadTeam?.teamId ?? agent.teamId ?? '',
          threadId: turn.threadId,
          clientMessageId: turn.clientMessageId,
          prompt: promptRow?.content ?? '',
          model: turn.model,
          agentId: turn.agentId,
          nativeThreadId: binding?.nativeThreadId ?? null,
          agentKind: binding?.agentKind ?? agent.adapterType,
          resume: turn.status === 'running',
          claimId: input.claimId,
          expiresAt,
        });
      }
      return items;
    });
    const items = tx.immediate();
    return {
      items,
      claimExpiresAt: expiresAt,
      // Each desktop agent has its own poller. Twelve idle agents otherwise spend 720 calls/min.
      nextPollMs: items.length ? 1_000 : 3_000,
    };
  }

  /** 续租当前 PC 桥的执行领取；过期后其它实例才可以接手。 */
  heartbeatBridgeClaim(
    identity: CloudChatIdentity,
    agentId: string,
    claimId: string,
  ): { renewed: number; expiresAt: string } {
    this.requireBridgeAgent(agentId, identity);
    const nowMs = this.now();
    const nowIso = iso(nowMs);
    const expiresAt = iso(nowMs + 60_000);
    const result = this.handle.sqlite
      .prepare(
        `UPDATE chat_cloud_bridge_claims
            SET expires_at = ?, updated_at = ?
          WHERE device_id = ? AND agent_id = ? AND claim_id = ?`,
      )
      .run(expiresAt, nowIso, identity.originDeviceId, agentId, claimId);
    return { renewed: Number(result.changes), expiresAt };
  }

  /** 显式确认已投递到本机；重复确认保持幂等。 */
  ackBridgeDelivery(
    identity: CloudChatIdentity,
    turnId: string,
    agentId: string,
    claimId: string,
  ): { turnId: string; acknowledged: true } {
    const turn = this.requireTurn(turnId);
    if (turn.targetDeviceId !== identity.originDeviceId || turn.agentId !== agentId) {
      throw appError('FORBIDDEN', '只有目标电脑可以确认该回合');
    }
    const claim = this.handle.sqlite
      .prepare(
        `SELECT 1 FROM chat_cloud_bridge_claims
          WHERE turn_id = ? AND device_id = ? AND agent_id = ? AND claim_id = ?`,
      )
      .get(turnId, identity.originDeviceId, agentId, claimId);
    if (!claim) throw appError('CONFLICT', '领取租约不存在或已过期，请重新领取');
    const nowIso = iso(this.now());
    this.upsertReceipt({
      threadId: turn.threadId,
      turnId,
      deviceId: identity.originDeviceId,
      kind: 'delivery',
      status: 'acked',
      eventId: null,
      payload: { claimId, ackedAt: nowIso },
      nowIso,
    });
    this.handle.sqlite
      .prepare(
        `UPDATE chat_cloud_events
            SET delivery_state = 'acked'
          WHERE turn_id = ? AND type = 'turn.accepted'`,
      )
      .run(turnId);
    return { turnId, acknowledged: true };
  }

  /** 终态后释放领取租约；重复释放幂等。 */
  releaseBridgeClaim(turnId: string, deviceId: string, agentId: string): void {
    this.handle.sqlite
      .prepare(
        `DELETE FROM chat_cloud_bridge_claims
          WHERE turn_id = ? AND device_id = ? AND agent_id = ?`,
      )
      .run(turnId, deviceId, agentId);
  }

  /** PC 上报前校验：回合属于该设备/智能体，且已绑定同一条本机原生线程。 */
  assertBridgeTurn(
    turnId: string,
    deviceId: string,
    agentId: string,
    nativeThreadId?: string,
  ): ChatTurnView {
    const turn = this.requireTurn(turnId);
    if (turn.targetDeviceId !== deviceId || turn.agentId !== agentId) {
      throw appError('FORBIDDEN', '只有目标电脑的指定智能体可以上报该回合');
    }
    const binding = this.findNativeThreadByThread(turn.threadId, deviceId, agentId);
    if (!binding) {
      throw appError('CONFLICT', '会话尚未绑定到本机原线程，请先完成绑定', {
        code: 'NATIVE_THREAD_NOT_BOUND',
        threadId: turn.threadId,
      });
    }
    if (nativeThreadId && binding.nativeThreadId !== nativeThreadId) {
      throw appError('CONFLICT', '本机原线程与会话绑定不一致，拒绝重复开线程', {
        code: 'NATIVE_THREAD_MISMATCH',
        threadId: turn.threadId,
      });
    }
    return toTurn(turn);
  }

  /**
   * TAN-11182：只校验设备/智能体归属，不要求已绑定原生线程。
   * 取消观察与“原生线程尚未建立就失败”的终态上报用它，避免回合永远停在 accepted。
   */
  assertBridgeOwnership(turnId: string, deviceId: string, agentId: string): ChatTurnView {
    const turn = this.requireTurn(turnId);
    if (turn.targetDeviceId !== deviceId || turn.agentId !== agentId) {
      throw appError('FORBIDDEN', '只有目标电脑的指定智能体可以上报该回合');
    }
    return toTurn(turn);
  }

  /** TAN-11182：PC 桥执行期间轮询回合状态，用于把手机取消转成原生中止信号。 */
  bridgeTurnState(turnId: string, deviceId: string, agentId: string): ChatTurnView {
    return this.assertBridgeOwnership(turnId, deviceId, agentId);
  }

  async steerTurn(identity: CloudChatIdentity, threadId: string, turnId: string, clientSteerId: string,
    text: string, deliver: (thread: ChatThreadView) => Promise<boolean>) {
    const thread = this.assertThreadAccess(identity, threadId);
    this.requireTeamWrite(identity, thread.teamId);
    const turn = this.requireTurn(turnId);
    if (turn.threadId !== threadId || turn.targetDeviceId !== thread.targetDeviceId)
      throw appError('NOT_FOUND', '回合不存在');
    const id = 'steer_' + createHash('sha256').update(JSON.stringify([turnId, identity.userId, clientSteerId])).digest('hex');
    const existing = () => this.handle.sqlite.prepare(
      "SELECT content,seq,created_at AS at FROM chat_cloud_messages WHERE id=? AND thread_id=? AND turn_id=?"
    ).get(id, threadId, turnId) as { content: string; seq: number; at: string } | undefined;
    const receipt = (seq: number, at: string, duplicate: boolean) => ({
      steer: { id, threadId, turnId, clientSteerId, status: 'inserted', text,
        messageId: id, messageSeq: seq, createdAt: at, updatedAt: at }, duplicate, cursor: seq,
    });
    const previous = existing();
    if (previous) {
      if (previous.content !== text) throw appError('CONFLICT', '该插话已提交，请刷新');
      return receipt(previous.seq, previous.at, true);
    }
    if (turn.status !== 'running') throw appError('CONFLICT', '回合未在运行，可选择排队发送');
    this.requireDeviceOnline(thread.targetDeviceId, thread.agentId, identity.userId, thread.teamId, this.now());
    if (!await deliver(thread)) throw appError('CONFLICT', '当前回合暂不支持插话，可选择排队发送');
    const result = this.handle.sqlite.transaction(() => {
      const saved = existing();
      if (saved) return receipt(saved.seq, saved.at, true);
      const nowIso = iso(this.now());
      const seq = this.allocateSeq(threadId);
      this.handle.sqlite.prepare(`INSERT INTO chat_cloud_messages
        (id,thread_id,turn_id,role,origin_device_id,content,seq,status,created_at)
        VALUES (?,?,?,'user',?,?,?,'final',?)`).run(id,threadId,turnId,identity.originDeviceId,text,seq,nowIso);
      this.insertEvent({ threadId, turnId, seq, type: 'message.created', deliveryState: 'acked', nowIso,
        payload: { messageId: id, role: 'user', originDeviceId: identity.originDeviceId, content: text } });
      return receipt(seq, nowIso, false);
    }).immediate();
    if (!result.duplicate) this.notify(threadId);
    return result;
  }

  sendTurn(
    identity: CloudChatIdentity,
    threadId: string,
    input: ChatTurnInput,
  ): ChatSendResult {
    const initial = this.requireThreadAccess(identity, threadId);
    this.requireTeamWrite(identity, initial.teamId);

    // 幂等优先于在线校验：首次已接受后即使电脑掉线，重发仍返回同一回合。
    const existing = this.findTurnByClientMessageId(threadId, input.clientMessageId);
    if (existing) return this.duplicateResult(existing);

    const nowMs = this.now();
    const nowIso = iso(nowMs);
    const optionsJson = JSON.stringify({
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.permission ? { permission: input.permission } : {}),
    });

    const run = this.handle.sqlite.transaction((): ChatSendResult => {
      const thread = this.requireThreadAccess(identity, threadId);
      this.requireTeamWrite(identity, thread.teamId);
      const again = this.findTurnByClientMessageId(threadId, input.clientMessageId);
      if (again) return this.duplicateResult(again);

      this.requireDeviceOnline(thread.targetDeviceId, thread.agentId, identity.userId, thread.teamId, nowMs);
      this.requireAgentConnected(thread.agentId, thread.targetDeviceId, thread.teamId);

      const seq = Number(thread.lastSeq) + 1;
      // accepted 事件与用户消息/回合共享同一个线程序号：客户端一次读取即可按 seq 去重；
      // AND-16 的后续 delta/final 再从 thread.last_seq 继续递增。
      const eventSeq = seq;
      const turnId = `turn_${randomUUID()}`;
      const messageId = `msg_${randomUUID()}`;
      const eventId = `evt_${randomUUID()}`;
      const receiptId = `rcpt_${randomUUID()}`;
      const model = input.model?.trim() || thread.model;
      const preview = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 500);

      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_turns
             (id, thread_id, client_message_id, status, origin_device_id, target_device_id,
              agent_id, model, seq, accepted_event_seq, created_at, accepted_at, completed_at,
              error_json, options_json)
           VALUES (?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(
          turnId,
          threadId,
          input.clientMessageId,
          identity.originDeviceId,
          thread.targetDeviceId,
          thread.agentId,
          model,
          seq,
          eventSeq,
          nowIso,
          nowIso,
          optionsJson,
        );

      const attachmentsJson =
        input.attachments && input.attachments.length > 0
          ? JSON.stringify(input.attachments)
          : null;
      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_messages
             (id, thread_id, turn_id, role, origin_device_id, content, seq, status,
              attachments_json, created_at)
           VALUES (?, ?, ?, 'user', ?, ?, ?, 'final', ?, ?)`,
        )
        .run(
          messageId,
          threadId,
          turnId,
          identity.originDeviceId,
          input.prompt,
          seq,
          attachmentsJson,
          nowIso,
        );

      const payload = {
        threadId,
        turnId,
        clientMessageId: input.clientMessageId,
        status: 'accepted',
        targetDeviceId: thread.targetDeviceId,
        agentId: thread.agentId,
      };
      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_events
             (id, thread_id, turn_id, seq, type, scope, entity_id, version,
              payload_json, target_device_id, delivery_state, created_at, delivered_at)
           VALUES (?, ?, ?, ?, 'turn.accepted', ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        )
        .run(
          eventId,
          threadId,
          turnId,
          eventSeq,
          `thread:${threadId}`,
          turnId,
          1,
          JSON.stringify(payload),
          thread.targetDeviceId,
          nowIso,
        );

      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_receipts
             (id, thread_id, turn_id, device_id, kind, status, event_id, payload_json,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'accepted', 'accepted', ?, ?, ?, ?)`,
        )
        .run(
          receiptId,
          threadId,
          turnId,
          thread.targetDeviceId,
          eventId,
          JSON.stringify({ seq, cursor: eventSeq }),
          nowIso,
          nowIso,
        );

      this.upsertThreadDevice(
        threadId,
        identity.userId,
        identity.originDeviceId,
        'origin',
        null,
        nowIso,
      );

      this.handle.sqlite
        .prepare(
          `UPDATE chat_cloud_threads
              SET last_seq = ?, last_message_preview = ?, updated_at = ?, model = ?
            WHERE id = ?`,
        )
        .run(eventSeq, preview, nowIso, model, threadId);
      this.pruneEvents(threadId);

      return {
        turn: {
          id: turnId,
          threadId,
          clientMessageId: input.clientMessageId,
          status: 'accepted',
          originDeviceId: identity.originDeviceId,
          targetDeviceId: thread.targetDeviceId,
          agentId: thread.agentId,
          model,
          seq,
          createdAt: nowIso,
          acceptedAt: nowIso,
          completedAt: null,
          error: null,
        },
        duplicate: false,
        cursor: seq,
        receiptId,
      };
    });

    try {
      const result = run.immediate();
      this.notify(threadId);
      return result;
    } catch (error) {
      // 多进程并发下唯一键兜底：另一个进程刚写入同一 clientMessageId。
      if (/UNIQUE constraint failed: chat_cloud_turns\.thread_id, chat_cloud_turns\.client_message_id/i.test(String(error))) {
        const raced = this.findTurnByClientMessageId(threadId, input.clientMessageId);
        if (raced) return this.duplicateResult(raced);
      }
      throw error;
    }
  }

  /** 读取线程上的未终态回合；AND-16 的取消/回执可复用。 */
  cancelTurn(
    identity: CloudChatIdentity,
    turnId: string,
    reason?: string,
  ): { turnId: string; status: 'cancel_requested' | 'cancelled'; receiptId: string; seq: number } {
    const row = this.handle.sqlite
      .prepare(`SELECT ${TURN_COLUMNS} FROM chat_cloud_turns WHERE id = ?`)
      .get(turnId) as TurnRow | undefined;
    if (!row) throw appError('NOT_FOUND', '回合不存在');
    const thread = this.requireThreadAccess(identity, row.threadId);
    this.requireTeamWrite(identity, thread.teamId);
    if (!['accepted', 'queued', 'running'].includes(row.status)) {
      throw appError('CONFLICT', '回合已结束，不能取消');
    }
    const nowIso = iso(this.now());
    const reasonText = reason?.trim().slice(0, 500) || '用户取消';

    const tx = this.handle.sqlite.transaction(
      (): {
        turnId: string;
        status: 'cancelled';
        receiptId: string;
        seq: number;
      } => {
        this.requireThreadAccess(identity, row.threadId);
        this.requireTeamWrite(identity, thread.teamId);
        const updated = this.handle.sqlite
          .prepare(
            `UPDATE chat_cloud_turns
              SET status = 'cancelled', completed_at = ?, error_json = NULL
            WHERE id = ? AND status IN ('accepted', 'queued', 'running')`,
          )
          .run(nowIso, turnId);
        if (updated.changes === 0) throw appError('CONFLICT', '回合已结束，不能取消');
        const seq = this.allocateSeq(row.threadId);
        const event = this.insertEvent({
          threadId: row.threadId,
          turnId,
          seq,
          type: 'turn.cancelled',
          payload: { threadId: row.threadId, turnId, reason: reasonText },
          deliveryState: 'pending',
          nowIso,
        });
        const receiptId = this.upsertReceipt({
          threadId: row.threadId,
          turnId,
          deviceId: row.targetDeviceId,
          kind: 'cancelled',
          status: 'cancelled',
          eventId: event.eventId,
          payload: { seq, reason: reasonText },
          nowIso,
        });
        return { turnId, status: 'cancelled', receiptId, seq };
      },
    );
    const result = tx.immediate();
    this.notify(row.threadId);
    return result;
  }

  /** AND-16：授权检查供 SSE 订阅在建立连接和定期复验时复用。 */
  assertThreadAccess(identity: CloudChatIdentity, threadId: string): ChatThreadView {
    return toThread(this.requireThreadAccess(identity, threadId));
  }

  /** AND-16：当前可重放窗口。earliestCursor 之前有被保留窗口裁掉的事件。 */
  threadEventWindow(threadId: string): {
    earliestCursor: number;
    latestCursor: number;
    retained: number;
  } {
    const thread = this.requireThreadRow(threadId);
    const stats = this.handle.sqlite
      .prepare(
        `SELECT COUNT(*) AS retained, MIN(seq) AS minSeq, MAX(seq) AS maxSeq
           FROM chat_cloud_events WHERE thread_id = ?`,
      )
      .get(threadId) as { retained: number; minSeq: number | null; maxSeq: number | null };
    const latestCursor = Number(thread.lastSeq);
    const retained = Number(stats.retained ?? 0);
    return {
      earliestCursor: retained > 0 ? Number(stats.minSeq) - 1 : latestCursor,
      latestCursor,
      retained,
    };
  }

  /** AND-16：按线程 seq 升序读取事件，供 SSE 回放与新订阅补齐。 */
  listThreadEvents(threadId: string, afterSeq: number, limit = 200): CloudChatEventView[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM chat_cloud_events
          WHERE thread_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(
        threadId,
        Math.max(0, Math.floor(afterSeq)),
        Math.min(500, Math.max(1, limit)),
      ) as EventRow[];
    return rows.map(toEvent);
  }

  /** 目标电脑确认开始执行；重复上报返回同一 running 事件。 */
  recordRunning(turnId: string, input: ChatRunningInput): ChatTurnEventResult {
    const tx = this.handle.sqlite.transaction((): ChatTurnEventResult => {
      const turn = this.requireTurn(turnId);
      this.requireTargetDevice(turn, input.deviceId);
      if (turn.status === 'running') {
        const existing = this.findLatestTurnEvent(turnId, 'turn.running');
        if (existing) return { event: existing, turn: toTurn(turn), duplicate: true };
      }
      if (turn.status !== 'accepted' && turn.status !== 'queued') {
        throw appError('CONFLICT', '回合已结束或已取消，不能重新开始');
      }
      const nowIso = iso(this.now());
      const seq = this.allocateSeq(turn.threadId);
      const event = this.insertEvent({
        threadId: turn.threadId,
        turnId,
        seq,
        type: 'turn.running',
        payload: {
          threadId: turn.threadId,
          turnId,
          deviceId: input.deviceId,
          agentId: turn.agentId,
          startedAt: nowIso,
        },
        deliveryState: 'acked',
        nowIso,
      });
      this.handle.sqlite
        .prepare(
          `UPDATE chat_cloud_turns
              SET status = 'running', accepted_at = coalesce(accepted_at, ?)
            WHERE id = ?`,
        )
        .run(nowIso, turnId);
      this.upsertReceipt({
        threadId: turn.threadId,
        turnId,
        deviceId: turn.targetDeviceId,
        kind: 'execution',
        status: 'running',
        eventId: event.eventId,
        payload: { seq, startedAt: nowIso },
        nowIso,
      });
      return { event, turn: toTurn(this.requireTurn(turnId)), duplicate: false };
    });
    const result = tx.immediate();
    if (!result.duplicate) this.notify(result.turn.threadId);
    return result;
  }

  /** 追加流式增量；index 缺省时由服务端分配，显式传入则校验顺序与重试幂等。 */
  appendDelta(turnId: string, input: ChatDeltaInput): ChatTurnEventResult {
    const tx = this.handle.sqlite.transaction((): ChatTurnEventResult => {
      const turn = this.requireTurn(turnId);
      this.requireTargetDevice(turn, input.deviceId);
      if (turn.status !== 'running') {
        throw appError('CONFLICT', '回合未开始执行，不能追加增量', {
          status: turn.status,
          code: 'DELTA_BEFORE_RUNNING',
        });
      }
      if (
        typeof input.delta !== 'string' ||
        input.delta.length < 1 ||
        input.delta.length > 40_000
      ) {
        throw appError('VALIDATION_ERROR', 'delta 长度必须在 1..40000 之间');
      }
      const deltas = this.deltaEvents(turnId);
      const nextIndex = deltas.length > 0 ? deltas[deltas.length - 1]!.index + 1 : 0;
      if (input.index !== undefined) {
        if (!Number.isInteger(input.index) || input.index < 0) {
          throw appError('VALIDATION_ERROR', 'delta index 无效');
        }
        if (input.index < nextIndex) {
          const existing = deltas.find((item) => item.index === input.index);
          if (existing && existing.delta === input.delta) {
            return { event: existing.event, turn: toTurn(turn), duplicate: true };
          }
          throw appError('CONFLICT', 'delta index 已存在且内容不同', {
            expectedIndex: nextIndex,
            receivedIndex: input.index,
            code: 'DELTA_INDEX_CONFLICT',
          });
        }
        if (input.index > nextIndex) {
          throw appError('CONFLICT', 'delta 乱序：缺少中间的增量', {
            expectedIndex: nextIndex,
            receivedIndex: input.index,
            code: 'DELTA_OUT_OF_ORDER',
          });
        }
      }
      const nowIso = iso(this.now());
      const seq = this.allocateSeq(turn.threadId);
      const event = this.insertEvent({
        threadId: turn.threadId,
        turnId,
        seq,
        type: 'turn.delta',
        payload: { threadId: turn.threadId, turnId, index: nextIndex, delta: input.delta },
        deliveryState: 'acked',
        nowIso,
      });
      return { event, turn: toTurn(turn), duplicate: false };
    });
    const result = tx.immediate();
    if (!result.duplicate) this.notify(result.turn.threadId);
    return result;
  }

  /** 回合成功完成：写唯一一条 assistant final 消息与 turn.final 终态事件。 */
  completeTurn(turnId: string, input: ChatCompleteInput): ChatTurnEventResult {
    if (
      typeof input.content !== 'string' ||
      input.content.length < 1 ||
      input.content.length > 200_000
    ) {
      throw appError('VALIDATION_ERROR', 'content 长度必须在 1..200000 之间');
    }
    if (!['stop', 'length', 'cancelled'].includes(input.finishReason)) {
      throw appError('VALIDATION_ERROR', 'finishReason 无效');
    }

    const tx = this.handle.sqlite.transaction((): ChatTurnEventResult => {
      const turn = this.requireTurn(turnId);
      this.requireTargetDevice(turn, input.deviceId);
      if (turn.status === 'completed') {
        const existing = this.findLatestTurnEvent(turnId, 'turn.final');
        if (
          existing &&
          existing.payload['content'] === input.content &&
          existing.payload['finishReason'] === input.finishReason
        ) {
          return { event: existing, turn: toTurn(turn), duplicate: true };
        }
        throw appError('CONFLICT', '回合已以其他内容完成', { code: 'TURN_ALREADY_FINAL' });
      }
      if (turn.status === 'failed' || turn.status === 'cancelled') {
        throw appError('CONFLICT', '回合已结束，不能再写入最终结果', {
          status: turn.status,
          code: 'TURN_TERMINAL',
        });
      }

      const nowIso = iso(this.now());
      const seq = this.allocateSeq(turn.threadId);
      const messageId = `msg_${randomUUID()}`;
      this.handle.sqlite
        .prepare(
          `INSERT INTO chat_cloud_messages
             (id, thread_id, turn_id, role, origin_device_id, content, seq, status,
              attachments_json, created_at)
           VALUES (?, ?, ?, 'assistant', ?, ?, ?, 'final', NULL, ?)`,
        )
        .run(messageId, turn.threadId, turnId, turn.targetDeviceId, input.content, seq, nowIso);
      const event = this.insertEvent({
        threadId: turn.threadId,
        turnId,
        seq,
        type: 'turn.final',
        payload: {
          threadId: turn.threadId,
          turnId,
          messageId,
          content: input.content,
          finishReason: input.finishReason,
        },
        deliveryState: 'acked',
        nowIso,
      });
      this.handle.sqlite
        .prepare(
          `UPDATE chat_cloud_turns
              SET status = 'completed', completed_at = ?, error_json = NULL
            WHERE id = ?`,
        )
        .run(nowIso, turnId);
      const preview = input.content.replace(/\s+/g, ' ').trim().slice(0, 500);
      this.handle.sqlite
        .prepare('UPDATE chat_cloud_threads SET last_message_preview = ? WHERE id = ?')
        .run(preview, turn.threadId);
      this.upsertReceipt({
        threadId: turn.threadId,
        turnId,
        deviceId: turn.targetDeviceId,
        kind: 'execution',
        status: 'completed',
        eventId: event.eventId,
        payload: { seq, messageId, finishReason: input.finishReason },
        nowIso,
      });
      return { event, turn: toTurn(this.requireTurn(turnId)), duplicate: false };
    });
    const result = tx.immediate();
    if (!result.duplicate) this.notify(result.turn.threadId);
    return result;
  }

  /** 回合失败：写 turn.failed 终态，不生成 assistant 消息。 */
  failTurn(turnId: string, input: ChatFailInput): ChatTurnEventResult {
    const code = input.code?.trim().slice(0, 64);
    const message = input.message?.trim().slice(0, 2_000);
    if (!code || !message) {
      throw appError('VALIDATION_ERROR', '失败事件必须带 code 与 message');
    }
    const tx = this.handle.sqlite.transaction((): ChatTurnEventResult => {
      const turn = this.requireTurn(turnId);
      this.requireTargetDevice(turn, input.deviceId);
      if (turn.status === 'failed') {
        const existing = this.findLatestTurnEvent(turnId, 'turn.failed');
        if (
          existing &&
          existing.payload['code'] === code &&
          existing.payload['message'] === message &&
          existing.payload['retryable'] === input.retryable
        ) {
          return { event: existing, turn: toTurn(turn), duplicate: true };
        }
        throw appError('CONFLICT', '回合已以其他原因失败', { code: 'TURN_ALREADY_FAILED' });
      }
      if (turn.status === 'completed' || turn.status === 'cancelled') {
        throw appError('CONFLICT', '回合已结束，不能再写入失败', {
          status: turn.status,
          code: 'TURN_TERMINAL',
        });
      }
      const nowIso = iso(this.now());
      const seq = this.allocateSeq(turn.threadId);
      const event = this.insertEvent({
        threadId: turn.threadId,
        turnId,
        seq,
        type: 'turn.failed',
        payload: { threadId: turn.threadId, turnId, code, message, retryable: input.retryable },
        deliveryState: 'acked',
        nowIso,
      });
      this.handle.sqlite
        .prepare(
          `UPDATE chat_cloud_turns
              SET status = 'failed', completed_at = ?, error_json = ?
            WHERE id = ?`,
        )
        .run(nowIso, JSON.stringify({ code, message, retryable: input.retryable }), turnId);
      this.upsertReceipt({
        threadId: turn.threadId,
        turnId,
        deviceId: turn.targetDeviceId,
        kind: 'failed',
        status: 'failed',
        eventId: event.eventId,
        payload: { seq, code, message, retryable: input.retryable },
        nowIso,
      });
      return { event, turn: toTurn(this.requireTurn(turnId)), duplicate: false };
    });
    const result = tx.immediate();
    if (!result.duplicate) this.notify(result.turn.threadId);
    return result;
  }

  private requireThreadRow(threadId: string): ThreadRow {
    const row = this.handle.sqlite
      .prepare(`SELECT ${THREAD_COLUMNS} FROM chat_cloud_threads WHERE id = ?`)
      .get(threadId) as ThreadRow | undefined;
    if (!row) throw appError('NOT_FOUND', '会话不存在');
    if (row.status !== 'active') throw appError('CONFLICT', '会话已归档，不能写入新事件');
    return row;
  }

  private requireTurn(turnId: string): TurnRow {
    const row = this.handle.sqlite
      .prepare(`SELECT ${TURN_COLUMNS} FROM chat_cloud_turns WHERE id = ?`)
      .get(turnId) as TurnRow | undefined;
    if (!row) throw appError('NOT_FOUND', '回合不存在');
    return row;
  }

  private requireTargetDevice(turn: TurnRow, deviceId: string): void {
    if (!deviceId || turn.targetDeviceId !== deviceId) {
      throw appError('FORBIDDEN', '只有目标电脑可以上报该回合事件');
    }
  }

  private allocateSeq(threadId: string): number {
    const row = this.handle.sqlite
      .prepare('SELECT last_seq AS lastSeq FROM chat_cloud_threads WHERE id = ?')
      .get(threadId) as { lastSeq: number } | undefined;
    if (!row) throw appError('NOT_FOUND', '会话不存在');
    return Number(row.lastSeq) + 1;
  }

  /**
   * 在当前 IMMEDIATE 事务内插入事件并推进线程 last_seq。
   * 调用方负责先用 allocateSeq 取得序号且保证 seq === last_seq + 1。
   */
  private insertEvent(input: {
    threadId: string;
    turnId: string;
    seq: number;
    type: CloudChatEventType;
    payload: Record<string, unknown>;
    deliveryState: 'pending' | 'acked';
    nowIso: string;
  }): CloudChatEventView {
    const thread = this.requireThreadRow(input.threadId);
    const eventId = `evt_${randomUUID()}`;
    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_events
           (id, thread_id, turn_id, seq, type, scope, entity_id, version,
            payload_json, target_device_id, delivery_state, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        input.threadId,
        input.turnId,
        input.seq,
        input.type,
        `thread:${input.threadId}`,
        input.threadId,
        JSON.stringify(input.payload),
        input.deliveryState === 'pending' ? thread.targetDeviceId : null,
        input.deliveryState,
        input.nowIso,
        input.deliveryState === 'acked' ? input.nowIso : null,
      );
    this.handle.sqlite
      .prepare('UPDATE chat_cloud_threads SET last_seq = ?, updated_at = ? WHERE id = ?')
      .run(input.seq, input.nowIso, input.threadId);
    this.pruneEvents(input.threadId);
    return {
      eventId,
      scope: `thread:${input.threadId}`,
      entityId: input.threadId,
      version: 1,
      seq: input.seq,
      type: input.type,
      occurredAt: input.nowIso,
      payload: input.payload,
    };
  }

  /** 只保留最近 eventRetention 条事件；默认 0 表示不裁剪，完整保留可重放历史。 */
  private pruneEvents(threadId: string): void {
    if (this.eventRetention <= 0) return;
    const latest = this.handle.sqlite
      .prepare('SELECT max(seq) AS maxSeq FROM chat_cloud_events WHERE thread_id = ?')
      .get(threadId) as { maxSeq: number | null } | undefined;
    if (!latest || latest.maxSeq === null) return;
    const cutoff = Number(latest.maxSeq) - this.eventRetention;
    if (cutoff < 1) return;
    this.handle.sqlite
      .prepare('DELETE FROM chat_cloud_events WHERE thread_id = ? AND seq <= ?')
      .run(threadId, cutoff);
  }

  /** 按 (turn, device, kind) 幂等更新执行/失败回执。 */
  private upsertReceipt(input: {
    threadId: string;
    turnId: string;
    deviceId: string;
    kind: 'accepted' | 'delivery' | 'execution' | 'failed' | 'cancelled';
    status: string;
    eventId: string | null;
    payload: Record<string, unknown>;
    nowIso: string;
  }): string {
    const existing = this.handle.sqlite
      .prepare(
        `SELECT id FROM chat_cloud_receipts
          WHERE turn_id = ? AND device_id = ? AND kind = ?`,
      )
      .get(input.turnId, input.deviceId, input.kind) as { id: string } | undefined;
    if (existing) {
      this.handle.sqlite
        .prepare(
          `UPDATE chat_cloud_receipts
              SET status = ?, event_id = ?, payload_json = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(input.status, input.eventId, JSON.stringify(input.payload), input.nowIso, existing.id);
      return existing.id;
    }
    const id = `rcpt_${randomUUID()}`;
    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_receipts
           (id, thread_id, turn_id, device_id, kind, status, event_id, payload_json,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.turnId,
        input.deviceId,
        input.kind,
        input.status,
        input.eventId,
        JSON.stringify(input.payload),
        input.nowIso,
        input.nowIso,
      );
    return id;
  }

  private findLatestTurnEvent(
    turnId: string,
    type: CloudChatEventType,
  ): CloudChatEventView | undefined {
    const row = this.handle.sqlite
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM chat_cloud_events
          WHERE turn_id = ? AND type = ?
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(turnId, type) as EventRow | undefined;
    return row ? toEvent(row) : undefined;
  }

  private deltaEvents(
    turnId: string,
  ): Array<{ event: CloudChatEventView; index: number; delta: string }> {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM chat_cloud_events
          WHERE turn_id = ? AND type = 'turn.delta'
          ORDER BY seq ASC`,
      )
      .all(turnId) as EventRow[];
    return rows
      .map((row) => {
        const event = toEvent(row);
        return {
          event,
          index: Number(event.payload['index']),
          delta: typeof event.payload['delta'] === 'string' ? event.payload['delta'] : '',
        };
      })
      .filter((item) => Number.isInteger(item.index) && item.index >= 0);
  }

  private notify(threadId: string): void {
    this.bus?.publish(threadId);
  }

  private normalizeNativeInput(
    input: ChatNativeThreadInput,
    adapterType: string,
  ): ChatNativeThreadInput {
    const agentKind = input.agentKind.trim().toLowerCase();
    if (!CLOUD_NATIVE_AGENT_KINDS.includes(agentKind as CloudNativeAgentKind)) {
      throw appError('VALIDATION_ERROR', `agentKind 必须是 ${CLOUD_NATIVE_AGENT_KIND_TEXT}`);
    }
    if (agentKind !== 'desktop' && agentKind !== adapterType.toLowerCase()) {
      throw appError('FORBIDDEN', '本机原线程类型与智能体适配器不一致');
    }
    return { agentKind, nativeThreadId: input.nativeThreadId.trim() };
  }

  private findNativeThread(
    userId: string,
    deviceId: string,
    agentId: string,
    nativeThreadId: string,
  ): ChatNativeThreadView | undefined {
    const row = this.handle.sqlite
      .prepare(
        `SELECT ${NATIVE_THREAD_COLUMNS} FROM chat_cloud_native_threads
          WHERE user_id = ? AND device_id = ? AND agent_id = ? AND native_thread_id = ?`,
      )
      .get(userId, deviceId, agentId, nativeThreadId) as NativeThreadRow | undefined;
    return row ? toNativeThread(row) : undefined;
  }

  private findNativeThreadByThread(
    threadId: string,
    deviceId: string,
    agentId: string,
  ): ChatNativeThreadView | undefined {
    const row = this.handle.sqlite
      .prepare(
        `SELECT ${NATIVE_THREAD_COLUMNS} FROM chat_cloud_native_threads
          WHERE thread_id = ? AND device_id = ? AND agent_id = ?`,
      )
      .get(threadId, deviceId, agentId) as NativeThreadRow | undefined;
    return row ? toNativeThread(row) : undefined;
  }

  private insertNativeThread(
    threadId: string,
    userId: string,
    deviceId: string,
    agentId: string,
    agentKind: string,
    nativeThreadId: string,
    nowIso: string,
  ): ChatNativeThreadView {
    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_native_threads
           (thread_id, user_id, device_id, agent_id, agent_kind, native_thread_id,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(threadId, userId, deviceId, agentId, agentKind, nativeThreadId, nowIso, nowIso);
    const row = this.findNativeThread(userId, deviceId, agentId, nativeThreadId);
    if (!row) throw appError('CONFLICT', '本机原线程映射写入失败');
    return row;
  }

  private attachNativeThread(
    identity: CloudChatIdentity,
    threadId: string,
    agentId: string,
    agentKind: string,
    nativeThreadId: string,
  ): ChatNativeThreadView {
    const existing = this.findNativeThread(
      identity.userId,
      identity.originDeviceId,
      agentId,
      nativeThreadId,
    );
    if (existing) {
      if (existing.threadId !== threadId) {
        throw appError('CONFLICT', '本机原线程已绑定到另一云端会话，拒绝重复开线程', {
          code: 'NATIVE_THREAD_BOUND_ELSEWHERE',
          threadId: existing.threadId,
        });
      }
      return existing;
    }
    const bound = this.findNativeThreadByThread(threadId, identity.originDeviceId, agentId);
    if (bound) {
      if (bound.nativeThreadId !== nativeThreadId) {
        throw appError('CONFLICT', '云端会话已绑定另一条本机原线程，拒绝重开', {
          code: 'NATIVE_THREAD_ALREADY_BOUND',
          nativeThreadId: bound.nativeThreadId,
        });
      }
      return bound;
    }
    const nowIso = iso(this.now());
    try {
      const tx = this.handle.sqlite.transaction(() =>
        this.insertNativeThread(
          threadId,
          identity.userId,
          identity.originDeviceId,
          agentId,
          agentKind,
          nativeThreadId,
          nowIso,
        ),
      );
      return tx.immediate();
    } catch (error) {
      if (/UNIQUE constraint failed: chat_cloud_native_threads\./.test(String(error))) {
        const raced = this.findNativeThread(
          identity.userId,
          identity.originDeviceId,
          agentId,
          nativeThreadId,
        );
        if (raced && raced.threadId === threadId) return raced;
      }
      throw error;
    }
  }

  private finishLocalTurn(threadId: string, turn: TurnRow, reply: string, nowIso: string): boolean {
    if (turn.status === 'completed') {
      const existing = this.findLatestTurnEvent(turn.id, 'turn.final');
      if (existing && existing.payload['content'] === reply) return false;
      throw appError('CONFLICT', '本机回合已以其他内容结束，拒绝重复写回复');
    }
    if (turn.status === 'failed' || turn.status === 'cancelled') {
      throw appError('CONFLICT', '本机回合已结束，不能补写回复');
    }
    const assistant = this.handle.sqlite
      .prepare(
        `SELECT content FROM chat_cloud_messages
          WHERE turn_id = ? AND role = 'assistant'
          ORDER BY seq ASC LIMIT 1`,
      )
      .get(turn.id) as { content: string } | undefined;
    if (assistant) {
      if (assistant.content === reply) return false;
      throw appError('CONFLICT', '本机回合已有不同的最终回复');
    }
    const seq = this.allocateSeq(threadId);
    const messageId = `msg_${randomUUID()}`;
    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_messages
           (id, thread_id, turn_id, role, origin_device_id, content, seq, status,
            attachments_json, created_at)
         VALUES (?, ?, ?, 'assistant', ?, ?, ?, 'final', NULL, ?)`,
      )
      .run(messageId, threadId, turn.id, turn.targetDeviceId, reply, seq, nowIso);
    const event = this.insertEvent({
      threadId,
      turnId: turn.id,
      seq,
      type: 'turn.final',
      payload: {
        threadId,
        turnId: turn.id,
        messageId,
        content: reply,
        finishReason: 'stop',
        origin: 'pc-local',
      },
      deliveryState: 'acked',
      nowIso,
    });
    this.handle.sqlite
      .prepare(
        `UPDATE chat_cloud_turns
            SET status = 'completed', completed_at = ?, error_json = NULL
          WHERE id = ?`,
      )
      .run(nowIso, turn.id);
    this.handle.sqlite
      .prepare('UPDATE chat_cloud_threads SET last_message_preview = ? WHERE id = ?')
      .run(reply.replace(/\s+/g, ' ').trim().slice(0, 500), threadId);
    this.upsertReceipt({
      threadId,
      turnId: turn.id,
      deviceId: turn.targetDeviceId,
      kind: 'execution',
      status: 'completed',
      eventId: event.eventId,
      payload: { seq, messageId, finishReason: 'stop', origin: 'pc-local' },
      nowIso,
    });
    return true;
  }

  private requireBridgeAgent(agentId: string, identity: CloudChatIdentity): AgentRow {
    const row = this.handle.sqlite
      .prepare(
        `SELECT id, name, device_id AS deviceId, team_id AS teamId,
                owner_user_id AS ownerUserId, adapter_type AS adapterType,
                connection_state AS connectionState, health, enabled,
                model_ref AS modelRef, last_heartbeat_at AS lastHeartbeatAt
           FROM agents WHERE id = ?`,
      )
      .get(agentId) as AgentRow | undefined;
    if (!row || row.deviceId !== identity.originDeviceId || row.ownerUserId !== identity.userId) {
      throw appError('FORBIDDEN', '智能体不属于当前设备或账号');
    }
    if (row.teamId && !identity.teamIds.includes(row.teamId)) {
      throw appError('FORBIDDEN', '智能体不属于当前账号的团队');
    }
    if (!row.enabled) throw appError('AGENT_OFFLINE', '智能体已停用，不能领取执行');
    return row;
  }

  private requireThreadAccess(identity: CloudChatIdentity, threadId: string): ThreadRow {
    const row = this.handle.sqlite
      .prepare(`SELECT ${THREAD_COLUMNS} FROM chat_cloud_threads WHERE id = ?`)
      .get(threadId) as ThreadRow | undefined;
    if (!row) throw appError('NOT_FOUND', '会话不存在');
    if (!identity.teamIds.includes(row.teamId)) throw appError('NOT_FOUND', '会话不存在');
    if (row.status !== 'active') throw appError('NOT_FOUND', '会话不存在');
    const participant = this.handle.sqlite
      .prepare(
        'SELECT 1 FROM chat_cloud_thread_devices WHERE thread_id = ? AND user_id = ? LIMIT 1',
      )
      .get(threadId, identity.userId);
    if (!participant && row.createdBy !== identity.userId) {
      throw appError('NOT_FOUND', '会话不存在');
    }
    return row;
  }

  private requireTeamWrite(identity: CloudChatIdentity, teamId: string): void {
    if (!identity.teamIds.includes(teamId)) throw appError('FORBIDDEN', '不是该团队成员');
    const role = resolveRole(this.handle, teamId, identity.userId);
    if (!role) throw appError('FORBIDDEN', '不是该团队成员');
    if (!can(role, 'issue.write')) throw appError('FORBIDDEN', '当前角色没有会话写权限');
  }

  private requireOriginDeviceForTeam(identity: CloudChatIdentity, teamId: string): void {
    const row = this.handle.sqlite
      .prepare(
        'SELECT owner_id AS ownerId, team_id AS teamId, revoked_at AS revokedAt FROM devices WHERE id = ?',
      )
      .get(identity.originDeviceId) as
      | { ownerId: string | null; teamId: string | null; revokedAt: string | null }
      | undefined;
    if (!row) return; // 手机安装 ID 不是配对设备，只作端侧标签。
    if (row.revokedAt) throw appError('FORBIDDEN', '来源设备已吊销');
    if (row.ownerId && row.ownerId !== identity.userId) {
      throw appError('FORBIDDEN', '来源设备不属于当前账号');
    }
    if (row.teamId && row.teamId !== teamId) {
      throw appError('FORBIDDEN', '来源设备不属于当前团队');
    }
  }

  private requireTargetDeviceForAccount(
    identity: CloudChatIdentity,
    deviceId: string,
    teamId: string,
  ): DeviceRow {
    const row = this.handle.sqlite
      .prepare(
        `SELECT d.id, d.status, d.revoked_at AS revokedAt, d.owner_id AS ownerId,
                d.team_id AS teamId, d.last_seen_at AS lastSeenAt,
                l.state AS leaseState, l.expires_at AS leaseExpiresAt
           FROM devices d
           LEFT JOIN device_leases l ON l.device_id = d.id
          WHERE d.id = ?`,
      )
      .get(deviceId) as DeviceRow | undefined;
    if (!row) throw appError('NOT_FOUND', '目标电脑不存在');
    if (row.revokedAt || row.status === 'revoked') {
      throw appError('CONFLICT', '目标电脑已吊销');
    }
    if (row.ownerId && row.ownerId !== identity.userId) {
      throw appError('FORBIDDEN', '目标电脑不属于当前账号');
    }
    if (!row.ownerId && row.teamId !== teamId) {
      throw appError('FORBIDDEN', '目标电脑不属于当前团队');
    }
    if (row.teamId && row.teamId !== teamId) {
      throw appError('FORBIDDEN', '目标电脑不属于当前团队');
    }
    return row;
  }

  private requireAgent(agentId: string, deviceId: string, teamId: string): AgentRow {
    const row = this.handle.sqlite
      .prepare(
        `SELECT id, name, device_id AS deviceId, team_id AS teamId,
                owner_user_id AS ownerUserId, adapter_type AS adapterType,
                connection_state AS connectionState, health, enabled,
                model_ref AS modelRef, last_heartbeat_at AS lastHeartbeatAt
           FROM agents WHERE id = ?`,
      )
      .get(agentId) as AgentRow | undefined;
    if (!row || row.deviceId !== deviceId) {
      throw appError('NOT_FOUND', '智能体不存在或不属于目标电脑');
    }
    if (row.teamId && row.teamId !== teamId) {
      throw appError('NOT_FOUND', '智能体不存在');
    }
    return row;
  }

  private requireDeviceOnline(
    deviceId: string,
    agentId: string,
    userId: string,
    teamId: string,
    nowMs: number,
  ): DeviceRow {
    const row = this.handle.sqlite
      .prepare(
        `SELECT d.id, d.status, d.revoked_at AS revokedAt, d.owner_id AS ownerId,
                d.team_id AS teamId, d.last_seen_at AS lastSeenAt,
                l.state AS leaseState, l.expires_at AS leaseExpiresAt
           FROM devices d
           LEFT JOIN device_leases l ON l.device_id = d.id
          WHERE d.id = ?`,
      )
      .get(deviceId) as DeviceRow | undefined;
    if (!row) {
      throw appError('DEVICE_OFFLINE', '目标电脑不存在或已移除，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        reason: 'device_missing',
      });
    }
    if (row.revokedAt || row.status === 'revoked') {
      throw appError('DEVICE_OFFLINE', '目标电脑已吊销，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        lastSeenAt: row.lastSeenAt,
        reason: 'revoked',
      });
    }
    // 发送前重新校验归属：线程创建后设备可能被重新配对给别的账号/团队。
    if (row.ownerId && row.ownerId !== userId) {
      throw appError('DEVICE_OFFLINE', '目标电脑不属于当前账号，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        lastSeenAt: row.lastSeenAt,
        reason: 'owner_changed',
      });
    }
    if (!row.ownerId && row.teamId !== teamId) {
      throw appError('DEVICE_OFFLINE', '目标电脑不属于当前团队，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        lastSeenAt: row.lastSeenAt,
        reason: 'owner_changed',
      });
    }
    if (row.teamId && row.teamId !== teamId) {
      throw appError('DEVICE_OFFLINE', '目标电脑不属于当前团队，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        lastSeenAt: row.lastSeenAt,
        reason: 'team_changed',
      });
    }
    const expiresAt = row.leaseExpiresAt ? Date.parse(row.leaseExpiresAt) : NaN;
    if (row.leaseState !== 'connected' || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      throw appError('DEVICE_OFFLINE', '目标电脑离线，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'offline',
        lastSeenAt: row.lastSeenAt,
        reason: row.leaseState === 'connected' ? 'lease_expired' : 'no_tunnel',
      });
    }
    return row;
  }

  private requireAgentConnected(
    agentId: string,
    deviceId: string,
    teamId: string,
  ): AgentRow {
    let agent: AgentRow;
    try {
      agent = this.requireAgent(agentId, deviceId, teamId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        throw appError('AGENT_OFFLINE', '智能体不存在或未绑定到目标电脑，消息未发送也未排队', {
          deviceId,
          agentId,
          status: 'missing',
          reason: 'agent_missing',
        });
      }
      throw error;
    }
    if (!agent.enabled) {
      throw appError('AGENT_OFFLINE', '智能体已停用，消息未发送也未排队', {
        deviceId,
        agentId,
        status: 'disabled',
        reason: 'disabled',
      });
    }
    const capability = this.handle.sqlite
      .prepare(
        `SELECT connection_state AS connectionState, status, last_heartbeat_at AS lastHeartbeatAt
           FROM device_agent_capabilities
          WHERE device_id = ? AND (agent_id = ? OR kind = lower(?))
          ORDER BY CASE WHEN agent_id = ? THEN 0 ELSE 1 END
          LIMIT 1`,
      )
      .get(
        deviceId,
        agentId,
        (
          this.handle.sqlite
            .prepare('SELECT adapter_type AS kind FROM agents WHERE id = ?')
            .get(agentId) as { kind: string } | undefined
        )?.kind ?? agentId,
        agentId,
      ) as { connectionState: string; status: string; lastHeartbeatAt: string } | undefined;

    const agentConnected =
      agent.connectionState === 'connected' &&
      ['connected', 'ok', 'idle', 'working', 'healthy'].includes(agent.health);
    const capabilityConnected =
      capability?.connectionState === 'connected' && capability.status === 'ok';
    // PC 上报过能力快照时以快照为准；否则退回归档字段。
    // 快照状态为离线时即使 agents 旧字段仍是 connected 也不放行。
    const connected = capability ? capabilityConnected : agentConnected;
    if (!connected) {
      throw appError('AGENT_OFFLINE', '智能体未连接，消息未发送也未排队', {
        deviceId,
        agentId,
        status: capability?.connectionState ?? agent.connectionState ?? 'unknown',
        lastSeenAt:
          capability?.lastHeartbeatAt ?? agent.lastHeartbeatAt ?? null,
        reason: capability ? `capability_${capability.status}` : 'agent_not_connected',
      });
    }
    return agent;
  }

  private assertScopeRefs(
    teamId: string,
    projectId: string | null | undefined,
    issueId: string | null | undefined,
  ): void {
    if (issueId) {
      const issue = this.handle.sqlite
        .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
        .get(issueId) as { teamId: string } | undefined;
      if (!issue || issue.teamId !== teamId) throw appError('NOT_FOUND', '事项不存在');
    }
    if (projectId) {
      const project = this.handle.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(projectId) as { teamId: string | null } | undefined;
      if (!project) throw appError('NOT_FOUND', '项目不存在');
      const shared = this.handle.sqlite
        .prepare('SELECT 1 FROM project_teams WHERE project_id = ? AND team_id = ?')
        .get(projectId, teamId);
      if (!shared && project.teamId !== teamId) throw appError('NOT_FOUND', '项目不存在');
    }
  }

  private findTurnByClientMessageId(threadId: string, clientMessageId: string): TurnRow | undefined {
    return this.handle.sqlite
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM chat_cloud_turns
          WHERE thread_id = ? AND client_message_id = ?`,
      )
      .get(threadId, clientMessageId) as TurnRow | undefined;
  }

  private duplicateResult(turn: TurnRow): ChatSendResult {
    const receipt = this.handle.sqlite
      .prepare(
        `SELECT id FROM chat_cloud_receipts
          WHERE turn_id = ? AND device_id = ? AND kind = 'accepted'`,
      )
      .get(turn.id, turn.targetDeviceId) as { id: string } | undefined;
    return {
      turn: toTurn(turn),
      duplicate: true,
      cursor: Number(turn.seq),
      receiptId: receipt?.id ?? `rcpt_${turn.id}`,
    };
  }

  private upsertThreadDevice(
    threadId: string,
    userId: string,
    deviceId: string,
    role: 'origin' | 'target',
    clientThreadId: string | null,
    nowIso: string,
  ): void {
    this.handle.sqlite
      .prepare(
        `INSERT INTO chat_cloud_thread_devices
           (thread_id, user_id, device_id, role, client_thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, user_id, device_id, role) DO UPDATE SET
           client_thread_id = coalesce(excluded.client_thread_id, chat_cloud_thread_devices.client_thread_id),
           updated_at = excluded.updated_at`,
      )
      .run(threadId, userId, deviceId, role, clientThreadId, nowIso, nowIso);
  }
}
