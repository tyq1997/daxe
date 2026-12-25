import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { toast, type ApiClient } from '../../lib/api.ts';
import { copyToClipboard } from '../../lib/clipboard.ts';
import {
  buildAutoConnectAgentsPrompt,
  type ConnectPromptAgentHint,
} from '../agents/ConnectPromptModal.tsx';
import {
  WORKBUDDY_CLI_PATH,
  WorkBuddyAuthModal,
  workBuddyNeedsWebAuth,
  type WorkBuddyCliStatus,
} from '../agents/WorkBuddyAuthModal.tsx';

interface RegisteredAgentRow {
  name?: string;
  platformId?: string | null;
  adapterType?: string | null;
  enabled?: boolean;
}

function resolveDaxeOrigin(): string {
  const desktopBase = (globalThis as { __daexDesktop?: { baseUrl?: string } }).__daexDesktop?.baseUrl;
  if (typeof desktopBase === 'string' && desktopBase.trim()) {
    return desktopBase.trim().replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin.replace(/\/+$/, '');
  }
  return 'http://127.0.0.1:5181';
}

export interface AgentPromptStepProps {
  client: ApiClient;
  teamId?: string | null;
}

/**
 * 首次登录引导第 2 步：一键复制「接入本机全部智能体」提示词并发送给任意 Harness。
 */
export function AgentPromptStep({ client, teamId }: AgentPromptStepProps): JSX.Element {
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [existingAgents, setExistingAgents] = useState<ConnectPromptAgentHint[]>([]);
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const [workBuddyStatus, setWorkBuddyStatus] = useState<WorkBuddyCliStatus | null>(null);
  const [workBuddyModalOpen, setWorkBuddyModalOpen] = useState(false);
  const [workBuddyAuthorized, setWorkBuddyAuthorized] = useState(false);

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = setTimeout(() => setCopyState('idle'), 3_000);
    return () => clearTimeout(timer);
  }, [copyState]);

  useEffect(() => {
    let cancelled = false;
    // 静默探测本机是否安装了待授权的 WorkBuddy；未安装或已登录时完全不展示，保持 2 步极简体验。
    void client
      .get<WorkBuddyCliStatus>(WORKBUDDY_CLI_PATH, { retries: 0, timeoutMs: 15_000 })
      .then((res) => {
        if (!cancelled && res && typeof res.state === 'string') {
          setWorkBuddyStatus(res);
        }
      })
      .catch(() => {
        // 非桌面端或未就绪时静默忽略。
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    void client
      .get<{ items?: RegisteredAgentRow[] }>('/api/agents', {
        query: teamId ? { teamId } : undefined,
      })
      .then((res) => {
        if (cancelled) return;
        const hints = (res.items ?? [])
          .filter((item): item is RegisteredAgentRow & { name: string } => typeof item.name === 'string' && item.name.trim().length > 0)
          .map((item) => ({
            name: item.name,
            platform: item.platformId || item.adapterType || 'unknown',
            status: item.enabled === false ? '已停用' : '已登记',
          }));
        setExistingAgents(hints);
      })
      .catch(() => {
        // 读取已登记列表失败不影响生成和复制提示词。
      });
    return () => {
      cancelled = true;
    };
  }, [client, teamId]);

  const prompt = useMemo(
    () =>
      buildAutoConnectAgentsPrompt({
        origin: resolveDaxeOrigin(),
        teamId: teamId || null,
        existingAgents,
      }),
    [teamId, existingAgents],
  );

  const handleCopy = async (): Promise<void> => {
    if (copyState === 'copying') return;
    setCopyState('copying');
    const copied = await copyToClipboard(prompt, fieldRef.current);
    setCopyState(copied ? 'copied' : 'failed');
    if (copied) {
      toast('已复制接入提示词，请粘贴到任意智能体中发送', 'info');
      return;
    }
    const target = fieldRef.current;
    if (target) {
      target.focus({ preventScroll: true });
      target.select();
      target.setSelectionRange(0, target.value.length);
    }
  };

  return (
    <div className="wizard-step wizard-step--agent-prompt" data-testid="step-agent-prompt">
      <div className="wizard-prompt__toolbar">
        <span className="wizard-prompt__label">本机全部智能体一键接入提示词</span>
        <button
          type="button"
          className="wizard-button is-primary wizard-prompt__copy"
          data-testid="onboarding-copy-prompt"
          disabled={copyState === 'copying'}
          onClick={() => void handleCopy()}
        >
          {copyState === 'copied' ? '已复制提示词 ✓' : copyState === 'copying' ? '复制中…' : '一键复制提示词'}
        </button>
      </div>
      <textarea
        ref={fieldRef}
        readOnly
        rows={10}
        className="wizard-prompt__textarea"
        data-testid="onboarding-prompt-text"
        aria-label="接入本机全部智能体提示词"
        value={prompt}
        onFocus={(event) => event.currentTarget.select()}
      />
      <p
        className={copyState === 'failed' ? 'wizard-error' : 'wizard-field__hint'}
        role="status"
        data-testid="onboarding-copy-status"
      >
        {copyState === 'copied'
          ? '已复制到剪贴板！请粘贴到任意 Harness / 智能体中发送，然后点击下方「我已发送提示词」结束引导。'
          : copyState === 'failed'
            ? '自动复制未成功，已为你全选上方提示词，请直接按 Ctrl+C（或 ⌘C）复制。'
            : '发送提示词后即可点击下方「我已发送提示词」完成引导；后续智能体接入成功时，右下角会自动弹出提示。'}
      </p>
      {workBuddyNeedsWebAuth(workBuddyStatus?.state) && !workBuddyAuthorized && (
        <div className="wizard-workbuddy-callout" data-testid="onboarding-workbuddy-callout">
          <span className="wizard-workbuddy-callout__text">
            检测到本机已安装 WorkBuddy（待网页授权），点此 30 秒完成登录。
          </span>
          <button
            type="button"
            className="wizard-button wizard-workbuddy-callout__btn"
            data-testid="onboarding-workbuddy-auth-btn"
            onClick={() => setWorkBuddyModalOpen(true)}
          >
            立即授权
          </button>
        </div>
      )}
      {workBuddyAuthorized && (
        <p className="wizard-workbuddy-done" role="status" data-testid="onboarding-workbuddy-done">
          WorkBuddy 已完成网页授权 ✓
        </p>
      )}
      <WorkBuddyAuthModal
        open={workBuddyModalOpen}
        client={client}
        initialStatus={workBuddyStatus}
        onClose={() => setWorkBuddyModalOpen(false)}
        onAuthorized={() => {
          setWorkBuddyAuthorized(true);
          setWorkBuddyStatus({ state: 'signed-in' });
        }}
      />
    </div>
  );
}
