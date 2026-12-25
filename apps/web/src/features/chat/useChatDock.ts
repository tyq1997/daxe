import { useCallback, useRef, useState } from 'react';
import {
  activeSession,
  appendDeltaInSession,
  appendMessageAttachmentsInSession,
  appendToolMessageInSession,
  appendUserMessage,
  applyTraceInSession,
  beginExchange,
  deleteSession as deleteSessionIn,
  finishMessageInSession,
  loadChatState,
  newSession,
  renameSession as renameSessionIn,
  retryMessage,
  saveChatState,
  selectSession as selectSessionIn,
  setMessageAttachmentsInSession,
  stopStreaming,
  syncAssistantMessageInSession,
  type ChatAttachment,
  type ChatState,
  type ChatStorage,
  type ChatTraceStep,
  type ToolPayload,
} from './chatStore.ts';

export interface ChatTransport {
  send(
    prompt: string,
    handlers: {
      onDelta: (delta: string) => void;
      onTool?: (tool: ToolPayload) => void;
      onTrace?: (step: ChatTraceStep, append?: boolean) => void;
      onUserAttachments?: (items: ChatAttachment[]) => void;
      onOutputAttachments?: (items: ChatAttachment[]) => void;
      signal: AbortSignal;
    },
    system?: string,
    /** TAN-10096：智能体对话透传 agentId（服务端据此选择智能体）。 */
    agentId?: string,
    /** 本轮附带上传的图片或文件（由传输层按原生会话协议编码上传）。 */
    files?: File[],
  ): Promise<void>;
}

export interface UseChatDockOptions {
  transport?: ChatTransport;
  storage: ChatStorage;
}

export interface UseChatDockResult {
  state: ChatState;
  busy: boolean;
  send: (prompt: string, options?: { system?: string; agentId?: string; files?: File[] }) => void;
  appendInterjectMessage: (prompt: string, attachments?: ChatAttachment[]) => void;
  syncServerAssistant: (
    content: string,
    stillRunning: boolean,
    sessionId?: string | null,
    extra?: { attachments?: ChatAttachment[]; trace?: ChatTraceStep[] },
  ) => void;
  stop: () => void;
  retry: (messageId: string) => void;
  createSession: () => void;
  selectSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  deleteSession: (id: string) => void;
}

/**
 * 对话坞状态机：把「流式/停止/重试」从展示组件里抽出，便于用 React harness 测试。
 *
 * 关键约束：
 * 1. 用户 abort 时必须保持 `canceled`，不能被 catch 分支改写成 error；
 * 2. 所有流式收尾与增量状态直接基于 `stateRef.current` 同步落盘到 `storage`，
 *    避免用户在 AI 回复中途切换页面卸载组件后，React 忽略 `setState` 回调导致结果丢失。
 */
