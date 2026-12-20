import { useCallback, useEffect, useRef, useState } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from './team-auth.ts';
import type { AgentStatusItem } from '../../hooks/use-agent-status.ts';
import type { AgentRecord } from './types.ts';
import {
  isRemoteBridgePlatform,
  isRemoteLoginPlatform,
  type RemoteBridgePlatform,
  type RemoteLoginPlatform,
} from './remote-platforms.ts';

/**
 * TAN-11237：统一远端登录控制面（GET/POST /api/agents/:id/remote-login）的前端类型。
 * 旧 /remote-workbuddy-login 服务端入口仅保留兼容，前端统一走这里。
 */
export type RemoteLoginAuthState = 'missing' | 'installing' | 'signed-out' | 'signed-in' | 'unknown';

export interface RemoteLoginView {
  platform?: RemoteLoginPlatform;
  status: 'idle' | 'pending' | 'signed-in' | 'failed' | 'expired';
  authUrl: string | null;
  authState: RemoteLoginAuthState;
  authError: string | null;
  modelCount: number;
  models: string[];
  currentModel: string | null;
  updatedAt: string | null;
  /** TAN-11237：Codex 设备码登录展示。 */
  userCode?: string | null;
  /** TAN-11237：Antigravity 引导文案。 */
  guidance?: string | null;
  reusedDesktopLogin?: boolean;
  loginCommand?: string | null;
  expiresAt?: string | null;
}

/**
 * 客户端二次白名单校验（服务端已校验一次，桥接端再校验一次）。
 * URL 传入浏览器前必须再通过这里，避免近似域名、错误路径或带凭据地址被打开。
 */
export function isTrustedRemoteLoginUrl(
  platform: RemoteLoginPlatform,
  raw: string | null | undefined,
): raw is string {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    if (url.port && url.port !== '443') return false;
    if (platform === 'workbuddy') {
      return url.origin === 'https://copilot.tencent.com' && url.pathname === '/login';
    }
    if (platform === 'codex') {
      return ['auth.openai.com', 'chatgpt.com'].includes(url.hostname.toLowerCase());
    }
    if (platform === 'antigravity') {
      return url.hostname.toLowerCase() === 'accounts.google.com';
    }
    // TAN-11244：Trae 远端登录只在远端终端执行 `traecli login`，任何浏览器登录地址都不放行。
    if (platform === 'trae') return false;
    return false;
  } catch {
    return false;
  }
}

