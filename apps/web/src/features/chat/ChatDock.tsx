import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { MessageList } from './MessageList.tsx';
import { PendingApprovals } from './PendingApprovals.tsx';
import { activeSession, searchSessions, type ChatStorage } from './chatStore.ts';
import { useChatDock, type ChatTransport } from './useChatDock.ts';
import { chatContextFromLocation, createChatControlApi, shouldOrchestrate } from './chat-control-api.ts';
import { completeCommands, formatCommandResult, parseCommand, type CommandResponse } from './commands.ts';
import { SessionList } from './SessionList.tsx';
import {
  collectChatContext,
  hydrateRouteContext,
  contextChips,
  contextToPromptText,
  loadPrivacy,
  removeContextItem,
  savePrivacy,
  trimContext,
  type ContextSelection,
  type RecentItem,
} from './context.ts';
import { ResultCard } from './ResultCard.tsx';
import type { OrchestratorResult } from './types.ts';

export type { ChatTransport };

export interface ChatDockProps {
  transport?: ChatTransport;
  storage?: ChatStorage;
  initialOpen?: boolean;
  /** 独立对话页显示的标题（智能体名）；缺省「对话」。 */
  title?: string;
  /** 测试可注入，便于断言快捷键。 */
  shortcutTarget?: Window | HTMLElement | null;
  /** 认证 API client（测试可注入；缺省 createApiClient）。 */
  api?: ReturnType<typeof createApiClient>;
}

const MIN_WIDTH = 320;
const MAX_WIDTH = 720;
const WIDTH_KEY = 'daex.chat.dock.width';

function resolveStorage(storage?: ChatStorage): ChatStorage {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    const memory = new Map<string, string>();
    return {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => void memory.set(key, value),
    };
  }
}

