import { useState, type ReactNode } from 'react';
import { copyToClipboard } from '../../lib/clipboard.ts';
import {
  isTrustedRemoteLoginUrl,
  openRemoteLoginAuthUrl,
  type RemoteLoginController,
} from './remote-login.ts';
import {
  remoteLoginPlatformLabel,
  type RemoteLoginPlatform,
} from './remote-platforms.ts';

export interface RemoteLoginPanelProps {
  platform: RemoteLoginPlatform;
  controller: RemoteLoginController;
  /** 兜底命令/说明等平台专属补充内容（例如 WorkBuddy 的 --login 命令）。 */
  fallback?: ReactNode;
  chatHref?: string;
  onEnterChat?: () => void;
  onBackToList?: () => void;
}

/**
 * TAN-11233 / TAN-11237 / TAN-11238 / TAN-11244：远程登录状态流转的通用内联面板。
 * WorkBuddy 扫码、Codex 设备码、Antigravity 与 Trae 远端登录引导都在同一视图上扩展
 * （userCode / guidance / loginCommand / reusedDesktopLogin 来自统一 remote-login 控制面）。
 */
export function RemoteLoginPanel({
  platform,
  controller,
  fallback,
  chatHref,
  onEnterChat,
  onBackToList,
}: RemoteLoginPanelProps): JSX.Element {
  const label = remoteLoginPlatformLabel(platform);
  const prefix = platform === 'workbuddy' ? 'remote-wb' : `remote-${platform}`;
  const isWorkBuddy = platform === 'workbuddy';
  const isCodex = platform === 'codex';
  const isAntigravity = platform === 'antigravity';
  const isTrae = platform === 'trae';
  const view = controller.view;
  const authUrl = view?.authUrl && isTrustedRemoteLoginUrl(platform, view.authUrl)
    ? view.authUrl
    : null;
  const [copied, setCopied] = useState('');
  const copyValue = (text: string): void => {
    void copyToClipboard(text).then((copiedOk) => {
      if (copiedOk) setCopied(text);
    });
  };
  const primaryLabel = controller.busy
    ? (isWorkBuddy ? '正在启动远端扫码登录…'
      : isCodex ? '正在获取远程 Codex 设备码…'
        : isTrae ? '正在重新检测远端 Trae 登录状态…'
          : '正在检测远端 Antigravity 登录状态…')
    : (isWorkBuddy ? '在本机浏览器扫码登录远程 WorkBuddy'
      : isCodex ? '在本机浏览器输入设备码登录远程 Codex'
        : isTrae ? '重新检测远端 Trae 登录状态'
          : '检测远端 Antigravity 登录状态');
  const authLinkLabel = isCodex
    ? '打开验证页'
    : isAntigravity
      ? '打开 Google 登录页'
      : isTrae
        ? '打开 Trae 登录页'
      : `打开 ${label} 官方登录页面`;
  return (
    <div className="agent-remote-wb-login" data-testid={`remote-${platform}-login`}>
      {!view && <p role="status">正在读取远端 {label} 登录状态…</p>}
      {view?.authState === 'installing' && (
        <div className="agent-remote-wb-card is-installing" data-testid={`${prefix}-installing`} role="status">
          <strong>远端正在自动安装官方 {label} CLI…</strong>
          <small className="muted">安装完成后会自动检测登录态，无需重新配置桥接。</small>
        </div>
      )}
      {(view?.authState === 'signed-out' || view?.authState === 'missing') && (
        <div className="agent-remote-wb-card" data-testid={`${prefix}-signed-out`}>
          <strong>
            {isAntigravity
              ? (view.authState === 'missing'
                ? '远端 Antigravity CLI（agy）未安装，请先在远端安装官方 CLI 后执行 agy login'
                : '远端 Antigravity 未登录（或登录已过期）')
              : isTrae
                ? (view.authState === 'missing'
                  ? '远端 Trae CLI（traecli）未安装，请先在远端安装 TRAE CLI 2.0 并运行 traecli login'
                  : '远端 Trae 未登录（或登录已过期）')
              : `远端 ${label} CLI 未登录${view.authState === 'missing'
                ? (isWorkBuddy ? '（未检测到 CLI，将自动安装）' : '（未检测到 CLI，请先在远端安装官方 CLI）')
                : ''}`}
          </strong>
          <p className="muted" style={{ margin: 0 }}>
            {isWorkBuddy
              ? '点击下方按钮，Daxe 会通过已建立的加密 Relay v4 通道通知远端生成官方登录地址，并在本机浏览器打开。完成登录后会自动刷新为已就绪。'
              : isCodex
                ? '点击下方按钮，Daxe 会通过已建立的加密 Relay v4 通道通知远端运行 codex login --device-auth，并在这里展示 8 位设备码。请在本机浏览器打开验证页并输入设备码，完成登录后会自动刷新为已就绪。'
                : isTrae
                  ? '请在远端主机终端执行 traecli login 完成登录（TRAE IDE 的登录与 traecli 不共享）。Daxe 会持续读取远端心跳中的登录态，也可以点击下方按钮重新检测。'
                  : '请在远端本机终端执行 agy login，或直接登录远端 Antigravity 桌面客户端。Daxe 会持续轮询远端心跳，检测到已复用的登录态后自动变绿，无需在 Daxe 中重复登录。'}
          </p>
          {isAntigravity && (
            <p className="muted" style={{ margin: 0 }}>
              登录状态：未登录 · 正在持续轮询远端心跳，检测到登录态后自动更新。
            </p>
          )}
          {isTrae && (
            <p className="muted" style={{ margin: 0 }}>
              登录状态：未登录 · 正在持续轮询远端心跳，检测到登录态后自动更新。
            </p>
          )}
          {view.authError && <p className="field-error" role="alert">{view.authError}</p>}
          {view.status === 'failed' && (
            <p className="field-error" role="alert">远端登录失败，请重试或使用下方兜底命令。</p>
          )}
          {view.guidance && (
            <p className="muted" data-testid={`${prefix}-guidance`} style={{ margin: 0 }}>{view.guidance}</p>
          )}
          {view.loginCommand && (
            <div className="agent-remote-login-command">
              <pre className="agent-remote-wb-command" data-testid={`${prefix}-login-command`}>{view.loginCommand}</pre>
              {(isAntigravity || isTrae) && (
                <button
                  type="button"
                  className="lw-secondary"
                  data-testid={`${prefix}-copy-login-command`}
                  onClick={() => copyValue(view.loginCommand ?? '')}
                >
                  {copied === view.loginCommand ? '已复制命令' : '复制命令'}
                </button>
              )}
            </div>
          )}
          {view.userCode && (
            isCodex ? (
              <div className="agent-remote-device-code" data-testid={`${prefix}-device-code`}>
                <span className="agent-remote-device-code__label">设备码（8 位）</span>
                <strong className="agent-remote-device-code__value" data-testid={`${prefix}-user-code`}>
                  <code>{view.userCode}</code>
                </strong>
                <button
                  type="button"
                  className="lw-secondary"
                  data-testid={`${prefix}-copy-code`}
                  onClick={() => copyValue(view.userCode ?? '')}
                >
                  {copied === view.userCode ? '已复制设备码' : '复制设备码'}
                </button>
              </div>
            ) : (
              <p role="status" data-testid={`${prefix}-user-code`} style={{ margin: 0 }}>
                设备码：<code>{view.userCode}</code>
              </p>
            )
          )}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="lw-primary"
              data-testid={`${prefix}-scan-login`}
              disabled={controller.busy}
              onClick={() => void controller.startLogin()}
            >
              {primaryLabel}
            </button>
            {authUrl && (
              <a
                data-testid={`${prefix}-auth-link`}
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  openRemoteLoginAuthUrl(platform, authUrl);
                }}
              >
                {authLinkLabel}
              </a>
            )}
            <button
              type="button"
              className="lw-secondary"
              disabled={controller.busy}
              onClick={() => void controller.refresh()}
            >
              刷新登录状态
            </button>
          </div>
          {view.status === 'pending' && !view.authUrl && !view.userCode && (
            <p className="muted" role="status">
              {isCodex
                ? '已通知远端 Codex CLI，正在等待设备码与验证页…'
                : isAntigravity
                  ? '已通知远端检查 Antigravity 登录状态，请按上方引导在远端完成登录…'
                  : isTrae
                    ? '正在读取远端 Trae 登录状态…'
                  : `已通知远端 ${label} CLI，正在等待官方登录地址…`}
            </p>
          )}
          {view.status === 'pending' && (view.authUrl || view.userCode) && (
            <p className="muted" role="status">
              {isCodex
                ? '已获取设备码，请在本机浏览器输入上方 8 位设备码完成登录；本页会自动刷新登录状态。'
                : '已获取官方登录地址，请在本机浏览器完成登录；本页会自动刷新登录状态。'}
            </p>
          )}
        </div>
      )}
      {view?.authState === 'unknown' && (
        <div className="agent-remote-wb-card" data-testid={`${prefix}-unknown`}>
          <p className="muted" role="status" style={{ margin: 0 }}>等待远端 {label} 上报登录状态…</p>
          {(isAntigravity || isTrae) && (
            <>
              <p className="muted" data-testid={`${prefix}-guidance`} style={{ margin: 0 }}>
                {view.guidance || (isTrae
                  ? '请在远端主机终端执行 traecli login 完成登录；完成后点击重新检测。'
                  : '请在远端本机终端执行 agy login，或直接登录远端 Antigravity 桌面客户端。')}
              </p>
              <pre className="agent-remote-wb-command" data-testid={`${prefix}-login-command`}>
                {view.loginCommand || (isTrae ? 'traecli login' : 'agy login')}
              </pre>
            </>
          )}
          {view.authError && <p className="field-error" role="alert">{view.authError}</p>}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="lw-primary"
              data-testid={`${prefix}-scan-login`}
              disabled={controller.busy}
              onClick={() => void controller.startLogin()}
            >
              {primaryLabel}
            </button>
            {authUrl && (
              <a
                data-testid={`${prefix}-auth-link`}
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  openRemoteLoginAuthUrl(platform, authUrl);
                }}
              >
                {authLinkLabel}
              </a>
            )}
            <button
              type="button"
              className="lw-secondary"
              disabled={controller.busy}
              onClick={() => void controller.refresh()}
            >
              刷新登录状态
            </button>
          </div>
        </div>
      )}
      {view?.authState === 'signed-in' && (
        <div className="agent-remote-wb-card is-success" data-testid={`${prefix}-signed-in`}>
          <strong>✓ 远端 {label} 已登录，可用模型 {view.modelCount} 个。</strong>
          {(isAntigravity || view.reusedDesktopLogin) && (
            <small className="muted">
              {isAntigravity
                ? '已自动复用远端 Antigravity 登录态，无需重复登录。'
                : '已复用远端桌面端登录态，无需重复登录。'}
            </small>
          )}
          {view.models.length > 0 && (
            <small className="muted">
              已同步模型：{view.models.slice(0, 8).join(' · ')}{view.models.length > 8 ? ' …' : ''}
            </small>
          )}
          {(onEnterChat || onBackToList) && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              {onEnterChat && chatHref && (
                <a
                  className="lw-primary"
                  data-testid={`${prefix}-enter-chat`}
                  href={chatHref}
                  onClick={onEnterChat}
                >
                  进入会话
                </a>
              )}
              {onBackToList && (
                <button
                  type="button"
                  className="lw-secondary"
                  data-testid={`${prefix}-back-list`}
                  onClick={onBackToList}
                >
                  返回智能体列表
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {controller.error && (
        <p className="field-error" role="alert" data-testid={`${prefix}-login-error`}>
          {controller.error}
        </p>
      )}
      {fallback}
    </div>
  );
}
