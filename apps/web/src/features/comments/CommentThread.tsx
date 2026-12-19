/** Issue 评论线程（TAN-9833 / UX03）：单层回复、作者展示、作者权限、草稿与请求隔离。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ACCESS_TOKEN_KEY, AUTH_CHANGED_EVENT, createSharedTokenStorage } from '../auth/session.ts';
import {
  createCommentsApi,
  newClientKey,
  type CommentView,
  type CommentsApi,
} from './api.ts';

function highlight(body: string): Array<string | { mention: string }> {
  const parts: Array<string | { mention: string }> = [];
  let last = 0;
  for (const match of body.matchAll(/@([A-Za-z0-9._-]+)/g)) {
    if (match.index > last) parts.push(body.slice(last, match.index));
    parts.push({ mention: match[0] });
    last = match.index + match[0].length;
  }
  if (last < body.length) parts.push(body.slice(last));
  return parts;
}

const DRAFT_PREFIX = 'daex.comment.draft.v1:';
const EDIT_PREFIX = 'daex.comment.edit.v1:';

/** 草稿键必须含账号 + 事项 + 回复目标，切换任一维度都不能互相覆盖。 */
function draftKey(account: string, issueId: string, target: string): string {
  return `${DRAFT_PREFIX}${account}|${issueId}|${target}`;
}

function editKey(account: string, issueId: string, commentId: string): string {
  return `${EDIT_PREFIX}${account}|${issueId}|${commentId}`;
}

