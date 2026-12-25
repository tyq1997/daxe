import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactElement } from 'react';
import { ApiError, createApiClient, defaultToken, normalizeResponseError, toast } from '../../lib/api.ts';
import { fetchWithSession } from '../../lib/session-fetch.ts';
import { formatEffortLabel, formatModelDisplay, formatModelLabel } from '../agents/model-display.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { ChatAccountBadge, useChatAccounts } from '../chat/ChatAccountBadge.tsx';
import {
  DraftAttachmentItem,
  encodeChatFile,
  hasTransferredFiles,
  transferredChatFiles,
  useChatAttachments,
} from '../chat/ChatAttachments.tsx';
import { MessageList } from '../chat/MessageList.tsx';
import {
  activeSession,
  type ChatAttachment,
  type ChatStorage,
  type ChatTraceStep,
} from '../chat/chatStore.ts';
import { createChatTransport } from '../chat/sseTransport.ts';
import { useChatDock, type ChatTransport } from '../chat/useChatDock.ts';
import {
  collectChatContext,
  contextChips,
  contextToPromptText,
  removeContextItem,
  trimContext,
  type StudioElementContextItem,
  type StudioErrorContextItem,
} from '../chat/context.ts';
import type { StudioDiagnostic, StudioProjectRecord } from './contracts.ts';
import { StudioMousePointerIcon } from './StudioIcons.tsx';

interface StudioAgentSummary {
  id: string;
  name: string;
  adapterType?: string | null;
  platformId?: string | null;
  scope?: 'local' | 'remote' | null;
  deviceId?: string | null;
  enabled?: boolean;
}

interface StudioChoice {
  id: string;
  label: string;
  description?: string;
  group?: string;
}

interface StudioNativeSettings {
  models: Array<StudioChoice & { efforts?: StudioChoice[]; defaultEffort?: string }>;
  defaultModel?: string;
  currentModel?: string;
  currentEffort?: string;
  modelOverride?: string | null;
}

interface StudioNativeSessionInfo {
  settingsScope?: 'agent' | 'session';
  permissionModes?: Array<'read-only' | 'workspace-write' | 'danger-full-access'>;
  items?: Array<{ id: string; updatedAt?: string; model?: string; effort?: string }>;
}

const PERMISSION_LABELS: Record<'read-only' | 'workspace-write' | 'danger-full-access', string> = {
  'read-only': '只读',
  'workspace-write': '可写工作区',
  'danger-full-access': '完全访问',
};

const studioFileDrafts = new Map<string, File[]>();

/** Studio 会话框默认开发行为指令：用户输入默认视为对当前软件项目的直接代码修改或缺陷修复。 */
export const STUDIO_DEFAULT_EDIT_DIRECTIVE = [
  '【Daxe Studio 开发指令】你正在 Daxe Studio 开发工作台中协作开发当前软件项目。',
  '用户在本会话框中的所有输入（包括现象描述、报错反馈、交互或样式意见）默认均是对当前项目的直接修改或修复要求：',
  '1. 请直接在下方工作区根目录内定位并修改源码实现改动，不要只给出文字建议或空口分析；',
  '2. 优先遵循项目内的 .daxe/DESIGN.md 与 .daxe/rules.md 规范；',
  '3. 修改后确保代码可编译、无运行报错，以便右侧实时预览通过 HMR 立即生效。',
].join('\n');

export interface StudioDirectDispatch {
  id: number;
  text: string;
  files?: File[];
  elements?: readonly StudioElementContextItem[];
  /** 是否在忙碌时直接插话（true：优先走 /steer 实时插话，否则进入高优自动续发队列）。 */
  interject?: boolean;
  /** 仅用于 toast 提示的描述（例如「2 条批注」）。 */
  label?: string;
}

export interface StudioChatPanelProps {
  project: StudioProjectRecord;
  currentRoute: string;
  diagnostics: readonly StudioDiagnostic[];
  /** 会话槽位标识（双会话模式下用于隔离上下两路会话的本地历史与配置）。 */
  slotKey?: string;
  /** 会话窗格标题（单会话为「AI 协作对话」，双会话为「会话 1 / 会话 2」）。 */
  paneLabel?: string;
  /** 是否处于双会话模式（开启后显示明显的焦点边框与「当前焦点」提醒）。 */
  isDualMode?: boolean;
  /** 双会话模式下当前窗格是否为焦点会话。 */
  isFocused?: boolean;
  /** 点击或聚焦当前窗格时回调，设为焦点会话。 */
  onFocus?: () => void;
  /** 当前所选智能体名称变化时通知父组件（供批注队列展示「焦点目标」）。 */
  onAgentLabelChange?: (label: string) => void;
  /** 允许注入自定义 ChatTransport（便于单测与自定义通道）。 */
  transport?: ChatTransport;
  /** 允许注入自定义会话存储。 */
  storage?: ChatStorage;
  /** 外部注入的待修复草稿（例如点击底部报错面板的「一键发给 AI 修复」）。 */
  injectedPrompt?: { id: number; text: string } | null;
  onPromptConsumed?: () => void;
  /** 外部一键直发/插话指令（例如批注队列点击「发给 AI」或「批量发给 AI」直接发送到焦点会话）。 */
  directDispatch?: StudioDirectDispatch | null;
  onDirectDispatchConsumed?: () => void;
  /** 本轮 AI 修改开始前回调（用于留存工作区基线快照与预览基线截图；抛错将中止发送）。 */
  onBeforeTurn?: (prompt: string) => Promise<void> | void;
  /** 右侧预览点选附带的页面元素 Context Chips。 */
  attachedElements?: readonly StudioElementContextItem[];
  onRemoveAttachedElement?: (id: string) => void;
  /** 底部错误面板附带的报错 Context Chips。 */
  attachedErrors?: readonly StudioErrorContextItem[];
  onRemoveAttachedError?: (id: string) => void;
  onClearAttachedContext?: () => void;
  /** 本轮 AI 回复完成后回调（succeeded=true 表示正常完成，false 表示报错或用户中止）。 */
  onTurnCompleted?: (succeeded: boolean) => void;
}

function createProjectChatStorage(
  projectId: string,
  slotKey = 'primary',
  baseStorage?: ChatStorage,
): ChatStorage {
  const prefix =
    slotKey === 'primary'
      ? `daex.studio.chat.${projectId}.`
      : `daex.studio.chat.${projectId}.${slotKey}.`;
  if (baseStorage) {
    return {
      getItem: (key) => baseStorage.getItem(prefix + key),
      setItem: (key, value) => baseStorage.setItem(prefix + key, value),
    };
  }
  const memory = new Map<string, string>();
  return {
    getItem: (key) => {
      try {
        return globalThis.localStorage?.getItem(prefix + key) ?? memory.get(key) ?? null;
      } catch {
        return memory.get(key) ?? null;
      }
    },
    setItem: (key, value) => {
      memory.set(key, value);
      try {
        globalThis.localStorage?.setItem(prefix + key, value);
      } catch {
        /* ignore */
      }
    },
  };
}

interface NativeSelectionRef {
  model?: string;
  effort?: string;
  permission?: 'read-only' | 'workspace-write' | 'danger-full-access';
  accountProfileId?: string;
  allowLocalVideo?: boolean;
}

/**
 * 原生智能体 SSE 传输适配器：
 * 将 `useChatDock` 的标准 `ChatTransport` 桥接到 Daxe 现有 `/api/chat/native/:agentId/turns`，
 * 与「会话」页一致地支持图片/文件编码上传、`attachments` / `outputAttachments` 双向渲染、
 * 绑定 `cwd: project.rootPath`、按智能体隔离的持久 nativeSessionId 及模型 / 档位 / 权限 / 账号。
 */
function createSubmissionUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const rand = Math.floor(Math.random() * 16);
    const val = ch === 'x' ? rand : (rand & 0x3) | 0x8;
    return val.toString(16);
  });
}

function createNativeStudioTransport(options: {
  agentId: string;
  projectRoot: string;
  sessionIdRef: { current: string | null };
  steerTurnIdRef: { current: string | null };
  selectionRef: { current: NativeSelectionRef };
  onSessionBound?: (nativeSessionId: string) => void;
  onSteerFailed?: (turnId: string, submissionId?: string) => void;
}): ChatTransport {
  return {
    async send(prompt, { onDelta, onTrace, onUserAttachments, onOutputAttachments, signal }, system, _agentId, files) {
      const token = defaultToken();
      const teamId = readCurrentTeam(globalThis.localStorage ?? null);
      const effectivePrompt = prompt.trim() || (files?.length ? '请读取我附上的文件或图片。' : '');
      const composedPrompt = system
        ? `[Studio 工作区上下文]\n${system}\n\n[用户修改需求]\n${effectivePrompt}`
        : effectivePrompt;
      const selection = options.selectionRef.current;
      const encodedAttachments = files?.length
        ? await Promise.all(files.map((file) => encodeChatFile(file, Boolean(selection.allowLocalVideo))))
        : [];
      options.steerTurnIdRef.current = null;

      const response = await fetchWithSession(
        `/api/chat/native/${encodeURIComponent(options.agentId)}/turns`,
        {
          method: 'POST',
          signal,
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-daex-token': token } : {}),
            ...agentTeamHeaders(teamId),
          },
          body: JSON.stringify({
            prompt: composedPrompt,
            attachments: encodedAttachments,
            ...(selection.model ? { model: selection.model } : {}),
            ...(selection.effort ? { effort: selection.effort } : {}),
            ...(selection.permission ? { permission: selection.permission } : {}),
            ...(selection.accountProfileId ? { accountProfileId: selection.accountProfileId } : {}),
            ...(options.sessionIdRef.current
              ? { sessionId: options.sessionIdRef.current }
              : { cwd: options.projectRoot }),
            ...(teamId ? { teamId } : {}),
          }),
        },
      );
      if (!response.ok) throw await normalizeResponseError(response);
      if (!response.body) throw new Error('原生智能体未返回消息流');

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      try {
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value;
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (!frame.startsWith('data: ')) continue;
            let event: {
              type?: string;
              text?: string;
              message?: string;
              turnId?: string;
              submissionId?: string;
              session?: { id?: string };
              step?: ChatTraceStep;
              append?: boolean;
              items?: ChatAttachment[];
            };
            try {
              event = JSON.parse(frame.slice(6)) as typeof event;
            } catch {
              continue;
            }
            if (event.type === 'session' && event.session?.id) {
              options.sessionIdRef.current = event.session.id;
              options.onSessionBound?.(event.session.id);
            } else if (event.type === 'steerReady' && event.turnId) {
              options.steerTurnIdRef.current = event.turnId;
            } else if (event.type === 'steerFailed') {
              options.onSteerFailed?.(event.turnId ?? '', event.submissionId);
            } else if (event.type === 'attachments' && Array.isArray(event.items)) {
              onUserAttachments?.(event.items);
            } else if (event.type === 'outputAttachments' && Array.isArray(event.items)) {
              onOutputAttachments?.(event.items);
            } else if (event.type === 'trace' && event.step) {
              onTrace?.(event.step, Boolean(event.append));
            } else if (event.type === 'delta' && event.text) {
              onDelta(event.text);
            } else if (event.type === 'error') {
              throw new Error(event.message || '智能体执行失败');
            } else if (event.type === 'done') {
              return;
            }
          }
        }
      } finally {
        options.steerTurnIdRef.current = null;
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
  };
}

function accountScopeForAgent(agent: StudioAgentSummary | undefined): 'local' | 'remote' | undefined {
  if (!agent) return undefined;
  if (agent.scope === 'remote' || agent.deviceId || agent.adapterType === 'external') return 'remote';
  if (['codex', 'claude', 'claude-code', 'dsh', 'gemini', 'antigravity'].includes(agent.adapterType ?? '')) {
    return 'local';
  }
  return undefined;
}

/**
 * 壳内工作台左侧 AI 对话栏：
 * 严格嵌入式复用现有 `apps/web/src/features/chat/`（`useChatDock` + `MessageList` + `context.ts` + `ChatAccountBadge`），
 * 支持选择智能体、模型、推理档位与账号，并将所有输入默认作为对当前 Studio 软件项目的代码修改指令。
 */
