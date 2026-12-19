import { createElement, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { createApiClient } from '../../lib/api.ts';
import { OnboardingWizard } from './OnboardingWizard.ts';
import { loadOnboardingState, shouldAutoOpen, type OnboardingStorage } from './steps.ts';
import { WorkspaceStep, WORKSPACE_STORAGE_KEY } from './WizardStepForms.ts';
import { AgentStep } from './AgentStep.tsx';
import { TEAM_CHANGED_EVENT } from '../teams/team-context.ts';

/**
 * TAN-10083：引导完成时若 token 尚未落到页面 origin（preload 在 about:blank 写入），
 * 主动向桌面桥要一次会话并写回 localStorage，再重试请求。
 */
export async function ensureDesktopToken(storage: { setItem(key: string, value: string): void } | null): Promise<boolean> {
  const bridge = (globalThis as {
    daexDesktop?: { getSession?: () => Promise<{ token?: string }> };
    __daexDesktop?: { token?: string };
  }).daexDesktop;
  let token = (globalThis as { __daexDesktop?: { token?: string } }).__daexDesktop?.token ?? '';
  if (!token && bridge?.getSession) {
    try {
      token = (await bridge.getSession())?.token ?? '';
    } catch {
      token = '';
    }
  }
  if (!token.trim()) return false;
  try {
    storage?.setItem('daex.token', token.trim());
  } catch {
    return false;
  }
  return true;
}

type ApiClient = ReturnType<typeof createApiClient>;

export interface MountOnboardingOptions {
  /** 强制打开（路由 /#/onboarding）。 */
  force?: boolean;
  autoOpen?: boolean;
  team?: () => { id: string; name: string } | undefined;
  teams?: () => readonly { id: string; name: string }[];
  createTeam?: () => void;
  storage?: OnboardingStorage;
  /** 认证 API client（缺省 createApiClient：读取 localStorage daex.token 注入）。 */
  client?: ApiClient;
  /** 项目数量探测（缺省请求 /api/projects）。 */
  fetchProjectCount?: () => Promise<number>;
  /** 关闭向导（默认仅隐藏）。 */
  onClose?: () => void;
}

export interface MountedOnboarding {
  unmount(): void;
  /** 打开向导（含示例数据按钮逻辑）。 */
  open(): void;
}

function localStore(): OnboardingStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function subscribeToTeam(change: () => void) {
  window.addEventListener(TEAM_CHANGED_EVENT, change);
  return () => window.removeEventListener(TEAM_CHANGED_EVENT, change);
}

function projectCountOf(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown[] }).items)) {
    return ((data as { items: unknown[] }).items).length;
  }
  return 0;
}

async function defaultProjectCount(client: ApiClient): Promise<number> {
  try {
    return projectCountOf(await client.get<unknown>('/api/projects'));
  } catch {
    return 0;
  }
}

/**
 * 挂载首次启动引导：全新数据目录（没有项目且没完成/跳过）时自动打开。
 * 所有请求走认证 client（x-daex-token），reset 失败有可读提示。
 */
export function mountOnboarding(host: HTMLElement, options: MountOnboardingOptions = {}): MountedOnboarding {
  const storage = options.storage ?? localStore();
  const client = options.client ?? createApiClient();
  let openFn: () => void = () => undefined;

  function Root(): ReturnType<typeof createElement> {
    const commitWorkspace = useRef<(() => Promise<void>) | null>(null);
    const teamId = useSyncExternalStore(subscribeToTeam, () => options.team?.()?.id ?? '');
    const [open, setOpen] = useState(Boolean(options.force));
    const [emptyVisible, setEmptyVisible] = useState(false);

    openFn = () => setOpen(true);

    useEffect(() => {
      if (options.force || options.autoOpen === false) return;
      let cancelled = false;
      void (async () => {
        const state = loadOnboardingState(storage);
        const count = await (options.fetchProjectCount ?? (() => defaultProjectCount(client)))();
        if (cancelled) return;
        setOpen(shouldAutoOpen(state, count));
        setEmptyVisible(count === 0);
      })();
      return () => {
        cancelled = true;
      };
    }, []);

    const close = () => {
      setOpen(false);
      options.onClose?.();
    };

    if (open) {
      const currentTeam = options.team?.();
      return createElement(OnboardingWizard, {
        hasTeam: Boolean(teamId),
        ...(storage ? { storage } : {}),
        onClose: close,
        // 引导只做配置，不再自动创建示例 issue/Agent（TAN-10086）。
        // 需要演示数据时用空状态的「重置演示数据」或显式调用 /api/demo/seed。
        onFinish: () => commitWorkspace.current?.(),
        renderAgent: (navigation) => createElement(AgentStep, { key: teamId, client, teamId, navigation,
          teams: options.teams?.() ?? (currentTeam ? [currentTeam] : []) }),
        renderStep: (stepId: string) => {
          if (stepId === 'team') {
            return teamId
              ? createElement('p', { className: 'workflow-notice', role: 'status' }, `当前团队：${options.team?.()?.name}`)
              : createElement('button', { type: 'button', className: 'wizard-button', onClick: options.createTeam }, '创建团队');
          }
          if (stepId === 'workspace') {
            let initial = '';
            try {
              initial = (storage ?? localStore())?.getItem(WORKSPACE_STORAGE_KEY) ?? '';
            } catch {
              initial = '';
            }
            return createElement(WorkspaceStep, { initial, client, loadInitial: true, commitRef: commitWorkspace });
          }
          return null;
        },
      });
    }

    if (emptyVisible) {
      // 空状态模块已移除；保留隐藏占位，避免旧逻辑把空态覆盖到其他页面。
      return createElement('div', { className: 'onboarding-root', hidden: true });
    }
    return createElement('div', { className: 'onboarding-root', hidden: true });
  }

  const root = createRoot(host);
  root.render(createElement(Root));

  return {
    unmount() {
      root.unmount();
    },
    open: () => openFn(),
  };
}