function storeGet(key: string): string {
  try {
    return globalThis.localStorage?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function storeSet(key: string, value: string): void {
  try {
    if (value) globalThis.localStorage?.setItem(key, value);
    else globalThis.localStorage?.removeItem(key);
  } catch {
    // 隐私模式/无 DOM 时退化为内存草稿。
  }
}

function storeRemove(key: string): void {
  storeSet(key, '');
}

/** 待确认提交快照：clientKey/正文/回复目标一经提交即固定，跨刷新保留。 */
interface PendingSubmit {
  clientKey: string;
  body: string;
  parentId: string | null;
}

function pendingStoreKey(account: string, issueId: string, target: string): string {
  return `daex.comment.pending.v1:${account}|${issueId}|${target}`;
}

function readPending(key: string): PendingSubmit | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PendingSubmit>;
    return typeof value?.clientKey === 'string' && value.clientKey.length > 0
      ? {
          clientKey: value.clientKey,
          body: typeof value.body === 'string' ? value.body : '',
          parentId: typeof value.parentId === 'string' ? value.parentId : null,
        }
      : null;
  } catch {
    return null;
  }
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function subscribeToSession(onChange: () => void): () => void {
  window.addEventListener(AUTH_CHANGED_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(AUTH_CHANGED_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

function readAccessToken(): string | null {
  try {
    return createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
  } catch {
    return null;
  }
}

interface AccountLookup {
  api: CommentsApi;
  accessToken: string | null;
  // null 是已确认的本地模式，undefined 是读取失败。结果属于发起查询时的会话。
  userId: string | null | undefined;
}

export function CommentThread({
  issueId,
  api: apiProp,
}: {
  issueId: string;
  api?: CommentsApi;
}): JSX.Element {
  const api = useMemo(() => apiProp ?? createCommentsApi(), [apiProp]);
  const hasMe = typeof api.me === 'function';
  const accessToken = useSyncExternalStore(subscribeToSession, readAccessToken, () => null);
  const [comments, setComments] = useState<CommentView[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [editDrafts, setEditDrafts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [pendingSubmits, setPendingSubmits] = useState<Record<string, PendingSubmit>>({});
  const [error, setError] = useState('');
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [accountLookup, setAccountLookup] = useState<AccountLookup>();
  const activeIssueRef = useRef(issueId);
  const activeAccountRef = useRef<string | null>(null);
  const draftScopeRef = useRef<string>();
  const pendingRef = useRef<Set<string>>(new Set());
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // 回复目标用 ref 同步，避免异步回执读到提交当次渲染的旧 target。
  const replyToRef = useRef<string | null>(replyTo);
  const changeReplyTo = (next: string | null): void => {
    replyToRef.current = next;
    setReplyTo(next);
  };
  const currentLookup = accountLookup?.api === api && accountLookup.accessToken === accessToken
    ? accountLookup
    : undefined;
  const currentUser = currentLookup?.userId;
  const accountReady = !hasMe || currentUser !== undefined;
  const account = currentUser ?? 'anonymous';
  const target = replyTo ?? 'root';
  const rootDraftKey = draftKey(account, issueId, target);
  const drafting = accountReady ? drafts[rootDraftKey] ?? storeGet(rootDraftKey) : '';
  const rootPendingKey = `${account}|${issueId}|send|${target}`;
  const rootPendingStoreKey = pendingStoreKey(account, issueId, target);
  const unresolvedSubmit = accountReady
    ? pendingSubmits[rootPendingStoreKey] ?? readPending(rootPendingStoreKey)
    : null;
  const isCurrentScope = (forIssue: string, forAccount: string): boolean =>
    activeIssueRef.current === forIssue && activeAccountRef.current === forAccount;

  useLayoutEffect(() => {
    activeIssueRef.current = issueId;
    activeAccountRef.current = accountReady ? account : null;
    if (!accountReady) return;
    const scope = `${account}|${issueId}`;
    if (draftScopeRef.current === scope) return;
    draftScopeRef.current = scope;
    // 显示新范围的输入框前丢弃旧内存视图，保留各自存盘的草稿和回执。
    setDrafts({});
    setEditDrafts({});
    setPendingSubmits({});
    setPending({});
    pendingRef.current.clear();
  }, [accountReady, account, issueId]);

  useEffect(() => {
    setComments([]);
    changeReplyTo(null);
    setEditing(null);
    setError('');
    let cancelled = false;
    void api
      .list(issueId)
      .then((items) => {
        if (!cancelled && activeIssueRef.current === issueId) setComments(items);
      })
      .catch((cause: unknown) => {
        if (!cancelled && activeIssueRef.current === issueId) {
          setError(messageOf(cause, '加载评论失败'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, accessToken, issueId]);

  useEffect(() => {
    let cancelled = false;
    setSubscribed(null);
    void api
      .status(issueId)
      .then((value) => {
        if (!cancelled && activeIssueRef.current === issueId) setSubscribed(value);
      })
      .catch((cause: unknown) => {
        if (!cancelled && activeIssueRef.current === issueId) {
          setError(messageOf(cause, '订阅状态加载失败'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, accessToken, issueId]);

  useEffect(() => {
    if (!api.me) return;
    let cancelled = false;
    void api
      .me()
      .then((value) => {
        const userId = value?.id || (accessToken ? undefined : null);
        if (!cancelled) setAccountLookup({ api, accessToken, userId });
      })
      .catch(() => {
        if (!cancelled) setAccountLookup({ api, accessToken, userId: undefined });
      });
    return () => {
      cancelled = true;
    };
  }, [api, accessToken]);

  // 折叠态只随事项重置，不能被晚到的 me() 结果清掉。
  useEffect(() => {
    setExpanded({});
  }, [issueId]);

  const reload = useCallback(
    async (forIssue: string, forAccount: string): Promise<void> => {
      const items = await api.list(forIssue);
      if (activeIssueRef.current === forIssue && activeAccountRef.current === forAccount) {
        setComments(items);
      }
    },
    [api],
  );

  const updateDraft = (forTarget: string, value: string): void => {
    if (!accountReady) return;
    const key = draftKey(account, issueId, forTarget);
    storeSet(key, value);
    setDrafts((previous) => ({ ...previous, [key]: value }));
  };

  const updateEditDraft = (commentId: string, value: string): void => {
    const key = editKey(account, issueId, commentId);
    storeSet(key, value);
    setEditDrafts((previous) => ({ ...previous, [key]: value }));
  };

  const markPending = (key: string, value: boolean): void => {
    if (value) pendingRef.current.add(key);
    else pendingRef.current.delete(key);
    setPending((previous) => ({ ...previous, [key]: value }));
  };

  const toggleSubscription = async (): Promise<void> => {
    const forIssue = issueId;
    try {
      if (subscribed) {
        await api.unsubscribe(forIssue);
        if (activeIssueRef.current === forIssue) {
          setSubscribed(false);
          window.dispatchEvent(new CustomEvent('daxe:subscription-changed', { detail: { issueId: forIssue, subscribed: false } }));
        }
      } else {
        await api.subscribe(forIssue);
        if (activeIssueRef.current === forIssue) {
          setSubscribed(true);
          window.dispatchEvent(new CustomEvent('daxe:subscription-changed', { detail: { issueId: forIssue, subscribed: true } }));
        }
      }
      if (activeIssueRef.current === forIssue) setError('');
    } catch (cause) {
      if (activeIssueRef.current === forIssue) {
        setError(messageOf(cause, '订阅操作失败'));
      }
    }
  };

  const clearPendingSubmit = (key: string): void => {
    storeRemove(key);
    setPendingSubmits((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const submit = async (isRetry = false): Promise<void> => {
    if (!accountReady || pendingRef.current.has(rootPendingKey)) return;
    const forIssue = issueId;
    const forTarget = target;
    const forAccount = account;
    const inFlightKey = rootPendingKey;
    const draftStorageKey = draftKey(forAccount, forIssue, forTarget);
    const unresolvedKey = pendingStoreKey(forAccount, forIssue, forTarget);
    const stored = pendingSubmits[unresolvedKey] ?? readPending(unresolvedKey);
    // 重试固定使用原提交快照；编辑框里的新正文不参与旧 key 的回执。
    const retrying = isRetry && stored !== null;
    const snapshot: PendingSubmit = retrying
      ? stored
      : {
          clientKey: newClientKey(),
          body: drafting.trim(),
          parentId: forTarget === 'root' ? null : forTarget,
        };
    if (!snapshot.body) return;
    markPending(inFlightKey, true);
    if (!retrying) {
      storeSet(unresolvedKey, JSON.stringify(snapshot));
      setPendingSubmits((previous) => ({ ...previous, [unresolvedKey]: snapshot }));
    }
    try {
      const result = retrying && api.retry
        ? await api.retry(forIssue, snapshot.body, {
            clientKey: snapshot.clientKey,
            parentId: snapshot.parentId,
          })
        : await api.create(forIssue, snapshot.body, {
            clientKey: snapshot.clientKey,
            parentId: snapshot.parentId,
          });
      // 提交期间切到 B / 换账号：A 的响应不写进 B 的列表、草稿或回复目标。
      if (!isCurrentScope(forIssue, forAccount)) return;
      if (result.status === 'confirmed') {
        if (!result.comment?.id || result.comment.issueId !== forIssue) {
          throw new Error('回执不是当前事项的已保存评论');
        }
        const latest = pendingSubmits[unresolvedKey] ?? readPending(unresolvedKey);
        const isCurrentSubmission = latest?.clientKey === snapshot.clientKey;
        const currentDraft = storeGet(draftStorageKey) || (drafts[draftStorageKey] ?? '');
        const draftUnchanged = currentDraft.trim() === snapshot.body.trim();
        // 只有草稿仍原样对应这笔提交才清；编辑中的新正文留待用新 key 单独发送。
        if (isCurrentSubmission && draftUnchanged) {
          storeRemove(draftStorageKey);
          setDrafts((previous) => {
            const next = { ...previous };
            delete next[draftStorageKey];
            return next;
          });
        }
        // 旧回执迟到时不得清掉另一笔提交的待确认标记。
        if (isCurrentSubmission) clearPendingSubmit(unresolvedKey);
        // 只结束仍指向原提交、没有后续新编辑的回复；切到 B/顶级或同 A 新草稿都保持目标与焦点。
        if (isCurrentSubmission && replyToRef.current === forTarget && draftUnchanged) {
          changeReplyTo(null);
        }
        setError('');
        await reload(forIssue, forAccount);
      } else {
        // 202 / 404 回执：仍未确认，草稿与 key 原样保留，等待用户重试。
        setError('评论已提交但尚未确认，草稿已保留，可重试');
      }
    } catch (cause) {
      // 明确失败：草稿原样保留；仅清当前这笔提交的待确认 key。
      if (isCurrentScope(forIssue, forAccount)) {
        const latest = pendingSubmits[unresolvedKey] ?? readPending(unresolvedKey);
        if (latest?.clientKey === snapshot.clientKey) clearPendingSubmit(unresolvedKey);
        setError(messageOf(cause, '发送失败'));
      }
    } finally {
      markPending(inFlightKey, false);
    }
  };

  const saveEdit = async (comment: CommentView): Promise<void> => {
    if (!canEdit(comment)) return;
    const key = editKey(account, issueId, comment.id);
    const body = (editDrafts[key] ?? storeGet(key)).trim();
    const pendingKey = `${issueId}|edit|${comment.id}`;
    if (!body || pendingRef.current.has(pendingKey)) return;
    const forIssue = issueId;
    const forAccount = account;
    markPending(pendingKey, true);
    try {
      await api.edit(comment.id, body);
      if (!isCurrentScope(forIssue, forAccount)) return;
      storeRemove(key);
      setEditDrafts((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
      setEditing(null);
      setError('');
      await reload(forIssue, forAccount);
    } catch (cause) {
      if (isCurrentScope(forIssue, forAccount)) {
        setError(messageOf(cause, '编辑失败'));
      }
    } finally {
      markPending(pendingKey, false);
    }
  };

  const canEdit = (comment: CommentView): boolean => {
    if (!accountReady) return false;
    // 未提供 me 的注入客户端（旧测试/本机模式）沿用服务端判定；登录态只给作者入口。
    if (!hasMe) return true;
    return currentUser === comment.authorId || (!currentUser && comment.authorId === 'local-user');
  };

  const roots = useMemo(() => comments.filter((comment) => !comment.parentId), [comments]);
  const repliesByParent = useMemo(() => {
    const groups = new Map<string, CommentView[]>();
    for (const comment of comments) {
      if (!comment.parentId) continue;
      const group = groups.get(comment.parentId) ?? [];
      group.push(comment);
      groups.set(comment.parentId, group);
    }
    return groups;
  }, [comments]);
  const orphanReplies = useMemo(
    () => comments.filter((comment) => comment.parentId && !roots.some((root) => root.id === comment.parentId)),
    [comments, roots],
  );

  const renderBody = (comment: CommentView): JSX.Element => {
    const isEditing = editing === comment.id && canEdit(comment);
    const editDraftKey = editKey(account, issueId, comment.id);
    const editValue = isEditing ? editDrafts[editDraftKey] ?? storeGet(editDraftKey) : '';
    const editPendingKey = `${issueId}|edit|${comment.id}`;
    return (
      <>
        {isEditing ? (
          <div className="comment__edit">
            <textarea
              value={editValue}
              aria-label="编辑评论"
              onChange={(event) => updateEditDraft(comment.id, event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void saveEdit(comment);
                }
              }}
            />
            <button type="button" disabled={pending[editPendingKey] === true || !editValue.trim()} onClick={() => void saveEdit(comment)}>
              {pending[editPendingKey] ? '保存中…' : '保存'}
            </button>
            <button type="button" onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        ) : (
          <p>
            {highlight(comment.body).map((part, index) =>
              typeof part === 'string' ? (
                <span key={index}>{part}</span>
              ) : (
                <mark key={index} className="mention">
                  {part.mention}
                </mark>
              ),
            )}
          </p>
        )}
      </>
    );
  };

  const renderComment = (comment: CommentView, isReply: boolean): JSX.Element => (
    <article
      key={comment.id}
      className={isReply ? 'comment comment--reply' : 'comment'}
      data-testid={`comment-${comment.id}`}
    >
      <header>
        <strong>{comment.authorName || comment.authorId}</strong>
        <time dateTime={comment.createdAt}>{formatTime(comment.createdAt)}</time>
        {comment.editedAt && <span className="comment__edited">已编辑</span>}
      </header>
      {renderBody(comment)}
      <div className="comment__actions">
        {canEdit(comment) && (
          <button
            type="button"
            onClick={() => {
              setEditing(comment.id);
              updateEditDraft(comment.id, comment.body);
            }}
          >
            编辑
          </button>
        )}
        {!isReply && (
          <button
            type="button"
            disabled={!accountReady}
            onClick={() => {
              changeReplyTo(comment.id);
              composerRef.current?.focus();
            }}
          >
            回复
          </button>
        )}
      </div>
    </article>
  );

  return (
    <section className="comment-thread" data-testid="comment-thread">
      <div className="comment-thread__head">
        <span>评论</span>
        <button
          type="button"
          className={`lw-subscribe-btn lw-subscribe-btn--detail${subscribed ? ' is-subscribed' : ''}`}
          data-testid="subscription-toggle"
          aria-pressed={subscribed === true}
          disabled={subscribed === null}
          title={subscribed ? '已订阅 · 点击取消订阅' : '未订阅 · 点击订阅'}
          onClick={() => void toggleSubscription()}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill={subscribed ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 2a3.6 3.6 0 0 0-3.6 3.6v2.1c0 .7-.3 1.4-.8 1.9l-.6.6h10l-.6-.6c-.5-.5-.8-1.2-.8-1.9V5.6A3.6 3.6 0 0 0 8 2Z" />
            <path d="M6.4 12.2a1.7 1.7 0 0 0 3.2 0" />
            {subscribed && <path d="M2.2 4.8a6 6 0 0 1 1.4-2.2M13.8 4.8a6 6 0 0 0-1.4-2.2" fill="none" />}
          </svg>
          <span>{subscribed === null ? '订阅状态…' : subscribed ? '已订阅' : '订阅'}</span>
        </button>
      </div>
      {roots.map((root) => {
        const replies = repliesByParent.get(root.id) ?? [];
        const isOpen = expanded[root.id] === true;
        return (
          <div key={root.id} className="comment-group">
            {renderComment(root, false)}
            {replies.length > 0 && (
              <>
                <button
                  type="button"
                  className="comment__replies-toggle"
                  data-testid={`replies-${root.id}`}
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((previous) => ({ ...previous, [root.id]: !isOpen }))}
                >
                  {isOpen ? `收起 ${replies.length} 条回复` : `显示 ${replies.length} 条回复`}
                </button>
                {isOpen && replies.map((reply) => renderComment(reply, true))}
              </>
            )}
          </div>
        );
      })}
      {orphanReplies.map((reply) => renderComment(reply, false))}

      <div className="comment-thread__composer">
        {!accountReady && (
          <p className="comment-thread__pending" role={currentLookup ? 'alert' : 'status'}>
            {currentLookup ? '无法确认评论账号，请刷新后重试' : '正在加载评论账号…'}
          </p>
        )}
        {accountReady && replyTo && (
          <div className="comment-thread__replying">
            正在回复 {comments.find((comment) => comment.id === replyTo)?.authorName ??
              comments.find((comment) => comment.id === replyTo)?.authorId ??
              replyTo}
            <button type="button" onClick={() => changeReplyTo(null)}>
              取消回复
            </button>
          </div>
        )}
        {unresolvedSubmit && (
          <p className="comment-thread__pending" data-testid="comment-pending">
            评论待确认（草稿已保留）
            <button
              type="button"
              disabled={pending[rootPendingKey] === true}
              onClick={() => void submit(true)}
            >
              重试发送
            </button>
          </p>
        )}
        <textarea
          ref={composerRef}
          value={drafting}
          disabled={!accountReady}
          aria-label={replyTo ? '回复评论（支持 @提及）' : '写评论（支持 @提及）'}
          placeholder={accountReady ? (replyTo ? '写回复… 用 @name 提及' : '写评论… 用 @name 提及') : undefined}
          onChange={(event) => updateDraft(target, event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法组字期间不提交；Ctrl/⌘+Enter 与发送按钮走同一入口。
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(unresolvedSubmit !== null);
            }
          }}
        />
        <button
          type="button"
          disabled={!accountReady || !drafting.trim() || pending[rootPendingKey] === true}
          onClick={() => void submit(unresolvedSubmit !== null)}
        >
          {pending[rootPendingKey] ? '发送中…' : unresolvedSubmit ? '重试' : '发送'}
        </button>
      </div>
      {error && (
        <p role="alert" className="comment-thread__error">
          {error}
        </p>
      )}
    </section>
  );
}
