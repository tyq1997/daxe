import { createElement, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { createApiClient, toast, type ApiClient } from '../../lib/api.ts';

export type WorkBuddyCliState =
  | 'checking'
  | 'missing'
  | 'installing'
  | 'install-failed'
  | 'signed-out'
  | 'manual'
  | 'session-failed'
  | 'signed-in'
  | 'unknown'
  | 'unavailable'
  | 'unsupported';

export interface WorkBuddyCliStatus {
  state: WorkBuddyCliState;
  progress?: {
    stage: 'preparing' | 'downloading' | 'installing';
    received?: number;
    total?: number;
  };
}

export const WORKBUDDY_CLI_PATH = '/api/chat/workbuddy-cli';

export function workBuddyNeedsWebAuth(state: WorkBuddyCliState | undefined): boolean {
  return state === 'signed-out' || state === 'manual' || state === 'session-failed';
}

export interface WorkBuddyAuthModalProps {
  open: boolean;
  client?: ApiClient;
  initialStatus?: WorkBuddyCliStatus | null;
  onClose: () => void;
  onAuthorized?: () => void;
}

const MB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * WorkBuddy 按需授权引导弹窗：
 * 保持极简 3 步指引 + 一键拉起 CodeBuddy 终端 + 自动轮询检测登录完成并闭环通知。
 */
export function WorkBuddyAuthModal({
  open,
  client: clientProp,
  initialStatus,
  onClose,
  onAuthorized,
}: WorkBuddyAuthModalProps): JSX.Element | null {
  const client = useMemo(() => clientProp ?? createApiClient({ onError: () => {} }), [clientProp]);
  const [status, setStatus] = useState<WorkBuddyCliStatus>(() => initialStatus ?? { state: 'checking' });
  const [terminalOpened, setTerminalOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const notifiedRef = useRef(false);
  const inActionRef = useRef(false);
  const checkingRef = useRef(false);
  const seqRef = useRef(0);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleSignedIn = useCallback(() => {
    if (notifiedRef.current) return;
    notifiedRef.current = true;
    toast('WorkBuddy智能体已成功接入daxe', 'info', 6_000);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new window.Event('daex:agents-changed'));
    }
    onAuthorizedRef.current?.();
  }, []);

  const check = useCallback(async () => {
    if (inActionRef.current || checkingRef.current) return;
    checkingRef.current = true;
    const seq = ++seqRef.current;
    try {
      const result = await client.get<WorkBuddyCliStatus>(WORKBUDDY_CLI_PATH, {
        retries: 0,
        timeoutMs: 110_000,
      });
      if (seq !== seqRef.current) return;
      setStatus(result);
      setErrorText('');
      if (result.state === 'signed-in') {
        handleSignedIn();
      }
    } catch (error) {
      if (seq !== seqRef.current) return;
      const code = (error as { status?: number })?.status;
      setStatus({ state: code === 401 || code === 403 ? 'unavailable' : 'unknown' });
    } finally {
      if (seq === seqRef.current) checkingRef.current = false;
    }
  }, [client, handleSignedIn]);

  useEffect(() => {
    if (!open) {
      setTerminalOpened(false);
      setErrorText('');
      notifiedRef.current = false;
      return;
    }
    void check();
    const onFocus = () => void check();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      seqRef.current += 1;
      checkingRef.current = false;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, check]);

  useEffect(() => {
    if (!open) return;
    if (status.state !== 'installing' && (!terminalOpened || status.state === 'signed-in')) return;
    const timer = setInterval(
      () => void check(),
      status.state === 'installing' ? 750 : 5_000,
    );
    return () => clearInterval(timer);
  }, [open, status.state, terminalOpened, check]);

  const runAction = async (action: 'install' | 'terminal'): Promise<void> => {
    if (inActionRef.current) return;
    inActionRef.current = true;
    checkingRef.current = false;
    const seq = ++seqRef.current;
    setBusy(true);
    setErrorText('');
    try {
      const result = await client.post<WorkBuddyCliStatus>(
        WORKBUDDY_CLI_PATH,
        { action },
        { retries: 0, timeoutMs: 60_000 },
      );
      if (seq !== seqRef.current) return;
      setStatus(result);
      if (action === 'terminal') {
        setTerminalOpened(true);
      }
      if (result.state === 'signed-in') {
        handleSignedIn();
      }
    } catch {
      if (seq !== seqRef.current) return;
      setErrorText(
        action === 'terminal'
          ? '无法自动打开 CodeBuddy 终端，请手动打开系统终端运行 codebuddy 完成登录后点「重新检查」。'
          : '下载或安装 WorkBuddy CLI 失败，请检查网络与磁盘空间后重试。',
      );
    } finally {
      inActionRef.current = false;
      if (seq === seqRef.current) setBusy(false);
    }
  };

  if (!open) return null;

  const needsInstall = status.state === 'missing' || status.state === 'install-failed';
  const isInstalling = status.state === 'installing';
  const isSignedIn = status.state === 'signed-in';
  const canOpenTerminal =
    status.state === 'signed-out' ||
    status.state === 'manual' ||
    status.state === 'session-failed' ||
    status.state === 'unknown';
  const received = status.progress?.received ?? 0;
  const total = status.progress?.total;
  const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : undefined;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="workbuddy-auth-modal-title"
      data-testid="workbuddy-auth-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1300,
        background: 'rgba(15, 23, 42, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
      }}
    >
      <div
        style={{
          width: 'min(540px, 100%)',
          maxHeight: '88vh',
          overflow: 'auto',
          background: 'var(--panel)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: '14px',
          boxShadow: 'var(--shadow-pop)',
          padding: '20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
          <div>
            <h2 id="workbuddy-auth-modal-title" style={{ margin: 0, fontSize: '16px', fontWeight: 600 }}>
              WorkBuddy 网页授权登录
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: 'var(--muted)', lineHeight: 1.5 }}>
              WorkBuddy 需要通过 CodeBuddy 终端完成一次网页登录，之后即可在 Daxe 中直接使用。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            style={{
              background: 'transparent',
              color: 'var(--muted)',
              border: '1px solid var(--border)',
              borderRadius: '6px',
              padding: '4px 10px',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            关闭
          </button>
        </div>

        {isSignedIn ? (
          <div
            role="status"
            data-testid="wb-auth-signed-in"
            style={{
              padding: '14px',
              borderRadius: '10px',
              border: '1px solid var(--success)',
              background: 'var(--panel-2)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <strong style={{ color: 'var(--success)', fontSize: '14px' }}>
              WorkBuddy 已完成授权登录 ✓
            </strong>
            <span style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
              现在可以关闭弹窗，在会话或工作台中直接使用 WorkBuddy 智能体。
            </span>
          </div>
        ) : (
          <ol
            style={{
              margin: 0,
              padding: 0,
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            {[
              {
                num: '1',
                title: needsInstall ? '先点击下方「下载并安装 WorkBuddy CLI」' : '点击下方「打开 CodeBuddy 终端去登录」',
                desc: needsInstall
                  ? '安装完成后即可直接一键拉起登录窗口。'
                  : 'Daxe 会自动为你弹出 CodeBuddy 终端窗口，无需手动输入命令。',
              },
              {
                num: '2',
                title: '在终端中选「Log in via Chinese Site（国内站）」并按回车',
                desc: '浏览器会自动打开登录页，扫码或账号登录并确认授权（使用国际站账号则选对应选项）。',
              },
              {
                num: '3',
                title: '登录成功后直接切回 Daxe 即可',
                desc: 'Daxe 会自动检测登录状态，通过后右下角会弹出「WorkBuddy智能体已成功接入daxe」。',
              },
            ].map((step) => (
              <li
                key={step.num}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'var(--panel-2)',
                  border: '1px solid var(--border)',
                }}
              >
                <span
                  style={{
                    flex: 'none',
                    width: '22px',
                    height: '22px',
                    borderRadius: '999px',
                    background: 'var(--accent)',
                    color: 'var(--on-accent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '12px',
                    fontWeight: 600,
                    marginTop: '1px',
                  }}
                >
                  {step.num}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--text)' }}>{step.title}</div>
                  <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px', lineHeight: 1.5 }}>
                    {step.desc}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        )}

        {!isSignedIn && (
          <p style={{ margin: 0, fontSize: '12px', color: 'var(--muted)', lineHeight: 1.5 }}>
            小提示：如果终端打开后直接进入对话界面，输入 <code>/login</code> 并按回车即可调出登录选项。
          </p>
        )}

        {isInstalling && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span role="status" style={{ fontSize: '12.5px', color: 'var(--muted)' }}>
              {status.progress?.stage === 'downloading'
                ? `正在下载 WorkBuddy CLI · ${MB(received)}${total ? ` / ${MB(total)}（${percent}%）` : ''}`
                : '正在准备安装 WorkBuddy CLI…'}
            </span>
            <progress
              aria-label="WorkBuddy CLI 安装进度"
              max={100}
              value={status.progress?.stage === 'downloading' ? percent : undefined}
              style={{ width: '100%' }}
            />
          </div>
        )}

        {status.state === 'checking' && (
          <p role="status" style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted)' }}>
            正在检查本机 WorkBuddy CLI 状态…
          </p>
        )}

        {terminalOpened && !isSignedIn && !errorText && (
          <p role="status" data-testid="wb-auth-waiting" style={{ margin: 0, fontSize: '12.5px', color: 'var(--success)' }}>
            已打开 CodeBuddy 终端，请在浏览器完成登录后切回 Daxe（正在自动检测登录状态…）。
          </p>
        )}

        {status.state === 'unsupported' && (
          <p role="status" style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted)' }}>
            当前自动拉起终端仅支持 Windows 桌面端；其他平台请在终端运行 <code>codebuddy</code> 完成登录后点「重新检查」。
          </p>
        )}

        {status.state === 'unavailable' && (
          <p role="status" style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted)' }}>
            请在本机 Daxe 桌面端完成 WorkBuddy CLI 授权。
          </p>
        )}

        {errorText && (
          <p role="alert" style={{ margin: 0, fontSize: '12.5px', color: 'var(--danger)' }}>
            {errorText}
          </p>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' }}>
          {!isSignedIn && (
            <button
              type="button"
              data-testid="wb-auth-recheck"
              disabled={busy || isInstalling}
              onClick={() => void check()}
              style={{
                background: 'transparent',
                color: 'var(--text)',
                border: '1px solid var(--border)',
                borderRadius: '7px',
                padding: '7px 14px',
                fontSize: '13px',
                cursor: 'pointer',
              }}
            >
              重新检查
            </button>
          )}
          {needsInstall && (
            <button
              type="button"
              data-testid="wb-auth-install"
              disabled={busy}
              onClick={() => void runAction('install')}
              style={{
                background: 'var(--accent)',
                color: 'var(--on-accent)',
                border: 0,
                borderRadius: '7px',
                padding: '7px 14px',
                fontSize: '13px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              {busy ? '准备中…' : status.state === 'install-failed' ? '重新下载安装' : '下载并安装 WorkBuddy CLI'}
            </button>
          )}
          {canOpenTerminal && (
            <button
              type="button"
              data-testid="wb-auth-open-terminal"
              disabled={busy}
              onClick={() => void runAction('terminal')}
              style={{
                background: 'var(--accent)',
                color: 'var(--on-accent)',
                border: 0,
                borderRadius: '7px',
                padding: '7px 14px',
                fontSize: '13px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              {busy ? '正在打开…' : terminalOpened ? '重新打开 CodeBuddy 终端' : '打开 CodeBuddy 终端去登录'}
            </button>
          )}
          {isSignedIn && (
            <button
              type="button"
              onClick={onClose}
              style={{
                background: 'var(--accent)',
                color: 'var(--on-accent)',
                border: 0,
                borderRadius: '7px',
                padding: '7px 14px',
                fontSize: '13px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              完成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

let activeDialogUnmount: (() => void) | null = null;

/** 在任意页面按需弹出 WorkBuddy 授权引导弹窗（供右下角 toast 等外部入口调用）。 */
export function openWorkBuddyAuthDialog(options: {
  client?: ApiClient;
  initialStatus?: WorkBuddyCliStatus | null;
  onAuthorized?: () => void;
} = {}): () => void {
  if (typeof document === 'undefined') return () => undefined;
  activeDialogUnmount?.();
  const host = document.createElement('div');
  host.dataset.workbuddyAuthHost = 'true';
  document.body.append(host);
  const root = createRoot(host);
  let disposed = false;
  const close = (): void => {
    if (disposed) return;
    disposed = true;
    root.unmount();
    host.remove();
    if (activeDialogUnmount === close) activeDialogUnmount = null;
  };
  activeDialogUnmount = close;
  root.render(
    createElement(WorkBuddyAuthModal, {
      open: true,
      ...(options.client ? { client: options.client } : {}),
      ...(options.initialStatus ? { initialStatus: options.initialStatus } : {}),
      onClose: close,
      onAuthorized: () => {
        options.onAuthorized?.();
        setTimeout(close, 1_200);
      },
    }),
  );
  return close;
}