export function useChatDock({ transport, storage }: UseChatDockOptions): UseChatDockResult {
  const [state, setState] = useState<ChatState>(() => loadChatState(storage));
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const transportRef = useRef(transport);
  transportRef.current = transport;

  const persist = useCallback(
    (next: ChatState): void => {
      stateRef.current = next;
      saveChatState(storage, next);
      setState(next);
    },
    [storage],
  );

  const run = useCallback(
    async (
      prompt: string,
      reuseMessageId?: string,
      system?: string,
      agentId?: string,
      files?: File[],
    ): Promise<void> => {
      const currentTransport = transportRef.current;
      if (!currentTransport) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      busyRef.current = true;
      setBusy(true);

      const targetSessionId = stateRef.current.activeId;
      let messageId = reuseMessageId ?? null;
      let userMessageId = '';
      if (reuseMessageId) {
        persist(retryMessage(stateRef.current, reuseMessageId));
      } else {
        const displayPrompt = prompt || (files?.length ? '请读取我附上的文件或图片。' : '');
        const started = beginExchange(stateRef.current, displayPrompt);
        messageId = started.messageId;
        userMessageId = started.userMessageId;
        persist(started.state);
      }

      let lastSavedAt = 0;
      const saveThrottled = (next: ChatState): void => {
        const now = Date.now();
        if (now - lastSavedAt >= 250) {
          lastSavedAt = now;
          saveChatState(storage, next);
        }
      };

      try {
        await currentTransport.send(
          prompt,
          {
            signal: controller.signal,
            onDelta: (delta) => {
              if (!messageId) return;
              const next = appendDeltaInSession(stateRef.current, targetSessionId, messageId, delta);
              stateRef.current = next;
              saveThrottled(next);
              setState(next);
            },
            onTool: (tool) => {
              const next = appendToolMessageInSession(stateRef.current, targetSessionId, tool);
              persist(next);
            },
            onTrace: (step, append) => {
              if (!messageId) return;
              const next = applyTraceInSession(stateRef.current, targetSessionId, messageId, step, append);
              stateRef.current = next;
              saveThrottled(next);
              setState(next);
            },
            onUserAttachments: (items) => {
              if (!userMessageId || !items.length) return;
              const next = setMessageAttachmentsInSession(stateRef.current, targetSessionId, userMessageId, items);
              persist(next);
            },
            onOutputAttachments: (items) => {
              if (!messageId || !items.length) return;
              const next = appendMessageAttachmentsInSession(stateRef.current, targetSessionId, messageId, items);
              persist(next);
            },
          },
          system,
          agentId,
          files,
        );
        if (messageId) {
          const next = finishMessageInSession(
            stateRef.current,
            targetSessionId,
            messageId,
            controller.signal.aborted ? 'canceled' : 'done',
          );
          persist(next);
        }
      } catch (cause) {
        // abort 是主动停止：保持 canceled（验收 2），不能被 error 覆盖。
        const detail =
          cause instanceof Error && cause.message.trim()
            ? cause.message.trim()
            : '生成失败，可重试';
        if (messageId) {
          const next = finishMessageInSession(
            stateRef.current,
            targetSessionId,
            messageId,
            controller.signal.aborted ? 'canceled' : 'error',
            controller.signal.aborted ? undefined : detail,
          );
          persist(next);
        }
      } finally {
        controllerRef.current = null;
        busyRef.current = false;
        setBusy(false);
      }
    },
    [persist, storage],
  );

  const send = useCallback(
    (prompt: string, options?: { system?: string; agentId?: string; files?: File[] }) => {
      const text = prompt.trim();
      const files = options?.files ?? [];
      if ((!text && files.length === 0) || busyRef.current) return;
      void run(text, undefined, options?.system, options?.agentId, files.length ? files : undefined);
    },
    [run],
  );

  const appendInterjectMessage = useCallback(
    (prompt: string, attachments?: ChatAttachment[]) => {
      const text = prompt.trim() || (attachments?.length ? '请读取我附上的文件或图片。' : '');
      if (!text) return;
      persist(appendUserMessage(stateRef.current, text, attachments));
    },
    [persist],
  );

  const syncServerAssistant = useCallback(
    (
      content: string,
      stillRunning: boolean,
      sessionId?: string | null,
      extra?: { attachments?: ChatAttachment[]; trace?: ChatTraceStep[] },
    ) => {
      const sid = sessionId ?? stateRef.current.activeId;
      const next = syncAssistantMessageInSession(stateRef.current, sid, content, stillRunning, extra);
      if (next !== stateRef.current) {
        persist(next);
      }
    },
    [persist],
  );

  const stop = useCallback(() => {
    controllerRef.current?.abort();
    persist(stopStreaming(stateRef.current));
    busyRef.current = false;
    setBusy(false);
  }, [persist]);

  const retry = useCallback(
    (messageId: string) => {
      const session = activeSession(stateRef.current);
      const prompt =
        [...(session?.messages ?? [])].reverse().find((message) => message.role === 'user')?.content ?? '';
      if (!prompt || !transportRef.current) return;
      void run(prompt, messageId);
    },
    [run],
  );

  const createSession = useCallback(() => persist(newSession(stateRef.current)), [persist]);
  const selectSession = useCallback((id: string) => persist(selectSessionIn(stateRef.current, id)), [persist]);
  const renameSession = useCallback((id: string, title: string) => persist(renameSessionIn(stateRef.current, id, title)), [persist]);
  const deleteSession = useCallback((id: string) => persist(deleteSessionIn(stateRef.current, id)), [persist]);

  return {
    state,
    busy,
    send,
    appendInterjectMessage,
    syncServerAssistant,
    stop,
    retry,
    createSession,
    selectSession,
    renameSession,
    deleteSession,
  };
}