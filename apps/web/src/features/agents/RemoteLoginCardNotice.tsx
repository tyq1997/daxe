import { useState } from 'react';
import { copyToClipboard } from '../../lib/clipboard.ts';
import type { AgentStatusItem } from '../../hooks/use-agent-status.ts';
import type { AgentRecord } from './types.ts';
import {
  isTrustedRemoteLoginUrl,
  openRemoteLoginAuthUrl,
  remoteLoginNeeds,
  remotePlatformOfAgent,
  useRemoteLogin,
} from './remote-login.ts';
import { isRemoteLoginPlatform, remoteLoginPlatformLabel } from './remote-platforms.ts';

/**
 * TAN-11233 / TAN-11237 / TAN-11238 / TAN-11244：远端在线且平台 CLI 未登录（或登录过期）时，
 * 智能体卡片内的通用登录提示。支持 WorkBuddy / Codex / Antigravity / Trae：
 * - WorkBuddy：本机浏览器扫码登录；
 * - Codex：本机浏览器输入 8 位设备码登录（带一键复制与打开验证页）；
 * - Antigravity：展示 agy login / 远端客户端登录引导，并持续检测远端登录态。
 * - Trae：展示远端终端 traecli login 引导，并持续检测远端登录态与重新检测入口。
 */
export function RemoteLoginCardNotice({
  agent,
  status,
  onSignedIn,
}: {
  agent: AgentRecord;
  status: AgentStatusItem | undefined;
  onSignedIn: () => void;
}): JSX.Element | null {
  const detected = remotePlatformOfAgent(agent);
  const loginPlatform = isRemoteLoginPlatform(detected) ? detected : null;
  const enabled = loginPlatform !== null && remoteLoginNeeds(agent, status);
  const login = useRemoteLogin({
    agentId: agent.id,
    teamId: agent.teamId,
    platform: loginPlatform ?? 'workbuddy',
    enabled,
    onSignedIn,
  });
  const [copied, setCopied] = useState(false);
  if (!loginPlatform || !enabled) return null;
  const label = remoteLoginPlatformLabel(loginPlatform);
  const testId = `remote-${loginPlatform}-card`;
  const isWorkBuddy = loginPlatform === 'workbuddy';
  const isCodex = loginPlatform === 'codex';
  const isAntigravity = loginPlatform === 'antigravity';
  const isTrae = loginPlatform === 'trae';
  if (login.view?.authState === 'signed-in') {
    return <p className="agent-repair-note" role="status" data-testid={`${testId}-signed-in`}>
      {isAntigravity
        ? `远程 Antigravity 已登录（已自动复用远端 Antigravity 登录态），可用模型 ${login.view.modelCount} 个。`
        : `远程 ${label} 已登录，可用模型 ${login.view.modelCount} 个。`}
    </p>;
  }
  const view = login.view;
  const authUrl = view?.authUrl && isTrustedRemoteLoginUrl(loginPlatform, view.authUrl)
    ? view.authUrl
    : null;
  const actionLabel = login.busy
    ? (isWorkBuddy ? '正在启动扫码登录…' : isCodex ? '正在获取设备码…'
      : isTrae ? '正在重新检测登录状态…' : '正在检测登录状态…')
    : (isWorkBuddy ? '远程扫码登录' : isTrae ? '重新检测 Trae 登录状态' : '远程登录');
  const authLinkLabel = isCodex ? '打开验证页' : isAntigravity ? '打开 Google 登录页' : '打开登录页';
  const antigravityGuidance = view?.guidance
    || '请在远端本机终端执行 agy login，或直接登录远端 Antigravity 桌面客户端；Daxe 会自动检测并复用远端登录态。';
  const traeGuidance = view?.guidance
    || '请在远端主机终端执行 traecli login 完成登录（TRAE IDE 的登录与 traecli 不共享）；Daxe 会自动检测远端登录态。';
  const copyDeviceCode = (code: string): void => {
    void copyToClipboard(code).then((copiedOk) => {
      if (copiedOk) setCopied(true);
    });
  };
  return (
    <div className="agent-remote-wb-notice" data-testid={`${testId}-login`}>
      <p style={{ margin: 0, fontWeight: 600 }}>
        {isWorkBuddy ? `远程 ${label} CLI 未登录` : `远程 ${label} CLI 未登录或登录已过期`}
      </p>
      {view?.authState === 'installing' ? (
        <p className="muted" role="status" style={{ margin: 0 }}>远端正在自动安装官方 {label} CLI…</p>
      ) : (
        <>
          {(isAntigravity || isTrae) && (
            <>
              <p className="muted" data-testid={`${testId}-guidance`} style={{ margin: 0 }}>
                {isAntigravity ? antigravityGuidance : traeGuidance}
              </p>
              <p className="muted" role="status" data-testid={`${testId}-status`} style={{ margin: 0 }}>
                登录状态：未登录 · 正在持续检测远端心跳，检测到登录态后自动更新。
              </p>
              <pre className="agent-remote-wb-command" data-testid={`${testId}-login-command`}>
                {view?.loginCommand || (isTrae ? 'traecli login' : 'agy login')}
              </pre>
            </>
          )}
          {isCodex && view?.userCode && (
            <div className="agent-remote-device-code" data-testid={`${testId}-device-code`}>
              <span className="agent-remote-device-code__label">设备码（8 位）</span>
              <strong className="agent-remote-device-code__value" data-testid={`${testId}-user-code`}>
                <code>{view.userCode}</code>
              </strong>
              <button
                type="button"
                className="lw-secondary"
                data-testid={`${testId}-copy-code`}
                onClick={() => copyDeviceCode(view.userCode ?? '')}
              >
                {copied ? '已复制设备码' : '复制设备码'}
              </button>
            </div>
          )}
          {isCodex && view?.userCode && (
            <p className="muted" style={{ margin: 0 }}>
              点击「{authLinkLabel}」在本机浏览器输入上方 8 位设备码；本卡片会自动刷新登录状态。
            </p>
          )}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="lw-secondary"
              data-testid={`${testId}-scan-login`}
              disabled={login.busy}
              onClick={() => void login.startLogin()}
            >
              {actionLabel}
            </button>
            {authUrl && (
              <a
                href={authUrl}
                data-testid={`${testId}-auth-link`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  openRemoteLoginAuthUrl(loginPlatform, authUrl);
                }}
              >
                {authLinkLabel}
              </a>
            )}
            {(isAntigravity || isTrae) && (
              <button
                type="button"
                className="lw-secondary"
                disabled={login.busy}
                data-testid={`${testId}-refresh`}
                onClick={() => void login.refresh()}
              >
                刷新登录状态
              </button>
            )}
          </div>
        </>
      )}
      {view?.status === 'pending' && !view.authUrl && !view.userCode && (
        <p className="muted" role="status" style={{ margin: 0 }}>
          {isCodex
            ? '已通知远端 Codex CLI，正在等待设备码与验证页…'
            : isAntigravity
              ? '已通知远端检查 Antigravity 登录状态，请按上方引导在远端完成登录…'
              : isTrae
                ? '正在读取远端 Trae 登录状态…'
              : '已通知远端，等待官方登录地址…'}
        </p>
      )}
      {login.error && <p className="field-error" role="alert">{login.error}</p>}
      {view?.authError && view.status === 'failed' && (
        <p className="field-error" role="alert">{view.authError}</p>
      )}
    </div>
  );
}
