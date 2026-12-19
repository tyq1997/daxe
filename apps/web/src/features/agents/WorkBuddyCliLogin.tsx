import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient } from '../../lib/api.ts';

type State = 'session-failed' | 'checking' | 'missing' | 'signed-in' | 'signed-out' | 'installing' | 'manual'
  | 'install-failed' | 'unknown' | 'unavailable' | 'unsupported';
type Status = { state: State; progress?: { stage: 'preparing' | 'downloading' | 'installing'; received?: number; total?: number } };
const messages: Record<State, string> = {
  checking: '正在验证 WorkBuddy CLI 登录、创建和续接会话…',
  missing: '请先安装 WorkBuddy 官方 CLI。',
  'signed-in': 'WorkBuddy CLI 已登录，会话创建和续接检测通过。',
  'session-failed': '已登录，但 CLI 会话不可用。请检查网络或重新登录后再试。',
  'signed-out': 'WorkBuddy CLI 未登录，请先扫码登录。',
  installing: '正在准备下载 WorkBuddy 官方 CLI…',
  manual: 'WorkBuddy 官方 CLI 已安装。请打开 CLI 完成登录。',
  'install-failed': '下载或安装 WorkBuddy CLI 失败。请检查网络和磁盘空间后重试。',
  unknown: '暂时无法确认 WorkBuddy CLI 登录状态。',
  unavailable: '请在本机 Daxe 桌面端连接 WorkBuddy CLI。',
  unsupported: '当前提供 Windows 桌面端的 WorkBuddy CLI 授权。',
};
const path = '/api/chat/workbuddy-cli';

export function WorkBuddyCliLogin({ card = false, onChecked }: { card?: boolean; onChecked?: (ok: boolean) => void }) {
  const client = useMemo(() => createApiClient({ onError: () => {} }), []);
  const [{ state, progress }, setStatus] = useState<Status>({ state: 'checking' });
  const [terminalError, setTerminalError] = useState(false);
  const [terminalOpened, setTerminalOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const checked = useRef(onChecked);
  checked.current = onChecked;
  const latest = useRef(0);
  const inAction = useRef(false);
  const checking = useRef(false);
  const check = useCallback(async () => {
    if (inAction.current || checking.current) return;
    checking.current = true;
    const sequence = ++latest.current;
    try {
      const result = await client.get<Status>(path, { retries: 0, timeoutMs: 110_000 });
      if (sequence === latest.current) { setStatus(result); checked.current?.(result.state === 'signed-in'); }
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (sequence === latest.current) setStatus({ state: status === 403 || status === 401 ? 'unavailable' : 'unknown' });
    } finally {
      if (sequence === latest.current) checking.current = false;
    }
  }, [client]);
  useEffect(() => {
    void check();
    window.addEventListener('focus', check);
    return () => { latest.current++; checking.current = false; window.removeEventListener('focus', check); };
  }, [check]);
  useEffect(() => {
    if (state !== 'installing' && (!terminalOpened || state === 'signed-in')) return;
    const timer = setInterval(() => void check(), state === 'installing' ? 750 : 5000);
    return () => clearInterval(timer);
  }, [check, state, terminalOpened]);

  async function act(action: 'install' | 'terminal') {
    if (inAction.current) return;
    inAction.current = true;
    checking.current = false;
    const sequence = ++latest.current;
    setBusy(true);
    setTerminalError(false);
    try {
      const result = await client.post<Status>(path, { action }, { retries: 0, timeoutMs: 60_000 });
      if (sequence === latest.current) {
        setStatus(result);
        setTerminalOpened(action === 'terminal');
      }
    } catch {
      if (sequence === latest.current) {
        if (action === 'terminal') setTerminalError(true);
        else setStatus({ state: 'unknown' });
      }
    } finally {
      inAction.current = false;
      if (sequence === latest.current) setBusy(false);
    }
  }
  if (card && ['checking', 'signed-in', 'unavailable', 'unsupported'].includes(state)) return null;
  const showLogin = ['signed-out', 'manual', 'unknown', 'session-failed'].includes(state);
  const received = progress?.received ?? 0;
  const total = progress?.total;
  const percent = total ? Math.min(100, Math.floor(received / total * 100)) : undefined;
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return <div className="agent-field workbuddy-cli-login" data-testid="workbuddy-cli-login">
    {state === 'installing' && progress?.stage !== 'preparing' ? <>
      <p>{progress?.stage === 'downloading'
        ? `正在下载 WorkBuddy CLI · ${mb(received)}${total ? ` / ${mb(total)}（${percent}%）` : ''}`
        : '正在安装 CLI 和依赖…'}</p>
      <progress aria-label="WorkBuddy CLI 安装进度" max={100}
        value={progress?.stage === 'downloading' ? percent : undefined} style={{ width: '100%' }} />
    </> : <p role="status">{messages[state]}</p>}
    {['missing', 'install-failed'].includes(state) &&
      <button type="button" className="lw-primary" disabled={busy} onClick={() => void act('install')}>
        {state === 'missing' ? '下载并安装' : '重新下载'}
      </button>}
    {showLogin && <>
      <p>在 CLI 中选择「Log in via Chinese Site（国内站）」并按 Enter，然后在浏览器扫码。若已进入对话界面，先输入 <code>/login</code>。</p>
      <button type="button" className="lw-primary" disabled={busy} onClick={() => void act('terminal')}>打开 WorkBuddy CLI</button>
      <button type="button" className="lw-secondary" disabled={busy} onClick={() => void check()}>重新检查</button>
      {terminalError && <p role="alert">无法打开 CLI，请重试。</p>}
      {terminalOpened && !terminalError && <p role="status">已打开 CLI，扫码后会自动检查登录状态。</p>}
    </>}
  </div>;
}