/** 右侧常驻对话坞：拖拽宽度、折叠、Cmd/Ctrl+J、历史会话 CRUD。 */
export function ChatDock({
  transport,
  storage: storageProp,
  initialOpen = true,
  title,
  shortcutTarget,
  api: apiProp,
}: ChatDockProps): ReactElement {
  const storage = useMemo(() => resolveStorage(storageProp), [storageProp]);
  const api = useMemo(() => apiProp ?? createApiClient(), [apiProp]);
  const {
    state,
    busy,
    send,
    stop,
    retry,
    createSession,
    selectSession,
    renameSession,
    deleteSession,
  } = useChatDock({ transport, storage });
  const [open, setOpen] = useState(initialOpen);
  const [width, setWidth] = useState<number>(() => {
    const raw = Number(storage.getItem(WIDTH_KEY));
    return Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= MAX_WIDTH ? raw : 380;
  });
  const [draft, setDraft] = useState('');
  // TAN-9899：知识库引用（输入框上方展示，点击可回到来源）
  const [ragReferences, setRagReferences] = useState<Array<{ title: string; citation: string }>>([]);
  const [controlResult, setControlResult] = useState<OrchestratorResult | null>(null);
  const controlApi = useMemo(() => createChatControlApi(), []);
  const [search, setSearch] = useState('');

  const [includeBodies, setIncludeBodies] = useState(() => loadPrivacy(storage).includeBodies);
  const [removedChips, setRemovedChips] = useState<string[]>([]);
  const draggingRef = useRef(false);

  // 当前页面上下文（issue/项目/视图/筛选），用于 chips 与随消息发送。
  // 订阅 hashchange/popstate，导航后立即刷新；selection 由真实 API 补全标题/正文。
  const [routeKey, setRouteKey] = useState(() => (typeof location === 'undefined' ? '' : `${location.hash}${location.search}`));
  const [selection, setSelection] = useState<ContextSelection | undefined>();
  const [recent, setRecent] = useState<RecentItem[]>([]);

  useEffect(() => {
    const sync = (): void => setRouteKey(`${location.hash}${location.search}`);
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSelection(undefined);
    void hydrateRouteContext(api, routeKey, { includeBodies }).then((hydrated) => {
      if (cancelled) return;
      if (hydrated.selection) {
        setSelection(hydrated.selection);
        setRecent((previous) => {
          const next = [
            {
              kind: hydrated.selection!.type,
              id: hydrated.selection!.id,
              title: hydrated.selection!.title ?? hydrated.selection!.identifier ?? hydrated.selection!.id,
            } as RecentItem,
            ...previous.filter((item) => !(item.kind === hydrated.selection!.type && item.id === hydrated.selection!.id)),
          ];
          return next.slice(0, 8);
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, routeKey, includeBodies]);

  const context = useMemo(() => {
    const hash = typeof location === 'undefined' ? '' : location.hash;
    const searchQuery = typeof location === 'undefined' ? '' : location.search;
    let ctx = collectChatContext({
      hash,
      search: searchQuery,
      ...(selection ? { selection } : {}),
      recent: recent.filter((item) => !(selection && item.kind === selection.type && item.id === selection.id)),
      privacy: { includeBodies },
    });
    for (const chipId of removedChips) ctx = removeContextItem(ctx, chipId);
    return trimContext(ctx, 600);
  }, [includeBodies, removedChips, routeKey, selection, recent]);
  const session = activeSession(state);
  const sessions = useMemo(() => searchSessions(state, search), [state, search]);

  useEffect(() => {
    storage.setItem(WIDTH_KEY, String(width));
  }, [storage, width]);

  // Cmd/Ctrl+J 折叠切换。
  useEffect(() => {
    const target = shortcutTarget ?? (typeof window !== 'undefined' ? window : null);
    if (!target) return;
    const handler = (event: Event): void => {
      const keyboard = event as KeyboardEvent;
      if ((keyboard.metaKey || keyboard.ctrlKey) && keyboard.key.toLowerCase() === 'j') {
        keyboard.preventDefault();
        setOpen((current) => !current);
      }
    };
    target.addEventListener('keydown', handler);
    return () => target.removeEventListener('keydown', handler);
  }, [shortcutTarget]);

  const submit = async (): Promise<void> => {
    if (!draft.trim() || busy) return;
    const text = draft;
    setDraft('');
    // M3-8：快捷指令（/new /plan /run /summarize /split /standup）走服务端执行，结果用 ResultCard 展示。
    if (parseCommand(text)) {
      try {
        const confirm = (): boolean =>
          typeof globalThis.confirm === 'function'
            ? globalThis.confirm('该指令会写数据，确认执行？')
            : true;
        let command = await api.post<CommandResponse>('/api/chat/command', { text });
        if (command.needsConfirm && confirm()) {
          command = await api.post<CommandResponse>('/api/chat/command', { text, confirm: true });
        }
        const links = (command.card?.links ?? []).map((link) => ({
          tool: `/${command.command}`,
          ok: command.ok,
          summary: command.card?.summary ?? command.message,
          link: link.href,
        }));
        setControlResult({
          intent: 'unknown',
          ok: command.ok,
          steps: links,
          message: formatCommandResult(command),
          alternatives: [],
          undo: () => false,
        });
      } catch (error) {
        setControlResult({
          intent: 'unknown',
          ok: false,
          steps: [],
          message: error instanceof Error ? error.message : '指令执行失败',
          alternatives: ['输入 / 查看可用指令'],
          undo: () => false,
        });
      }
      return;
    }
    // 操作指令（高优/派给/建项目/自动处理…）走自然语言编排，结果用 ResultCard 展示；
    // 其余文本仍作为普通对话发给模型。
    if (shouldOrchestrate(text)) {
      try {
        // 带上当前 issue/项目上下文（来自 URL），否则「当前 issue」类指令拿不到目标。
        setControlResult(await controlApi.orchestrate(text, chatContextFromLocation()));
      } catch (error) {
        setControlResult({
          intent: 'unknown',
          ok: false,
          steps: [],
          message: error instanceof Error ? error.message : '操作失败',
          alternatives: ['稍后重试，或直接在事项页手动操作'],
          undo: () => false,
        });
      }
      return;
    }
    // 自由对话：优先用服务端 prompt 模板（同一份上下文/预算/隐私规则），失败回退本地文本。
    let systemText = contextToPromptText(context);
    let references: Array<{ title: string; citation: string }> = [];
    try {
      const built = await api.post<{
        system: string;
        references?: Array<{ title?: string; citation?: string }>;
      }>('/api/chat/prompt', { context, query: text });
      systemText = built.system;
      references = (built.references ?? []).map((item) => ({
        title: item.title ?? item.citation ?? '知识库片段',
        citation: item.citation ?? '',
      }));
    } catch {
      /* 离线/旧服务端：用本地上下文文本 */
    }
    setRagReferences(references);
    send(text, { system: systemText });
  };

  useEffect(() => {
    const handler = (event: Event): void => {
      const usage = (event as CustomEvent<string>).detail;
      if (usage) {
        setOpen(true);
        setDraft(usage);
      }
    };
    document.addEventListener('daex:chat-command', handler);
    return () => document.removeEventListener('daex:chat-command', handler);
  }, []);

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    draggingRef.current = true;
    const startX = event.clientX;
    const startWidth = width;
    const move = (moveEvent: PointerEvent): void => {
      if (!draggingRef.current) return;
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + (startX - moveEvent.clientX)));
      setWidth(next);
    };
    const up = (): void => {
      draggingRef.current = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (!open) {
    return (
      <button
        type="button"
        className="chat-dock-toggle"
        onClick={() => setOpen(true)}
        title="打开对话坞 (Ctrl/Cmd+J)"
      >
        AI
      </button>
    );
  }

  return (
    <aside className="chat-dock" style={{ width }} data-testid="chat-dock">
      <SessionList />
      <div
        className="chat-dock__resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整对话坞宽度"
        onPointerDown={startResize}
      />
      <header className="chat-dock__head">
        <strong>{title ?? '对话'}</strong>
        <div className="chat-dock__head-actions">
          <button type="button" onClick={() => setOpen(false)} title="折叠 (Ctrl/Cmd+J)">
            折叠
          </button>
        </div>
      </header>

      <div className="chat-dock__sessions">
        <div className="chat-dock__sessions-bar">
          <input
            className="chat-dock__search"
            placeholder="搜索会话"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="搜索会话"
          />
          <button type="button" onClick={createSession}>
            新建
          </button>
        </div>
        <ul className="chat-dock__session-list">
          {sessions.map((item) => (
            <li key={item.id} className={item.id === state.activeId ? 'is-active' : ''} data-session-id={item.id}>
              <button type="button" className="session-select" onClick={() => selectSession(item.id)}>
                {item.title}
              </button>
              <button
                type="button"
                aria-label="重命名"
                onClick={() => {
                  const title = globalThis.prompt?.('会话名称', item.title);
                  if (title) renameSession(item.id, title);
                }}
              >
                ✎
              </button>
              <button type="button" aria-label="删除" onClick={() => deleteSession(item.id)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      </div>

      {ragReferences.length > 0 && (
        <section className="rag-references" data-testid="rag-references">
          <h3>知识库引用</h3>
          <ul>
            {ragReferences.map((item) => (
              <li key={`${item.title}-${item.citation}`}>
                <span>{item.title}</span>
                {item.citation ? <code>{item.citation}</code> : null}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 工具确认单（M3-4）：有待确认时显示 ApprovalCard，批准/拒绝后才能继续写入。 */}
      <PendingApprovals />

      {controlResult && (
        <ResultCard
          result={controlResult}
          onUndo={() => {
            // undo 是可序列化令牌，HTTP 回来不带函数；走后端撤销端点。
            const token = controlResult.undoToken;
            if (!token) return;
            void controlApi.undo(token).then((ok) => {
              if (ok) setControlResult(null);
            });
          }}
          onNavigate={(url) => {
            location.hash = url;
          }}
        />
      )}

      <MessageList messages={session?.messages ?? []} onRetry={retry} />

      <footer className="chat-dock__composer">
        <div className="chat-context" data-testid="chat-context">
          <span className="chat-context__label">已附带上下文</span>
          {contextChips(context).map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="chat-context__chip"
              data-testid={`chat-context-chip-${chip.id}`}
              title="移除该上下文"
              onClick={() => setRemovedChips((previous) => [...previous, chip.id])}
            >
              {chip.label} ×
            </button>
          ))}
          <label className="chat-context__privacy" title="关闭后只发标题/标识，不发送描述或评论正文">
            <input
              type="checkbox"
              data-testid="chat-context-bodies"
              checked={includeBodies}
              onChange={(event) => {
                const next = event.target.checked;
                setIncludeBodies(next);
                savePrivacy(storage, next);
              }}
            />
            发送描述/评论正文
          </label>
        </div>
        {draft.trim().startsWith('/') && (
          <ul className="chat-dock__commands" role="listbox" aria-label="快捷指令">
            {completeCommands(draft).map((command) => (
              <li key={command.name} role="option" aria-selected={false}>
                <button type="button" onClick={() => setDraft(command.usage)} title={command.description}>
                  <code>{command.usage}</code>
                  <span>{command.description}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          className="chat-composer"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder="问点什么…（Enter 发送，Shift+Enter 换行）"
          rows={2}
          aria-label="输入消息"
        />
        {busy ? (
          <button type="button" onClick={stop}>
            停止
          </button>
        ) : (
          <button type="button" onClick={submit} disabled={!draft.trim() || !transport}>
            发送
          </button>
        )}
      </footer>
      {!transport && <p className="chat-dock__hint">未接入模型传输层（transport）</p>}
    </aside>
  );
}
