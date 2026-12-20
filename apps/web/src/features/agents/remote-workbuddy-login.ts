/**
 * 兼容入口：TAN-11237 合入后统一远端登录控制面在 `remote-login.ts`。
 * 保留这些 WorkBuddy 命名导出给已有调用方/单测，实现全部委派到统一实现；
 * 新平台（Codex、Antigravity）请直接使用 `remote-login.ts` 与 `remote-platforms.ts`。
 */
import {
  isTrustedRemoteLoginUrl,
  openRemoteLoginAuthUrl,
  remoteLoginNeeds,
  remotePlatformOfAgent,
  useRemoteLogin,
  type RemoteLoginAuthState,
  type RemoteLoginController,
  type RemoteLoginOptions,
  type RemoteLoginView,
} from './remote-login.ts';
import type { AgentRecord } from './types.ts';

export type RemoteWorkBuddyAuthState = RemoteLoginAuthState;
export type RemoteWorkBuddyLoginView = RemoteLoginView;

/** WorkBuddy 远端登录地址白名单：仅 https://copilot.tencent.com/login。 */
export function isTrustedRemoteWorkBuddyAuthUrl(raw: string | null | undefined): raw is string {
  return isTrustedRemoteLoginUrl('workbuddy', raw);
}

/** 在系统浏览器打开已通过白名单校验的 WorkBuddy 官方登录页。 */
export function openRemoteWorkBuddyAuthUrl(raw: string): boolean {
  return openRemoteLoginAuthUrl('workbuddy', raw);
}

export function isRemoteWorkBuddyAgent(
  agent: Pick<AgentRecord, 'remotePlatform' | 'adapterConfig' | 'platformConfig'>,
): boolean {
  return remotePlatformOfAgent(agent) === 'workbuddy';
}

/** 兼容别名：远端 WorkBuddy 在线但 CLI 未登录/登录过期。 */
export function remoteWorkBuddyNeedsLogin(
  agent: AgentRecord,
  status: Parameters<typeof remoteLoginNeeds>[1],
): boolean {
  return remotePlatformOfAgent(agent) === 'workbuddy' && remoteLoginNeeds(agent, status);
}

export type RemoteWorkBuddyLoginOptions = Omit<RemoteLoginOptions, 'platform'>;
export type RemoteWorkBuddyLoginController = RemoteLoginController;

/** 兼容包装：等价于 useRemoteLogin({ ...options, platform: 'workbuddy' })。 */
export function useRemoteWorkBuddyLogin(
  options: RemoteWorkBuddyLoginOptions,
): RemoteWorkBuddyLoginController {
  return useRemoteLogin({ ...options, platform: 'workbuddy' });
}