export function StudioChatPanel({
  project,
  currentRoute,
  diagnostics,
  slotKey = 'primary',
  paneLabel,
  isDualMode = false,
  isFocused = true,
  onFocus,
  onAgentLabelChange,
  transport: injectedTransport,
  storage: injectedStorage,
  injectedPrompt,
  onPromptConsumed,
  directDispatch,
  onDirectDispatchConsumed,
  onBeforeTurn,
  attachedElements = [],
  onRemoveAttachedElement,
  attachedErrors = [],
  onRemoveAttachedError,
  onClearAttachedContext,
  onTurnCompleted,
}: StudioChatPanelProps): ReactElement {
  const storage = useMemo(
    () => createProjectChatStorage(project.id, slotKey, injectedStorage),
    [project.id, slotKey, injectedStorage],
  );
  const api = useMemo(() => createApiClient({ onError: () => {} }), []);
  const teamId = readCurrentTeam(globalThis.localStorage ?? null);

  const [agents, setAgents] = useState<StudioAgentSummary[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    () => storage.getItem('agentId') || 'gateway',
  );
  const [nativeSettings, setNativeSettings] = useState<StudioNativeSettings | null>(null);
  const [nativeSessionInfo, setNativeSessionInfo] = useState<StudioNativeSessionInfo | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(false);
  const [updatingModel, setUpdatingModel] = useState(false);
  const [modelChoice, setModelChoice] = useState<string>(() => storage.getItem('model') ?? '');
  const [effortChoice, setEffortChoice] = useState<string>(() => storage.getItem('effort') ?? '');
  const [permissionChoice, setPermissionChoice] = useState<string>(
    () => storage.getItem('permission') ?? '',
  );
  const [accountProfileChoice, setAccountProfileChoice] = useState<string>(
    () => storage.getItem('accountProfileId') ?? '',
  );
  const [draggingFiles, setDraggingFiles] = useState(false);

  const nativeSessionIdRef = useRef<string | null>(null);
  const activeLocalSessionIdRef = useRef<string | null>(null);
  const steerTurnIdRef = useRef<string | null>(null);
  const agySubmissionsRef = useRef<Map<string, { item: StudioDirectDispatch; failed: boolean }>>(
    new Map(),
  );
  const [boundNativeSessionId, setBoundNativeSessionId] = useState<string | null>(null);
  const [serverBusy, setServerBusy] = useState(false);
  const [steeringNow, setSteeringNow] = useState(false);
  const [failedInterjects, setFailedInterjects] = useState<StudioDirectDispatch[]>([]);
  const [pendingDispatches, setPendingDispatches] = useState<StudioDirectDispatch[]>([]);
  const [draft, setDraft] = useState<string>(() => storage.getItem('draft') ?? '');
  const [removedChips, setRemovedChips] = useState<string[]>([]);
  const [showSessions, setShowSessions] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [turnError, setTurnError] = useState('');

  // 项目切换时恢复该项目的输入草稿与已选智能体/模型/档位/账号
  const loadedProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (loadedProjectIdRef.current === project.id) return;
    loadedProjectIdRef.current = project.id;
    setDraft(storage.getItem('draft') ?? '');
    setSelectedAgentId(storage.getItem('agentId') || 'gateway');
    setModelChoice(storage.getItem('model') ?? '');
    setEffortChoice(storage.getItem('effort') ?? '');
    setAccountProfileChoice(storage.getItem('accountProfileId') ?? '');
  }, [project.id, storage]);

  useEffect(() => {
    storage.setItem('draft', draft);
  }, [storage, draft]);

  useEffect(() => {
    storage.setItem('agentId', selectedAgentId);
  }, [storage, selectedAgentId]);

  useEffect(() => {
    storage.setItem('model', modelChoice);
  }, [storage, modelChoice]);

  useEffect(() => {
    storage.setItem('effort', effortChoice);
  }, [storage, effortChoice]);

  useEffect(() => {
    storage.setItem('accountProfileId', accountProfileChoice);
  }, [storage, accountProfileChoice]);

  // 拉取已接入的本机/远端智能体（不阻塞注入 transport 的单测）
  useEffect(() => {
    if (injectedTransport) return;
    const controller = new AbortController();
    void api
      .get<{ items?: StudioAgentSummary[] }>('/api/agents', {
        signal: controller.signal,
        headers: agentTeamHeaders(teamId),
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        const enabled = (res.items ?? []).filter((a) => a.enabled !== false);
        setAgents(enabled);
        if (enabled.length > 0) {
          setSelectedAgentId((prev) =>
            prev === 'gateway' || !enabled.some((item) => item.id === prev) ? enabled[0]!.id : prev,
          );
        }
      })
      .catch(() => {
        /* 保持模型网关回退 */
      });
    return () => controller.abort();
  }, [api, injectedTransport, teamId]);

  const selectedAgent = useMemo(
    () => agents.find((item) => item.id === selectedAgentId),
    [agents, selectedAgentId],
  );
  const isNativeAgent = Boolean(selectedAgentId && selectedAgentId !== 'gateway');
  const isAgy = selectedAgent?.adapterType === 'antigravity';
  const isRemoteAgent = Boolean(
    selectedAgent &&
      (selectedAgent.scope === 'remote' || selectedAgent.deviceId || selectedAgent.adapterType === 'external'),
  );
  const allowLocalVideo = isNativeAgent && !isRemoteAgent;
  const attachmentDraftKey = `studio:${project.id}:${slotKey}:${selectedAgentId}`;
  const attachments = useChatAttachments(
    attachmentDraftKey,
    studioFileDrafts,
    allowLocalVideo,
    isRemoteAgent,
  );
  const acceptFilesRef = useRef<(files: File[]) => void>(() => {});
  acceptFilesRef.current = (files: File[]) => {
    if (!files.length) return;
    if (!isNativeAgent && !injectedTransport) {
      attachments.fail('模型网关直连暂不支持上传附件，请先切换为本机/远端智能体。');
      return;
    }
    attachments.choose(files);
  };
  const currentAgentLabel = selectedAgent?.name ?? (selectedAgentId === 'gateway' ? '模型网关' : selectedAgentId);

  // 仅当前聚焦的工作台会话响应全局粘贴图片/文件事件（与「会话」页体验保持一致）
  useEffect(() => {
    if (!isFocused) return;
    const onWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
        !target.classList.contains('st-chat__textarea')
      ) {
        return;
      }
      const files = transferredChatFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      acceptFilesRef.current(files);
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [isFocused]);

  useEffect(() => {
    onAgentLabelChange?.(currentAgentLabel);
  }, [currentAgentLabel, onAgentLabelChange]);

  // 切换智能体时立即清空旧模型列表与原生会话绑定，并加载目标智能体上次记忆的模型/档位/权限/账号
  const handleSelectAgent = (nextAgentId: string): void => {
    nativeSessionIdRef.current = null;
    steerTurnIdRef.current = null;
    agySubmissionsRef.current.clear();
    setBoundNativeSessionId(null);
    setServerBusy(false);
    setSteeringNow(false);
    setSelectedAgentId(nextAgentId);
    setNativeSettings(null);
    setNativeSessionInfo(null);
    setLoadingSettings(Boolean(nextAgentId && nextAgentId !== 'gateway' && !injectedTransport));
    setModelChoice(storage.getItem(`agent.${nextAgentId}.model`) ?? '');
    setEffortChoice(storage.getItem(`agent.${nextAgentId}.effort`) ?? '');
    setPermissionChoice(storage.getItem(`agent.${nextAgentId}.permission`) ?? '');
    setAccountProfileChoice(storage.getItem(`agent.${nextAgentId}.accountProfileId`) ?? '');
  };

  // 参考「会话」页（NativeChatPane）读取模型目录：
  // 1. 拉取 /sessions 元数据（拿到 settingsScope / permissionModes / 最近原会话 ID）；
  // 2. 拉取 /settings（已绑定会话传 ?sessionId=，对于 WorkBuddy 等 session 级智能体无绑定会话时自动用最近会话 ID 或 /models 兜底）。
  useEffect(() => {
    if (injectedTransport || !isNativeAgent) {
      setNativeSettings(null);
      setNativeSessionInfo(null);
      setLoadingSettings(false);
      return;
    }
    const controller = new AbortController();
    const headers = agentTeamHeaders(teamId);
    const baseUrl = `/api/chat/native/${encodeURIComponent(selectedAgentId)}`;
    setLoadingSettings(true);

    const applySettingsResult = (value: StudioNativeSettings | null) => {
      if (controller.signal.aborted) return;
      setNativeSettings(value);
      const list = value?.models ?? [];
      setModelChoice((prev) => {
        if (!prev) return '';
        if (list.some((item) => item.id === prev)) return prev;
        storage.setItem(`agent.${selectedAgentId}.model`, '');
        return '';
      });
    };

    void (async () => {
      try {
        const [listInfo, initialSettings] = await Promise.all([
          api
            .get<StudioNativeSessionInfo>(`${baseUrl}/sessions`, {
              signal: controller.signal,
              headers,
              timeoutMs: 30_000,
              retries: 0,
            })
            .catch(() => null),
          api
            .get<StudioNativeSettings>(
              `${baseUrl}/settings${boundNativeSessionId ? `?sessionId=${encodeURIComponent(boundNativeSessionId)}` : ''}`,
              {
                signal: controller.signal,
                headers,
                timeoutMs: 45_000,
                retries: 0,
              },
            )
            .catch(() => null),
        ]);
        if (controller.signal.aborted) return;
        setNativeSessionInfo(listInfo);

        let resolved = initialSettings;
        // WorkBuddy 等 session 级智能体：未绑定会话且无 sessionId 探测为空/失败时，参考服务端预热逻辑改用最近原会话读取模型目录
        if (
          (!resolved || !resolved.models?.length) &&
          !boundNativeSessionId &&
          listInfo?.settingsScope === 'session' &&
          listInfo.items?.length
        ) {
          const latest = [...listInfo.items].sort((a, b) =>
            (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
          )[0];
          if (latest?.id) {
            const fromSession = await api
              .get<StudioNativeSettings>(
                `${baseUrl}/settings?sessionId=${encodeURIComponent(latest.id)}`,
                {
                  signal: controller.signal,
                  headers,
                  timeoutMs: 45_000,
                  retries: 0,
                },
              )
              .catch(() => null);
            if (fromSession?.models?.length) {
              resolved = { ...fromSession, modelOverride: undefined };
            }
          }
        }

        // 最后兜底：读取智能体已登记模型目录 /api/agents/:id/models
        if (!resolved || !resolved.models?.length) {
          const reg = await api
            .get<{ models?: Array<{ id: string; label?: string; group?: string }>; defaultModel?: string }>(
              `/api/agents/${encodeURIComponent(selectedAgentId)}/models`,
              {
                signal: controller.signal,
                headers,
                timeoutMs: 15_000,
                retries: 0,
              },
            )
            .catch(() => null);
          if (reg?.models?.length) {
            resolved = {
              models: reg.models.map((m) => ({
                id: m.id,
                label: m.label || m.id,
                ...(m.group ? { group: m.group } : {}),
              })),
              ...(reg.defaultModel ? { defaultModel: reg.defaultModel } : {}),
            };
          }
        }

        applySettingsResult(resolved);
      } finally {
        if (!controller.signal.aborted) setLoadingSettings(false);
      }
    })();

    return () => controller.abort();
  }, [api, boundNativeSessionId, injectedTransport, isNativeAgent, selectedAgentId, storage, teamId]);

  // 复用现有 ChatAccountBadge / useChatAccounts 账号池（支持本机与远端智能体账号与配额显示）
  const accountScope = useMemo(
    () => (injectedTransport || !isNativeAgent ? undefined : accountScopeForAgent(selectedAgent)),
    [injectedTransport, isNativeAgent, selectedAgent],
  );
  const accounts = useChatAccounts(
    isNativeAgent ? selectedAgentId : '',
    accountScope,
    teamId,
    nativeSessionIdRef.current,
    isAgy ? '' : accountProfileChoice,
    isAgy,
  );
  const managedLogin =
    accounts.scope === 'local' &&
    (isAgy || accounts.profiles.some((p) => p.usage.activeInSystem !== undefined));
  const activeSystemProfile = accounts.profiles.find((p) => p.usage.activeInSystem);
  const selectedAccountProfileId = managedLogin
    ? activeSystemProfile?.id ?? ''
    : accounts.profiles.some((p) => p.id === accountProfileChoice)
      ? accountProfileChoice
      : accounts.profiles[0]?.id ?? accountProfileChoice;

  // 模型与档位列表归一化
  const models = useMemo(() => {
    const raw = nativeSettings?.models ?? [];
    return raw.map((item) => {
      const display = formatModelDisplay(item.id, item.label, item.group);
      return {
        ...item,
        label: display.label,
        ...(display.group ? { group: display.group } : {}),
      };
    });
  }, [nativeSettings]);

  const inheritedModelId = nativeSettings?.currentModel ?? nativeSettings?.defaultModel ?? '';
  const selectedModelObj = useMemo(() => {
    if (modelChoice) return models.find((m) => m.id === modelChoice);
    if (inheritedModelId) return models.find((m) => m.id === inheritedModelId);
    return undefined;
  }, [models, modelChoice, inheritedModelId]);

  const availableEfforts = useMemo(() => {
    const raw = selectedModelObj?.efforts ?? [];
    return raw.map((item) => ({
      ...item,
      label: formatEffortLabel(item.id, item.label),
    }));
  }, [selectedModelObj]);

  const effectiveEffort = useMemo(() => {
    if (effortChoice && availableEfforts.some((e) => e.id === effortChoice)) return effortChoice;
    return '';
  }, [effortChoice, availableEfforts]);

  const defaultEffortLabel = useMemo(() => {
    const defId = selectedModelObj?.defaultEffort ?? nativeSettings?.currentEffort;
    if (!defId) return '默认档位';
    const hit = availableEfforts.find((e) => e.id === defId);
    return hit ? `${hit.label}（默认）` : formatEffortLabel(defId);
  }, [selectedModelObj, nativeSettings?.currentEffort, availableEfforts]);

  const permissionModes = nativeSessionInfo?.permissionModes ?? [];
  const effectivePermission = permissionModes.find((m) => m === permissionChoice);
  const managesModel = nativeSettings?.modelOverride !== undefined;
  const effectiveModelValue = managesModel ? (nativeSettings?.modelOverride ?? '') : modelChoice;

  const selectionRef = useRef<NativeSelectionRef>({});
  selectionRef.current = {
    ...(effectiveModelValue ? { model: effectiveModelValue } : {}),
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    ...(effectivePermission ? { permission: effectivePermission } : {}),
    ...(!managedLogin && selectedAccountProfileId ? { accountProfileId: selectedAccountProfileId } : {}),
    allowLocalVideo,
  };

  const handleChooseModel = async (nextModel: string): Promise<void> => {
    setModelChoice(nextModel);
    storage.setItem(`agent.${selectedAgentId}.model`, nextModel);
    setEffortChoice('');
    storage.setItem(`agent.${selectedAgentId}.effort`, '');
    if (
      nativeSessionInfo?.settingsScope === 'session' &&
      boundNativeSessionId &&
      !injectedTransport &&
      !busy
    ) {
      setUpdatingModel(true);
      try {
        const updated = await api.patch<StudioNativeSettings>(
          `/api/chat/native/${encodeURIComponent(selectedAgentId)}/settings`,
          { sessionId: boundNativeSessionId, model: nextModel || null },
          { headers: agentTeamHeaders(teamId), timeoutMs: 30_000 },
        );
        setNativeSettings(updated);
      } catch {
        /* 保持本地选择，发送回合时仍会透传 model 参数 */
      } finally {
        setUpdatingModel(false);
      }
    }
  };

  const handleSteerFailedRef = useRef<(turnId: string, submissionId?: string) => void>(() => {});
  handleSteerFailedRef.current = (turnId: string, submissionId?: string) => {
    let matchedKey: string | undefined;
    if (submissionId && agySubmissionsRef.current.has(submissionId)) {
      matchedKey = submissionId;
    } else if (turnId && steerTurnIdRef.current === turnId && agySubmissionsRef.current.size > 0) {
      matchedKey = agySubmissionsRef.current.keys().next().value;
    }
    if (!matchedKey) return;
    const entry = agySubmissionsRef.current.get(matchedKey);
    if (!entry) return;
    entry.failed = true;
    agySubmissionsRef.current.delete(matchedKey);
    setFailedInterjects((prev) =>
      prev.some((existing) => existing.id === entry.item.id) ? prev : [...prev, entry.item],
    );
    setTurnError('AntiGravity 未确认本次插话，已保留内容，请核对会话记录后再重试。');
  };

  const baseTransport = useMemo<ChatTransport>(() => {
    if (injectedTransport) return injectedTransport;
    if (isNativeAgent && project.rootPath) {
      return createNativeStudioTransport({
        agentId: selectedAgentId,
        projectRoot: project.rootPath,
        sessionIdRef: nativeSessionIdRef,
        steerTurnIdRef,
        selectionRef,
        onSessionBound: (nativeSid) => {
          const localSid = activeLocalSessionIdRef.current;
          if (localSid) {
            storage.setItem(`nativeSession.${selectedAgentId}.${localSid}`, nativeSid);
          }
          setBoundNativeSessionId(nativeSid);
        },
        onSteerFailed: (turnId, submissionId) => {
          handleSteerFailedRef.current(turnId, submissionId);
        },
      });
    }
    return createChatTransport();
  }, [injectedTransport, isNativeAgent, selectedAgentId, project.rootPath, storage]);

  // TAN-11270：每条用户消息发送前先留存基线（快照+截图），本轮完整结束/失败后再收尾本轮改动集。
  const effectiveTransport = useMemo<ChatTransport>(
    () => ({
      async send(prompt, handlers, system, agentId, files) {
        let began = false;
        let succeeded = false;
        try {
          if (onBeforeTurn) await onBeforeTurn(prompt);
          began = true;
          setTurnError('');
          await baseTransport.send(prompt, handlers, system, agentId, files);
          succeeded = !handlers.signal.aborted;
        } catch (cause) {
          if (!began) {
            setTurnError(
              cause instanceof Error ? `保存修改前基线失败，未发送指令：${cause.message}` : '保存修改前基线失败，未发送指令',
            );
          }
          throw cause;
        } finally {
          agySubmissionsRef.current.clear();
          if (began) {
            onTurnCompleted?.(succeeded);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('daex:account-usage-dirty', {
                  detail: { agentId: selectedAgentId, reason: 'turn-complete' },
                }),
              );
            }
          }
        }
      },
    }),
    [baseTransport, onBeforeTurn, onTurnCompleted, selectedAgentId],
  );

  const {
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
  } = useChatDock({
    transport: effectiveTransport,
    storage,
  });

  // 同步当前本地会话与服务端 nativeSessionId 映射（按 agentId + localSid 隔离，防止切智能体后串用原会话 ID）
  activeLocalSessionIdRef.current = state.activeId;
  useEffect(() => {
    const localSid = state.activeId;
    if (!localSid || !isNativeAgent) {
      nativeSessionIdRef.current = null;
      steerTurnIdRef.current = null;
      agySubmissionsRef.current.clear();
      setBoundNativeSessionId(null);
      return;
    }
    const savedNative = storage.getItem(`nativeSession.${selectedAgentId}.${localSid}`);
    nativeSessionIdRef.current = savedNative || null;
    steerTurnIdRef.current = null;
    agySubmissionsRef.current.clear();
    setBoundNativeSessionId(savedNative || null);
  }, [state.activeId, isNativeAgent, storage, selectedAgentId]);

  const syncServerAssistantRef = useRef(syncServerAssistant);
  syncServerAssistantRef.current = syncServerAssistant;

  useEffect(() => {
    if (injectedTransport || !isNativeAgent || !boundNativeSessionId || busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight = false;
    let lastPullAt = 0;

    const isStudioVisible = (): boolean => {
      if (typeof document !== 'undefined' && document.hidden) return false;
      if (typeof document !== 'undefined') {
        const keepalive = document.getElementById('studio-keepalive-host');
        if (keepalive && keepalive.hidden) return false;
      }
      return true;
    };

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void pullServerSession(), delayMs);
    };

    const pullServerSession = async (force = false): Promise<void> => {
      if (cancelled || inflight || !isStudioVisible()) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastPullAt < 1500) return;
      inflight = true;
      lastPullAt = nowMs;
      let nextDelayMs: number | null = null;
      try {
        const snapshot = await api.get<{
          busy?: boolean;
          activeTurn?: unknown;
          messages?: Array<{
            role?: string;
            content?: string;
            attachments?: ChatAttachment[];
            trace?: ChatTraceStep[];
          }>;
        }>(
          `/api/chat/native/${encodeURIComponent(selectedAgentId)}/sessions/${encodeURIComponent(boundNativeSessionId)}`,
          {
            headers: { ...agentTeamHeaders(teamId), 'x-daex-chat-page': 'recent' },
            timeoutMs: 15_000,
            retries: 0,
          },
        );
        if (cancelled || !snapshot) return;
        const stillRunning = Boolean(snapshot.busy || snapshot.activeTurn);
        setServerBusy(stillRunning);
        const serverMsgs = Array.isArray(snapshot.messages) ? snapshot.messages : [];
        const lastAssistant = [...serverMsgs].reverse().find((m) => m.role === 'assistant');
        if (
          lastAssistant &&
          ((typeof lastAssistant.content === 'string' && lastAssistant.content.trim()) ||
            lastAssistant.attachments?.length)
        ) {
          syncServerAssistantRef.current(
            lastAssistant.content ?? '',
            stillRunning,
            activeLocalSessionIdRef.current,
            {
              ...(lastAssistant.attachments?.length ? { attachments: lastAssistant.attachments } : {}),
              ...(lastAssistant.trace?.length ? { trace: lastAssistant.trace } : {}),
            },
          );
        }
        if (stillRunning) {
          nextDelayMs = 2000;
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          nextDelayMs = Math.max(5_000, Math.min(60_000, ((error.retryAfterSec ?? 10) + 1) * 1000));
        }
        /* 服务端会话不存在或暂不可达时静默忽略 */
      } finally {
        inflight = false;
        if (nextDelayMs !== null && !cancelled && isStudioVisible()) {
          scheduleNext(nextDelayMs);
        }
      }
    };

    void pullServerSession(true);
    const onVisible = () => {
      if (!isStudioVisible()) return;
      if (Date.now() - lastPullAt < 3_000) return;
      void pullServerSession();
    };
    globalThis.addEventListener?.('focus', onVisible);
    document.addEventListener?.('visibilitychange', onVisible);
    globalThis.addEventListener?.('daex:studio-route-activated', onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      globalThis.removeEventListener?.('focus', onVisible);
      document.removeEventListener?.('visibilitychange', onVisible);
      globalThis.removeEventListener?.('daex:studio-route-activated', onVisible);
    };
  }, [
    api,
    boundNativeSessionId,
    busy,
    injectedTransport,
    isNativeAgent,
    selectedAgentId,
    teamId,
  ]);

  const effectiveBusy = busy || serverBusy;

  // 实时跟踪思考/输出耗时（秒），在输出区持续展示「正在思考中」状态
  const [thinkingElapsedSec, setThinkingElapsedSec] = useState(0);
  useEffect(() => {
    if (!effectiveBusy) {
      setThinkingElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setThinkingElapsedSec(0);
    const timer = setInterval(() => {
      setThinkingElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [effectiveBusy]);

  // useChatDock 在 activeId 为空时不会自动建会话；确保每个 Studio 项目首次进入即存在可用会话
  useEffect(() => {
    if (state.sessions.length === 0 || !state.activeId) {
      createSession();
    }
  }, [state.sessions.length, state.activeId, createSession]);

  // 消费外部填入的错误修复提示词
  useEffect(() => {
    if (!injectedPrompt?.text) return;
    setDraft((prev) => (prev.trim() ? `${prev}\n${injectedPrompt.text}` : injectedPrompt.text));
    onPromptConsumed?.();
  }, [injectedPrompt, onPromptConsumed]);

  // 复用现有 chat/context.ts 构建并裁剪上下文 Chips（含 studio_element / studio_error）
  const chatContext = useMemo(() => {
    let ctx = collectChatContext({
      route: `studio:${project.slug ?? project.id}`,
      selection: {
        type: 'project',
        id: project.id,
        title: `${project.name} (${project.adapter})`,
        body: `工作区目录：${project.rootPath}；当前预览路由：${currentRoute}`,
      },
      studioElements: attachedElements,
      studioErrors: attachedErrors,
      privacy: { includeBodies: true },
    });
    for (const chipId of removedChips) {
      ctx = removeContextItem(ctx, chipId);
    }
    return trimContext(ctx, 1200);
  }, [
    project.id,
    project.slug,
    project.name,
    project.adapter,
    project.rootPath,
    currentRoute,
    attachedElements,
    attachedErrors,
    removedChips,
  ]);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const session = activeSession(state);

  const handleRemoveChip = (chipId: string): void => {
    if (chipId.startsWith('studio_element:')) {
      const id = chipId.slice('studio_element:'.length);
      if (onRemoveAttachedElement) {
        onRemoveAttachedElement(id);
        return;
      }
    }
    if (chipId.startsWith('studio_error:')) {
      const id = chipId.slice('studio_error:'.length);
      if (onRemoveAttachedError) {
        onRemoveAttachedError(id);
        return;
      }
    }
    setRemovedChips((prev) => [...prev, chipId]);
  };

  const buildSystemPromptForElements = useCallback(
    (extraElements: readonly StudioElementContextItem[] = []) => {
      const mergedElements =
        extraElements.length > 0 ? [...attachedElements, ...extraElements] : attachedElements;
      let ctx = collectChatContext({
        route: `studio:${project.slug ?? project.id}`,
        selection: {
          type: 'project',
          id: project.id,
          title: `${project.name} (${project.adapter})`,
          body: `工作区目录：${project.rootPath}；当前预览路由：${currentRoute}`,
        },
        studioElements: mergedElements,
        studioErrors: attachedErrors,
        privacy: { includeBodies: true },
      });
      for (const chipId of removedChips) {
        ctx = removeContextItem(ctx, chipId);
      }
      const trimmed = trimContext(ctx, 1600);
      const errSummary =
        errorCount > 0 && attachedErrors.length === 0
          ? `\n当前预览存在 ${errorCount} 个错误：\n${diagnostics
              .filter((d) => d.severity === 'error')
              .slice(0, 5)
              .map((d) => `- [${d.source}] ${d.file ? `${d.file}${d.line ? `:${d.line}` : ''} ` : ''}${d.message}`)
              .join('\n')}`
          : '';
      return [
        STUDIO_DEFAULT_EDIT_DIRECTIVE,
        contextToPromptText(trimmed),
        `工作区根目录：${project.rootPath}`,
        `当前预览路由：${currentRoute}${errSummary}`,
      ].join('\n');
    },
    [
      attachedElements,
      attachedErrors,
      currentRoute,
      diagnostics,
      errorCount,
      project.adapter,
      project.id,
      project.name,
      project.rootPath,
      project.slug,
      removedChips,
    ],
  );

  const dispatchImmediateOrSteer = useCallback(
    async (item: StudioDirectDispatch): Promise<void> => {
      const text = item.text.trim();
      const files = item.files ?? [];
      if (!text && files.length === 0) return;
      const systemPrompt = buildSystemPromptForElements(item.elements ?? []);

      if (!busy) {
        send(text, {
          system: systemPrompt,
          ...(selectedAgentId !== 'gateway' ? { agentId: selectedAgentId } : {}),
          ...(files.length ? { files } : {}),
        });
        onClearAttachedContext?.();
        toast(`已发送${item.label ? `「${item.label}」` : ''}到${paneLabel || '当前会话'}`, 'info');
        return;
      }

      // 忙碌时优先尝试原生实时插话（/api/chat/native/:agentId/sessions/:id/steer）
      if (isNativeAgent && steerTurnIdRef.current && nativeSessionIdRef.current) {
        const submissionId = isAgy ? createSubmissionUuid() : undefined;
        const submissionEntry = submissionId ? { item, failed: false } : undefined;
        if (submissionId && submissionEntry) {
          agySubmissionsRef.current.set(submissionId, submissionEntry);
        }
        setSteeringNow(true);
        setTurnError('');
        try {
          const token = defaultToken();
          const uploads = files.length
            ? await Promise.all(files.map((file) => encodeChatFile(file, allowLocalVideo)))
            : [];
          const effectiveText = text || '请读取我附上的文件或图片。';
          const composedSteer = `[Studio 插话上下文]\n${systemPrompt}\n\n[用户插话需求]\n${effectiveText}`;
          const timeoutSignal =
            typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(files.length ? 90_000 : 30_000)
              : undefined;
          const res = await fetchWithSession(
            `/api/chat/native/${encodeURIComponent(selectedAgentId)}/sessions/${encodeURIComponent(nativeSessionIdRef.current)}/steer`,
            {
              method: 'POST',
              ...(timeoutSignal ? { signal: timeoutSignal } : {}),
              headers: {
                'content-type': 'application/json',
                ...(token ? { 'x-daex-token': token } : {}),
                ...agentTeamHeaders(teamId),
              },
              body: JSON.stringify({
                ...(submissionId ? { submissionId } : {}),
                turnId: steerTurnIdRef.current,
                text: composedSteer,
                attachments: uploads,
              }),
            },
          );
          // 极快的 steerFailed SSE 可能早于 HTTP 响应到达
          if (submissionEntry?.failed) {
            return;
          }
          if (!res.ok) {
            throw await normalizeResponseError(res);
          }
          const payload = (await res.json().catch(() => ({}))) as {
            accepted?: boolean;
            submitted?: boolean;
            messageId?: string;
            items?: ChatAttachment[];
          };
          if (!payload.submitted && submissionId) {
            agySubmissionsRef.current.delete(submissionId);
          }
          const isSubmitted =
            Boolean(submissionId) &&
            payload.submitted === true &&
            payload.messageId === submissionId;
          if (payload.accepted === true || isSubmitted) {
            appendInterjectMessage(effectiveText, payload.items);
            onClearAttachedContext?.();
            toast(`已直接插话发送到${paneLabel || '当前焦点会话'}`, 'info');
            return;
          }
          if (payload.accepted === false) {
            setPendingDispatches((prev) => [...prev, item]);
            onClearAttachedContext?.();
            toast(
              `${paneLabel || '当前会话'}当前回合无法实时插话，已加入待插话队列，本轮结束后自动发送`,
              'info',
            );
            return;
          }
          throw new Error('未收到插话回执');
        } catch (cause) {
          if (submissionId) {
            agySubmissionsRef.current.delete(submissionId);
          }
          // 超时或回执丢失时可能已经送达底层，禁止自动重发，改为保留内容供用户核对后重试
          const detail =
            cause instanceof Error && cause.message.trim()
              ? cause.message.trim()
              : '网络或服务异常';
          setFailedInterjects((prev) =>
            prev.some((existing) => existing.id === item.id) ? prev : [...prev, item],
          );
          setTurnError(`插话未确认：${detail}。已保留内容，请核对后重试或放回输入框。`);
          return;
        } finally {
          setSteeringNow(false);
        }
      }

      // 当前执行器不支持实时插话：进入高优自动插话队列，本轮结束立刻自动发送
      setPendingDispatches((prev) => [...prev, item]);
      onClearAttachedContext?.();
      toast(`${paneLabel || '当前会话'}执行中，已加入插话队列，本轮结束后将自动发送`, 'info');
    },
    [
      allowLocalVideo,
      appendInterjectMessage,
      buildSystemPromptForElements,
      busy,
      isAgy,
      isNativeAgent,
      onClearAttachedContext,
      paneLabel,
      selectedAgentId,
      send,
      teamId,
    ],
  );

  // 消费来自批注队列的一键直发/插话指令（按 id 去重）
  const handledDispatchIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!directDispatch || handledDispatchIdRef.current === directDispatch.id) return;
    handledDispatchIdRef.current = directDispatch.id;
    onDirectDispatchConsumed?.();
    void dispatchImmediateOrSteer(directDispatch);
  }, [directDispatch, dispatchImmediateOrSteer, onDirectDispatchConsumed]);

  // 当前回复结束后，自动依次发送待插话队列中的指令
  useEffect(() => {
    if (busy || pendingDispatches.length === 0) return;
    const [next, ...rest] = pendingDispatches;
    if (!next) return;
    setPendingDispatches(rest);
    const systemPrompt = buildSystemPromptForElements(next.elements ?? []);
    send(next.text.trim(), {
      system: systemPrompt,
      ...(selectedAgentId !== 'gateway' ? { agentId: selectedAgentId } : {}),
      ...(next.files?.length ? { files: next.files } : {}),
    });
    onClearAttachedContext?.();
  }, [
    buildSystemPromptForElements,
    busy,
    onClearAttachedContext,
    pendingDispatches,
    selectedAgentId,
    send,
  ]);

  const handleSubmit = (): void => {
    const text = draft.trim();
    const files = [...attachments.files];
    const elements = [...attachedElements];
    if (!text && files.length === 0) return;
    setDraft('');
    if (files.length) attachments.reset();
    onClearAttachedContext?.();
    if (busy) {
      void dispatchImmediateOrSteer({
        id: Date.now(),
        text,
        ...(files.length ? { files } : {}),
        ...(elements.length ? { elements } : {}),
        interject: true,
      });
      return;
    }
    const systemPrompt = buildSystemPromptForElements();
    send(text, {
      system: systemPrompt,
      ...(selectedAgentId !== 'gateway' ? { agentId: selectedAgentId } : {}),
      ...(files.length ? { files } : {}),
    });
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (hasTransferredFiles(event.dataTransfer)) {
      event.preventDefault();
      setDraggingFiles(true);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (hasTransferredFiles(event.dataTransfer)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      if (!draggingFiles) setDraggingFiles(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDraggingFiles(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDraggingFiles(false);
    const files = transferredChatFiles(event.dataTransfer);
    if (!files.length) return;
    event.preventDefault();
    acceptFilesRef.current(files);
  };

  const currentSessionTitle = session?.title?.trim() || '新会话';

  const startRenameTitle = (): void => {
    if (!session) return;
    setTitleDraft(currentSessionTitle);
    setEditingTitle(true);
  };

  const commitRenameTitle = (): void => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (session && trimmed && trimmed !== currentSessionTitle) {
      renameSession(session.id, trimmed);
    }
  };

  const renderModelOptions = () => {
    const hasGroups = models.some((m) => Boolean(m.group));
    if (!hasGroups) {
      return models.map(({ id, label }) => (
        <option key={id} value={id}>
          {label}
        </option>
      ));
    }
    const grouped = new Map<string, typeof models>();
    const ungrouped: typeof models = [];
    for (const model of models) {
      if (model.group) {
        const list = grouped.get(model.group) ?? [];
        list.push(model);
        grouped.set(model.group, list);
      } else {
        ungrouped.push(model);
      }
    }
    return (
      <>
        {ungrouped.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
        {[...grouped.entries()].map(([group, list]) => (
          <optgroup key={group} label={group}>
            {list.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </optgroup>
        ))}
      </>
    );
  };

  return (
    <div
      className={`st-chat${isDualMode ? ' is-dual' : ''}${isDualMode && isFocused ? ' is-focused' : ''}${draggingFiles ? ' is-dragging' : ''}`}
      data-testid={slotKey === 'primary' ? 'studio-chat-panel' : `studio-chat-panel-${slotKey}`}
      data-focused={String(isFocused)}
      onMouseDown={() => onFocus?.()}
      onFocusCapture={() => onFocus?.()}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="st-chat__head">
        <div className="st-chat__head-row">
          <div className="st-chat__head-left">
            {editingTitle ? (
              <input
                type="text"
                className="st-chat__title-input"
                data-testid="studio-chat-title-input"
                aria-label="修改会话名称"
                value={titleDraft}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitRenameTitle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRenameTitle();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditingTitle(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="st-chat__title-btn"
                data-testid="studio-chat-title-btn"
                title="点击修改会话名称"
                onClick={(e) => {
                  e.stopPropagation();
                  startRenameTitle();
                }}
              >
                <strong className="st-chat__title">{currentSessionTitle}</strong>
              </button>
            )}
            {isDualMode && (
              isFocused ? (
                <span
                  className="st-chat__focus-badge is-active"
                  data-testid="studio-chat-focus-badge"
                >
                  <i className="st-focus-dot" aria-hidden="true" />
                  当前焦点
                </span>
              ) : (
                <button
                  type="button"
                  className="st-chat__focus-badge"
                  data-testid={`studio-chat-set-focus-${slotKey}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocus?.();
                  }}
                >
                  设为焦点
                </button>
              )
            )}
            <button
              type="button"
              className={`st-chat__sessions-btn${showSessions ? ' is-open' : ''}`}
              data-testid="studio-chat-sessions-toggle"
              aria-expanded={showSessions}
              title="查看或切换历史会话"
              onClick={() => setShowSessions((v) => !v)}
            >
              <span>会话</span>
              <span className="st-chat__sessions-count">{state.sessions.length}</span>
            </button>
          </div>
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs st-chat__new-btn"
            data-testid="studio-chat-new-session"
            title="新建工作台对话"
            onClick={() => {
              nativeSessionIdRef.current = null;
              setBoundNativeSessionId(null);
              setServerBusy(false);
              setEditingTitle(false);
              createSession();
            }}
          >
            + 新对话
          </button>
        </div>

        <div className="st-chat__head-row st-chat__head-row--sub">
          <select
            className="st-select st-select--xs st-chat__agent-select"
            aria-label="选择执行智能体"
            data-testid="studio-chat-agent-select"
            value={selectedAgentId}
            onChange={(e) => handleSelectAgent(e.target.value)}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
            <option value="gateway">模型网关直连</option>
          </select>
          {isNativeAgent && (
            <div className="st-chat__account-slot" data-testid="studio-chat-account-slot">
              <ChatAccountBadge
                key={`${selectedAgentId}:${accountScope ?? 'legacy'}`}
                accounts={accounts}
                agentId={selectedAgentId}
                selectedProfileId={selectedAccountProfileId}
                managedLogin={managedLogin}
                disabled={busy}
                onSelectProfile={(profileId) => {
                  setAccountProfileChoice(profileId);
                  storage.setItem(`agent.${selectedAgentId}.accountProfileId`, profileId);
                }}
              />
            </div>
          )}
        </div>
      </header>

      {showSessions && (
        <div className="st-chat__sessions" data-testid="studio-chat-session-drawer">
          {state.sessions.length === 0 ? (
            <p className="st-muted-xs">暂无历史会话，发送第一条消息即可自动创建。</p>
          ) : (
            <ul className="st-chat__session-list">
              {state.sessions.map((item) => (
                <li
                  key={item.id}
                  className={item.id === state.activeId ? 'is-active' : ''}
                >
                  <button
                    type="button"
                    className="st-chat__session-btn"
                    onClick={() => {
                      selectSession(item.id);
                      setShowSessions(false);
                    }}
                  >
                    {item.title}
                  </button>
                  <button
                    type="button"
                    className="st-chat__session-del"
                    aria-label="删除会话"
                    onClick={() => deleteSession(item.id)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 复用现有 MessageList 组件，并在生成期间于输出区持续展示「正在思考中」状态 */}
      <div className="st-chat__messages">
        {!session || session.messages.length === 0 ? (
          <div className="st-chat__welcome" data-testid="studio-chat-empty" />
        ) : (
          <MessageList
            messages={session.messages}
            onRetry={retry}
            scrollKey={`studio.${project.id}.${session.id}`}
            splitMode="2"
          />
        )}

        {effectiveBusy && (() => {
          const activeMsg = [...(session?.messages ?? [])]
            .reverse()
            .find((m) => m.role === 'assistant');
          const runningStep = [...(activeMsg?.trace ?? [])].reverse().find((s) => s.status === 'running');
          const statusDetail =
            runningStep?.kind === 'tool' && runningStep.label
              ? `正在${runningStep.label}`
              : activeMsg?.content
                ? '正在思考并持续输出中'
                : '正在思考中';
          return (
            <div
              className="st-chat__thinking"
              role="status"
              aria-live="polite"
              data-testid="studio-chat-thinking"
            >
              <span className="st-chat__thinking-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="st-chat__thinking-text">{statusDetail}</span>
              {thinkingElapsedSec > 0 && (
                <span className="st-chat__thinking-elapsed mono">{thinkingElapsedSec}s</span>
              )}
            </div>
          );
        })()}
      </div>

      {/* 底部输入框与上下文 Chips（仅在点选元素或存在报错时展示，不显示默认项目 ID 与路由标签） */}
      <footer className="st-chat__composer">
        {(() => {
          const visibleChips = contextChips(chatContext).filter((chip) => chip.kind !== 'selection');
          if (visibleChips.length === 0 && errorCount === 0) return null;
          return (
            <div className="st-chat__chips" data-testid="studio-chat-context-chips">
              {visibleChips.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`st-ctx-chip${chip.kind === 'studio_element' ? ' st-ctx-chip--element' : ''}${chip.kind === 'studio_error' ? ' st-ctx-chip--err' : ''}`}
                  data-testid={`studio-ctx-chip-${chip.kind}`}
                  data-chip-id={chip.id}
                  title="点击移除该上下文"
                  onClick={() => handleRemoveChip(chip.id)}
                >
                  {chip.kind === 'studio_element' && (
                    <StudioMousePointerIcon size={12} className="st-ctx-chip__icon" />
                  )}
                  {chip.thumbnailUrl && (
                    <img
                      src={chip.thumbnailUrl}
                      alt=""
                      className="st-ctx-chip__thumb"
                      data-testid="studio-ctx-chip-thumb"
                    />
                  )}
                  <span>{chip.label} ×</span>
                </button>
              ))}
              {errorCount > 0 && (
                <span className="st-ctx-chip st-ctx-chip--err">
                  实时报错 {errorCount}
                </span>
              )}
            </div>
          );
        })()}

        {steeringNow && (
          <div className="st-chat__pending-steer" data-testid="studio-chat-steering" role="status">
            <span>正在实时插话发送到当前会话…</span>
          </div>
        )}

        {pendingDispatches.length > 0 && (
          <div className="st-chat__pending-steer" data-testid="studio-chat-pending-steer" role="status">
            <span>
              待插话 ({pendingDispatches.length}) · 当前回复结束后自动发送
              {pendingDispatches[0]?.text
                ? `：${pendingDispatches[0].text.slice(0, 32)}${pendingDispatches[0].text.length > 32 ? '…' : ''}`
                : ''}
            </span>
            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              onClick={() => setPendingDispatches([])}
            >
              清空
            </button>
          </div>
        )}

        {failedInterjects.length > 0 && (
          <div className="st-chat__turn-error" data-testid="studio-chat-failed-interject" role="alert">
            {failedInterjects.map((item) => (
              <div
                key={item.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  未确认插话：{item.text ? `${item.text.slice(0, 36)}${item.text.length > 36 ? '…' : ''}` : '附件消息'}
                </span>
                <span style={{ display: 'inline-flex', gap: 4, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    data-testid="studio-chat-failed-restore"
                    onClick={() => {
                      setDraft((prev) => (prev.trim() ? `${prev}\n${item.text}` : item.text));
                      setFailedInterjects((prev) => prev.filter((x) => x.id !== item.id));
                    }}
                  >
                    放回输入框
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    data-testid="studio-chat-failed-retry"
                    onClick={() => {
                      setFailedInterjects((prev) => prev.filter((x) => x.id !== item.id));
                      setTurnError('');
                      void dispatchImmediateOrSteer(item);
                    }}
                  >
                    重试发送
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    data-testid="studio-chat-failed-dismiss"
                    onClick={() => {
                      setFailedInterjects((prev) => prev.filter((x) => x.id !== item.id));
                    }}
                  >
                    忽略
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}

        {(turnError || attachments.error) && (
          <div className="st-chat__turn-error" role="alert" data-testid="studio-turn-error">
            {attachments.error || turnError}
          </div>
        )}

        {attachments.files.length > 0 && (
          <ul className="chat-attachment-drafts st-chat__attachment-drafts" aria-label="待发送附件" data-testid="studio-chat-attachment-drafts">
            {attachments.files.map((file, index) => (
              <DraftAttachmentItem
                key={`${file.name}-${file.size}-${index}`}
                file={file}
                onRemove={() => attachments.remove(index)}
              />
            ))}
          </ul>
        )}

        <div className="st-chat__input-wrap">
          <textarea
            className="st-chat__textarea"
            data-testid="studio-chat-input"
            rows={3}
            value={draft}
            aria-label="输入 AI 开发指令"
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(event) => {
              const files = transferredChatFiles(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              acceptFilesRef.current(files);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSubmit();
              }
            }}
          />

          {/* 模型 / 档位 / 权限 控制条 + 附件 + 发送按钮（与「会话」页一致） */}
          <div className="st-chat__send-bar">
            <div className="st-chat__controls" data-testid="studio-chat-controls">
              {isNativeAgent ? (
                <>
                  <label className="st-chat__ctrl-field" title="选择执行模型">
                    <span className="st-chat__ctrl-label">模型</span>
                    <select
                      key={`model:${selectedAgentId}:${inheritedModelId}:${models.length}:${loadingSettings ? 'loading' : 'ready'}`}
                      className="st-select st-select--xs st-chat__ctrl-select"
                      aria-label="选择模型"
                      data-testid="studio-chat-model-select"
                      value={effectiveModelValue}
                      disabled={busy || updatingModel || (loadingSettings && models.length === 0)}
                      onChange={(e) => void handleChooseModel(e.target.value)}
                    >
                      <option value="">
                        {loadingSettings && models.length === 0
                          ? '加载模型…'
                          : managesModel
                            ? '沿用 WorkBuddy 默认模型'
                            : inheritedModelId
                              ? `${formatModelLabel(inheritedModelId, models.find((m) => m.id === inheritedModelId)?.label)}（默认）`
                              : '默认模型'}
                      </option>
                      {renderModelOptions()}
                    </select>
                  </label>

                  <label className="st-chat__ctrl-field" title="选择推理档位">
                    <span className="st-chat__ctrl-label">档位</span>
                    <select
                      key={`effort:${selectedAgentId}:${effectiveModelValue || inheritedModelId}:${defaultEffortLabel}:${availableEfforts.length}`}
                      className="st-select st-select--xs st-chat__ctrl-select st-chat__ctrl-select--sm"
                      aria-label="选择推理档位"
                      data-testid="studio-chat-effort-select"
                      value={effectiveEffort}
                      disabled={busy || updatingModel || availableEfforts.length === 0}
                      onChange={(e) => {
                        const nextEffort = e.target.value;
                        setEffortChoice(nextEffort);
                        storage.setItem(`agent.${selectedAgentId}.effort`, nextEffort);
                      }}
                    >
                      <option value="">{loadingSettings && availableEfforts.length === 0 ? '加载中…' : defaultEffortLabel}</option>
                      {availableEfforts.map((opt) => (
                        <option key={opt.id} value={opt.id} title={opt.description}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  {permissionModes.length > 0 && (
                    <label className="st-chat__ctrl-field" title="控制本轮文件访问权限">
                      <span className="st-chat__ctrl-label">权限</span>
                      <select
                        className="st-select st-select--xs st-chat__ctrl-select st-chat__ctrl-select--sm"
                        aria-label="选择权限"
                        data-testid="studio-chat-permission-select"
                        value={effectivePermission ?? ''}
                        disabled={busy}
                        onChange={(e) => {
                          const nextPerm = e.target.value;
                          setPermissionChoice(nextPerm);
                          storage.setItem(`agent.${selectedAgentId}.permission`, nextPerm);
                        }}
                      >
                        <option value="">默认权限</option>
                        {permissionModes.map((mode) => (
                          <option key={mode} value={mode}>
                            {PERMISSION_LABELS[mode]}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              ) : (
                <span className="st-muted-xs mono" title={project.rootPath}>
                  {project.adapter}
                </span>
              )}
            </div>

            <div className="st-chat__send-actions">
              {attachments.picker}
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs st-chat__add-file"
                data-testid="studio-chat-add-file"
                disabled={!isNativeAgent && !injectedTransport}
                title="添加图片或文件（也支持直接粘贴或拖拽）"
                onClick={attachments.open}
              >
                添加附件
              </button>

              {busy ? (
                <>
                  {(draft.trim() || attachments.files.length > 0) && (
                    <button
                      type="button"
                      className="st-btn st-btn--primary st-btn--sm"
                      data-testid="studio-chat-interject"
                      onClick={handleSubmit}
                    >
                      插话发送
                    </button>
                  )}
                  <button
                    type="button"
                    className="st-btn st-btn--secondary st-btn--sm"
                    data-testid="studio-chat-stop"
                    onClick={stop}
                  >
                    停止
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="st-btn st-btn--primary st-btn--sm"
                  data-testid="studio-chat-send"
                  disabled={!draft.trim() && attachments.files.length === 0}
                  onClick={handleSubmit}
                >
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
