import { useCallback, useRef, useState } from 'react';
import {
  activeSession,
  appendDelta,
  appendToolMessage,
  beginExchange,
  deleteSession as deleteSessionIn,
  finishMessage,
  loadChatState,
  newSession,
  renameSession as renameSessionIn,
  retryMessage,
  saveChatState,
  selectSession as selectSessionIn,
  stopStreaming,
  type ChatState,
  type ChatStorage,
  type ToolPayload,
} from './chatStore.ts';

export interface ChatTransport {
  send(
    prompt: string,
    handlers: { onDelta: (delta: string) => void; onTool?: (tool: ToolPayload) => void; signal: AbortSignal },
    system?: string,
    /** TAN-10096：智能体对话透传 agentId（服务端据此选择智能体）。 */
    agentId?: string,
  ): Promise<void>;
}

export interface UseChatDockOptions {
  transport?: ChatTransport;
  storage: ChatStorage;
}

export interface UseChatDockResult {
  state: ChatState;
  busy: boolean;
  send: (prompt: string, options?: { system?: string; agentId?: string }) => void;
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
 * 关键约束：用户 abort 时必须保持 `canceled`，不能被 catch 分支改写成 error。
 */
export function useChatDock({ transport, storage }: UseChatDockOptions): UseChatDockResult {
  const [state, setState] = useState<ChatState>(() => loadChatState(storage));
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const persist = useCallback(
    (next: ChatState): void => {
      setState(next);
      saveChatState(storage, next);
    },
    [storage],
  );

  const run = useCallback(
    async (prompt: string, reuseMessageId?: string, system?: string, agentId?: string): Promise<void> => {
      if (!transport) return;
      const controller = new AbortController();
      controllerRef.current = controller;
      setBusy(true);

      let messageId = reuseMessageId ?? null;
      if (reuseMessageId) {
        persist(retryMessage(stateRef.current, reuseMessageId));
      } else {
        const started = beginExchange(stateRef.current, prompt);
        messageId = started.messageId;
        persist(started.state);
      }

      try {
        await transport.send(
          prompt,
          {
            signal: controller.signal,
            onDelta: (delta) =>
              setState((current) => (messageId ? appendDelta(current, messageId, delta) : current)),
            onTool: (tool) => setState((current) => appendToolMessage(current, tool)),
          },
          system,
          agentId,
        );
        setState((current) =>
          messageId
            ? finishMessage(current, messageId, controller.signal.aborted ? 'canceled' : 'done')
            : current,
        );
      } catch {
        // abort 是主动停止：保持 canceled（验收 2），不能被 error 覆盖。
        setState((current) =>
          messageId
            ? finishMessage(
                current,
                messageId,
                controller.signal.aborted ? 'canceled' : 'error',
                controller.signal.aborted ? undefined : '生成失败，可重试',
              )
            : current,
        );
      } finally {
        controllerRef.current = null;
        setBusy(false);
      }
    },
    [transport, persist],
  );

  return {
    state,
    busy,
    send: (prompt, options) => {
      const text = prompt.trim();
      if (!text || busy) return;
      void run(text, undefined, options?.system, options?.agentId);
    },
    stop: () => {
      controllerRef.current?.abort();
      setState((current) => stopStreaming(current));
      setBusy(false);
    },
    retry: (messageId) => {
      const session = activeSession(stateRef.current);
      const prompt =
        [...(session?.messages ?? [])].reverse().find((message) => message.role === 'user')?.content ?? '';
      if (!prompt || !transport) return;
      void run(prompt, messageId);
    },
    createSession: () => persist(newSession(stateRef.current)),
    selectSession: (id) => persist(selectSessionIn(stateRef.current, id)),
    renameSession: (id, title) => persist(renameSessionIn(stateRef.current, id, title)),
    deleteSession: (id) => persist(deleteSessionIn(stateRef.current, id)),
  };
}