/** 在系统浏览器打开已通过白名单校验的远端登录地址。 */
export function openRemoteLoginAuthUrl(platform: RemoteLoginPlatform, raw: string): boolean {
  if (!isTrustedRemoteLoginUrl(platform, raw)) return false;
  const url = raw.trim();
  const desktop = typeof window !== 'undefined'
    ? (window as unknown as {
      daexDesktop?: { openExternal?: (url: string) => Promise<boolean> };
    }).daexDesktop
    : undefined;
  if (desktop?.openExternal) {
    try {
      void desktop.openExternal(url).catch(() => undefined);
      return true;
    } catch {
      // 桌面桥不可用时回退到浏览器 window.open。
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 读取 agent 的远端桥接平台（字段缺失时回退到 adapterConfig/platformConfig）。 */
export function remotePlatformOfAgent(
  agent: Pick<AgentRecord, 'remotePlatform' | 'adapterConfig' | 'platformConfig'>,
): RemoteBridgePlatform | null {
  if (isRemoteBridgePlatform(agent.remotePlatform)) return agent.remotePlatform;
  for (const raw of [agent.adapterConfig, agent.platformConfig]) {
    const value = (raw as Record<string, unknown> | undefined)?.['remotePlatform'];
    if (isRemoteBridgePlatform(value)) return value;
  }
  return null;
}

/**
 * 卡片提示条件：远端桥接已在线但平台 CLI 未登录/登录过期。
 * 优先使用服务端健康矩阵的 authenticated 维度，缺失时回退到 agent.health/detail。
 */
export function remoteLoginNeeds(
  agent: AgentRecord,
  status: AgentStatusItem | undefined,
): boolean {
  if (!isRemoteLoginPlatform(remotePlatformOfAgent(agent))) return false;
  if (agent.scope !== 'remote' && agent.adapterType !== 'external') return false;
  const online = status
    ? status.status === 'idle' || status.status === 'working'
    : agent.enabled && Boolean(agent.lastHeartbeatAt) && agent.health === 'connected';
  if (!online) return false;
  const auth = status?.healthMatrix?.dimensions.find((dimension) => dimension.key === 'authenticated');
  if (auth?.status === 'ok') return false;
  if (auth?.status === 'fail') return true;
  if (status?.healthMatrix?.aggregateCode === 'login_only') return true;
  return agent.health === 'unauthenticated' ||
    /未登录|登录过期|signed-out/i.test(agent.healthDetail ?? '');
}

export interface RemoteLoginOptions {
  agentId: string | null;
  teamId?: string | null;
  platform: RemoteLoginPlatform;
  /** 仅在远程桥接已握手在线后开启，避免对未上线远端发起轮询。 */
  enabled: boolean;
  onSignedIn?: (view: RemoteLoginView) => void;
}

export interface RemoteLoginController {
  view: RemoteLoginView | null;
  busy: boolean;
  error: string;
  startLogin: () => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * 统一远端登录状态机（WorkBuddy / Codex / Antigravity / Trae 共用）：
 * - enabled 后轮询 GET /api/agents/:id/remote-login，读取 installing/signed-out/signed-in 等状态；
 * - startLogin POST 发起远端 auth/start，并在拿到白名单 authUrl 后打开本机浏览器；
 * - 轮询持续到 signed-in（同时触发 onSignedIn 供列表刷新健康与模型）；
 * - agentId/platform/enabled 变化或组件关闭时清理旧轮询。
 */
export function useRemoteLogin({
  agentId,
  teamId,
  platform,
  enabled,
  onSignedIn,
}: RemoteLoginOptions): RemoteLoginController {
  const [view, setView] = useState<RemoteLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const busyRef = useRef(false);
  const requestRef = useRef(false);
  const openedRef = useRef<string | null>(null);
  const signedRef = useRef(false);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;

  const sessionKey = enabled && agentId ? `${agentId}\u0000${platform}\u0000${teamId ?? ''}` : null;
  const sessionRef = useRef<string | null>(null);
  if (sessionRef.current !== sessionKey) {
    // 同步重置引用，避免组件刚显示按钮就被点击时挂载副作用晚于 POST 返回、
    // 把进行中的登录请求标记清掉（DOM 测试下可能发生在同一次渲染周期内）。
    sessionRef.current = sessionKey;
    requestRef.current = false;
    openedRef.current = null;
    signedRef.current = false;
    busyRef.current = false;
  }

  useEffect(() => {
    if (busyRef.current) return;
    setView(null);
    setBusy(false);
    setError('');
  }, [sessionKey]);

  const accept = useCallback((incoming: RemoteLoginView): void => {
    const safeUrl = isTrustedRemoteLoginUrl(platform, incoming.authUrl) ? incoming.authUrl.trim() : null;
    const clean: RemoteLoginView = { ...incoming, authUrl: safeUrl };
    if (incoming.authUrl && !safeUrl) {
      setError('远端登录地址未通过白名单校验，已拒绝打开');
    }
    setView(clean);
    if (requestRef.current && safeUrl && openedRef.current !== safeUrl) {
      openedRef.current = safeUrl;
      openRemoteLoginAuthUrl(platform, safeUrl);
    }
    if (clean.authState === 'signed-in') {
      if (!signedRef.current) {
        signedRef.current = true;
        onSignedInRef.current?.(clean);
      }
    } else {
      signedRef.current = false;
    }
  }, [platform]);

  useEffect(() => {
    if (!enabled || !agentId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const client = createApiClient({ onError: () => {} });
    const headers = agentTeamHeaders(teamId ?? undefined);
    const tick = async (): Promise<void> => {
      let state: RemoteLoginAuthState | undefined;
      try {
        const incoming = await client.get<RemoteLoginView>(
          `/api/agents/${encodeURIComponent(agentId)}/remote-login`,
          { headers, retries: 0, timeoutMs: 15_000 },
        );
        if (cancelled) return;
        state = incoming.authState;
        accept(incoming);
      } catch {
        // 单次读取失败不打断轮询；保留上一次状态，稍后重试。
      }
      if (!cancelled && state !== 'signed-in') {
        timer = setTimeout(() => { void tick(); }, 1000);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [agentId, teamId, enabled, accept]);

  const refresh = useCallback(async (): Promise<void> => {
    if (!agentId) return;
    try {
      const incoming = await createApiClient({ onError: () => {} }).get<RemoteLoginView>(
        `/api/agents/${encodeURIComponent(agentId)}/remote-login`,
        { headers: agentTeamHeaders(teamId ?? undefined), retries: 0, timeoutMs: 15_000 },
      );
      accept(incoming);
    } catch {
      // 手动刷新失败保持当前状态。
    }
  }, [agentId, teamId, accept]);

  const startLogin = useCallback(async (): Promise<void> => {
    if (!agentId || busyRef.current) return;
    const requestKey = sessionRef.current;
    busyRef.current = true;
    setBusy(true);
    setError('');
    requestRef.current = true;
    openedRef.current = null;
    try {
      const incoming = await createApiClient({ onError: () => {} }).post<RemoteLoginView>(
        `/api/agents/${encodeURIComponent(agentId)}/remote-login`,
        { waitMs: 0 },
        { headers: agentTeamHeaders(teamId ?? undefined), retries: 0, timeoutMs: 30_000 },
      );
      if (sessionRef.current !== requestKey) return;
      accept(incoming);
    } catch (cause) {
      if (sessionRef.current !== requestKey) return;
      setError(cause instanceof Error ? cause.message : '发起远程登录失败');
    } finally {
      if (sessionRef.current === requestKey) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [agentId, teamId, accept]);

  return { view, busy, error, startLogin, refresh };
}
