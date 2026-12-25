/** 桌面与 Web 共用的邮箱验证码注册和登录入口。 */
import { PelicanCyclist } from './PelicanCyclist.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createSessionClient, createSharedTokenStorage, REMEMBER_SESSION_KEY, type SessionClient } from './session.ts';
import { writeCurrentTeam } from '../teams/team-context.ts';

export interface AuthPageProps {
  mode: 'login' | 'register';
  /** 是否允许注册（admin.daxe.online 仅保留登录，关闭注册画面与入口）。 */
  allowRegister?: boolean;
  session?: SessionClient;
  onSuccess?: () => void;
  onSwitchMode?: (mode: 'login' | 'register') => void;
  onSkip?: () => void;
}

function friendlyError(status: number, message: string, mode: 'login' | 'register'): string {
  if (status === 409 && mode === 'register') return '该邮箱已注册，请使用这个邮箱登录。';
  if (status === 401) return '邮箱或密码不正确';
  if (status === 429) return '尝试次数过多，请稍后再试';
  if (status === 400) return message || '请输入有效邮箱与至少 8 位密码';
  return message || '请求失败，请稍后重试';
}

function isValidEmail(value: string): boolean {
  const email = value.trim();
  if (email.length > 320) return false;
  const [local, domain, ...extra] = email.split('@');
  if (!local || !domain || extra.length || /\s/.test(local) || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  return labels.length > 1 && labels.every((label) =>
    label.length > 0 && label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

function defaultSession(): SessionClient {
  const staticToken = (() => {
    try {
      return globalThis.localStorage?.getItem('daex.token') ?? '';
    } catch {
      return '';
    }
  })();
  return createSessionClient({
    storage: createSharedTokenStorage(),
    ...(staticToken ? { headers: { 'x-daex-token': staticToken } } : {}),
  });
}

function AuthIdentity(): JSX.Element {
  return (
    <div className="auth-identity">
      <img src="./assets/brand/daxe.svg" width="34" height="34" alt="" />
      <strong>daxe</strong>
    </div>
  );
}

export function AuthPage({
  mode,
  allowRegister = true,
  session: sessionProp,
  onSuccess,
  onSwitchMode,
  onSkip,
}: AuthPageProps): JSX.Element {
  const activeMode: 'login' | 'register' = allowRegister ? mode : 'login';
  const [remember, setRemember] = useState(true);
  const [agreedTerms, setAgreedTerms] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  const session = useMemo(() => sessionProp ?? defaultSession(), [sessionProp]);
  const [email, setEmail] = useState('');
  const [emailFocused, setEmailFocused] = useState(false);
  const [emailTouched, setEmailTouched] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [error, setError] = useState('');
  const [action, setAction] = useState<'send' | 'submit' | null>(null);
  const inFlight = useRef(false);
  const codeField = useRef<HTMLInputElement>(null);
  const codeFocus = useRef<'sent' | 'retry' | null>(null);
  const art = useRef<HTMLDivElement>(null);
  const motion = useMemo(() => globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)'), []);
  const [animate, setAnimate] = useState(() => !motion?.matches);
  const [loggedIn, setLoggedIn] = useState(() => session.hasSession());
  const [sentEmail, setSentEmail] = useState('');
  const [completed, setCompleted] = useState(false);
  const busy = action !== null;
  const codeSent = sentEmail !== '' && sentEmail === email.trim().toLowerCase();
  const passwordHasLettersAndDigits = /[A-Za-z]/.test(password) && /[0-9]/.test(password);
  const validDetails = name.trim().length > 0 && password.length >= 8 && passwordHasLettersAndDigits && password === confirm;
  const showEmailFeedback = (emailFocused || emailTouched) && email.trim().length > 0;
  const emailFormatValid = isValidEmail(email);

  useEffect(() => {
    if (action === null && codeSent && codeFocus.current) {
      codeField.current?.focus();
      if (codeFocus.current === 'retry') codeField.current?.select();
      codeFocus.current = null;
    }
  }, [action, codeSent, error]);

  useEffect(() => {
    const sync = () => setAnimate(!motion?.matches);
    motion?.addEventListener('change', sync);
    return () => motion?.removeEventListener('change', sync);
  }, [motion]);

  useEffect(() => {
    const orbit = art.current;
    if (!orbit || !animate) return;

    const moveOrbit = (event: MouseEvent): void => {
      if ('pointerType' in event && event.pointerType !== 'mouse') return;
      orbit.style.setProperty('--orbit-x', `${(event.clientX / window.innerWidth - 0.5) * 172}px`);
      orbit.style.setProperty('--orbit-y', `${(event.clientY / window.innerHeight - 0.5) * 48}px`);
    };
    const resetOrbit = (): void => {
      orbit.style.removeProperty('--orbit-x');
      orbit.style.removeProperty('--orbit-y');
    };

    const listenerOptions = { passive: true, capture: true };
    window.addEventListener('pointermove', moveOrbit, listenerOptions);
    window.addEventListener('mousemove', moveOrbit, listenerOptions);
    window.addEventListener('blur', resetOrbit);
    document.documentElement.addEventListener('pointerleave', resetOrbit);
    return () => {
      window.removeEventListener('pointermove', moveOrbit, true);
      window.removeEventListener('mousemove', moveOrbit, true);
      window.removeEventListener('blur', resetOrbit);
      resetOrbit();
      document.documentElement.removeEventListener('pointerleave', resetOrbit);
    };
  }, [loggedIn, animate]);

  const sendCode = async (): Promise<void> => {
    if (!emailFormatValid || inFlight.current || completed) return;
    inFlight.current = true;
    setAction('send');
    setError('');
    try {
      const address = email.trim().toLowerCase();
      await session.post('/api/auth/register/request-code', { email: address });
      codeFocus.current = 'sent';
      setSentEmail(address);
      setVerificationCode('');
    } catch (cause) {
      setError(friendlyError((cause as { status?: number }).status ?? 0, cause instanceof Error ? cause.message : '', activeMode));
    } finally {
      inFlight.current = false;
      setAction(null);
    }
  };

  const submit = async (code = verificationCode): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction('submit');
    setError('');
    let accountReady = completed;
    try {
      if (!emailFormatValid) throw new Error('请输入有效的邮箱地址');
      try { globalThis.localStorage?.setItem(REMEMBER_SESSION_KEY, String(remember)); } catch { /* ignore */ }
      if (activeMode === 'register' && !completed) {
        if (!name.trim()) throw new Error('请填写显示名称');
        if (password.length < 8) throw new Error('密码至少 8 位');
        if (!passwordHasLettersAndDigits) throw new Error('密码需同时包含字母和数字');
        if (password !== confirm) throw new Error('两次输入的密码不一致');
        if (!codeSent) throw new Error('请先发送邮箱验证码');
        if (code.length !== 6) throw new Error('请输入完整的 6 位验证码');
        if (!agreedTerms) throw new Error('请先阅读并勾选同意《注册须知与免责声明》');
        await session.post('/api/auth/register/complete', { email: email.trim(), name: name.trim(), password, code });
        accountReady = true;
        setCompleted(true);
      }
      await session.login(email.trim(), password);
      setLoggedIn(true);
      onSuccess?.();
    } catch (cause) {
      const status = (cause as { status?: number }).status ?? 0;
      if (!accountReady && codeSent && status === 400 && cause instanceof Error && cause.message.includes('验证码')) {
        codeFocus.current = 'retry';
      }
      setError(accountReady
        ? '邮箱已验证，暂时无法自动登录。请点击重试登录，或前往登录页。'
        : friendlyError(status, cause instanceof Error ? cause.message : '', activeMode));
    } finally {
      inFlight.current = false;
      setAction(null);
    }
  };

  const logout = async (): Promise<void> => {
    setAction('submit');
    try {
      await session.logout();
      try { writeCurrentTeam(globalThis.localStorage ?? null, null); } catch { /* ignore */ }
      setLoggedIn(false);
      setError('');
    } finally {
      setAction(null);
    }
  };

  if (loggedIn) {
    return (
      <section className="auth-split auth-session" data-testid="auth-page">
        <div className="auth-panel">
          <div className="auth-panel__inner">
            <AuthIdentity />
            <h1>已登录</h1>
            <p className="auth-sub">{allowRegister ? '你可以继续使用工作区。' : '你可以继续访问管理后台。'}</p>
            {onSuccess && (
              <button type="button" className="auth-submit" onClick={onSuccess}>
                {allowRegister ? '进入工作区' : '进入管理后台'} <span aria-hidden="true">→</span>
              </button>
            )}
            <p className="auth-switch">
              <button type="button" data-testid="auth-logout" disabled={busy} onClick={() => void logout()}>退出登录</button>
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="auth-split" data-testid="auth-page">
      <section className="auth-panel" aria-labelledby="auth-title">
        <div className="auth-panel__inner">
          <AuthIdentity />
          <h1 id="auth-title">
            {activeMode === 'register' ? '创建你的账号' : allowRegister ? '登录工作区' : '登录管理后台'}
          </h1>
          <p className="auth-sub">
            {activeMode === 'register'
              ? '使用邮箱验证码完成注册。'
              : allowRegister
                ? '使用你的 daxe 账号继续。'
                : '仅限管理员账号登录。'}
          </p>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset className="auth-fields" disabled={busy}>
              {activeMode === 'register' && (
                <label className="auth-field">
                  <span>姓名</span>
                  <input
                    value={name}
                    data-testid="auth-name"
                    autoComplete="name"
                    required
                    placeholder="你的名字"
                    readOnly={completed}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
              )}
              <div className="auth-field">
                <label htmlFor="auth-email">邮箱</label>
                <div className="auth-email-row">
                  <input id="auth-email"
                    type="email"
                    value={email}
                    readOnly={completed}
                    data-testid="auth-email"
                    autoComplete="email"
                    required
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="you@example.com"
                    aria-invalid={showEmailFeedback && !emailFormatValid}
                    aria-describedby={showEmailFeedback ? 'auth-email-feedback' : undefined}
                    onFocus={() => setEmailFocused(true)}
                    onBlur={() => {
                      setEmailFocused(false);
                      setEmailTouched(true);
                    }}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      if (event.target.value.trim().toLowerCase() !== sentEmail) {
                        setSentEmail('');
                        setVerificationCode('');
                      }
                    }}
                  />
                  {activeMode === 'register' && !completed && (
                    <button type="button" className="auth-send-code" data-testid="auth-send-code" disabled={!emailFormatValid} onClick={() => void sendCode()}>
                      {action === 'send' ? '发送中…' : codeSent ? '重新发送' : '发送验证码'}
                    </button>
                  )}
                </div>
                {showEmailFeedback && (
                  <small
                    className={`auth-email-feedback ${emailFormatValid ? 'is-valid' : 'is-invalid'}`}
                    data-testid="auth-email-feedback" id="auth-email-feedback"
                    role="status"
                  >
                    {emailFormatValid ? '邮箱格式正确' : '请输入有效的邮箱地址'}
                  </small>
                )}
              </div>
              {activeMode === 'register' && !completed && (
                <label className="auth-field">
                  <span>邮箱验证码</span>
                  <input
                    className="auth-code-input"
                    ref={codeField}
                    value={verificationCode}
                    data-testid="auth-verification-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    aria-describedby={codeSent ? 'auth-code-hint' : undefined}
                    disabled={!codeSent}
                    placeholder="输入邮件中的 6 位验证码"
                    onChange={(event) => {
                      const code = event.target.value.replace(/\D/g, '').slice(0, 6);
                      setVerificationCode(code);
                      if (code.length === 6 && codeSent && validDetails && agreedTerms) void submit(code);
                    }}
                  />
                  {codeSent && <small className="auth-code-hint" role="status" id="auth-code-hint">验证码已发送，10 分钟内有效。</small>}
                </label>
              )}
              <label className="auth-field">
                <span>密码</span>
                <input
                  type="password"
                  required
                  value={password}
                  data-testid="auth-password"
                  autoComplete={activeMode === 'register' ? 'new-password' : 'current-password'}
                  placeholder={activeMode === 'register' ? '至少 8 位，含字母和数字' : '输入密码'}
                  readOnly={completed}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              {activeMode === 'register' && !completed && (
                <label className="auth-field">
                  <span>确认密码</span>
                  <input
                    type="password"
                    required
                    value={confirm}
                    data-testid="auth-confirm"
                    autoComplete="new-password"
                    placeholder="再次输入密码"
                    onChange={(event) => setConfirm(event.target.value)}
                  />
                </label>
              )}

              <label className="auth-remember">
                <input
                  type="checkbox"
                  checked={remember}
                  data-testid="auth-remember"
                  onChange={(event) => {
                    setRemember(event.target.checked);
                    try { globalThis.localStorage?.setItem(REMEMBER_SESSION_KEY, String(event.target.checked)); } catch { /* ignore */ }
                  }}
                />
                保持登录状态
              </label>

              {activeMode === 'register' && !completed && (
                <div className="auth-terms">
                  <label className="auth-remember auth-terms__check">
                    <input
                      type="checkbox"
                      checked={agreedTerms}
                      data-testid="auth-agree-terms"
                      onChange={(event) => setAgreedTerms(event.target.checked)}
                    />
                    <span>
                      我已阅读并同意
                      <button
                        type="button"
                        className="auth-terms__link"
                        data-testid="auth-terms-toggle"
                        onClick={(event) => {
                          event.preventDefault();
                          setTermsOpen((open) => !open);
                        }}
                      >
                        《注册须知与免责声明》
                      </button>
                    </span>
                  </label>
                  {termsOpen && (
                    <div className="auth-terms__box" data-testid="auth-terms-box" role="region" aria-label="注册须知与免责声明">
                      <p><strong>注册须知：</strong>请使用本人真实有效邮箱注册并妥善保管账号密码及本机接入的智能体 API 密钥与本地工作目录权限。</p>
                      <p><strong>免责声明：</strong>Daxe 为本地优先的多智能体协同工具，智能体自动生成的代码、命令执行与修改结果均需由用户自行核对与验收；因第三方模型输出、网络波动或未授权操作造成的损失，平台不承担连带责任。</p>
                    </div>
                  )}
                </div>
              )}

              <button type="submit" className="auth-submit" data-testid="auth-submit" disabled={activeMode === 'register' && !completed && !agreedTerms}>
                {action === 'submit' ? '处理中…' : activeMode === 'register' ? (completed ? '重试登录' : '注册并登录') : '登录'}
                <span aria-hidden="true">→</span>
              </button>
            </fieldset>
          </form>

          {error && (
            <p role="alert" className="auth-error" data-testid="auth-error">
              {error}
            </p>
          )}

          {(allowRegister || onSkip) && (
            <div className="auth-footer">
              {allowRegister && (
                <p className="auth-switch">
                  {activeMode === 'register' ? (
                    <>
                      已有账号？
                      <button type="button" onClick={() => onSwitchMode?.('login')} data-testid="auth-to-login">去登录</button>
                    </>
                  ) : (
                    <>
                      没有账号？
                      <button type="button" onClick={() => onSwitchMode?.('register')} data-testid="auth-to-register">注册</button>
                    </>
                  )}
                </p>
              )}
              {onSkip && (
                <button type="button" className="auth-skip" onClick={onSkip} data-testid="auth-skip">先浏览工作区</button>
              )}
            </div>
          )}
        </div>
      </section>

      <aside className="auth-brand" aria-label="daxe 品牌介绍">
        <div className="auth-brand__card">
          <button type="button" className="auth-motion" onClick={() => setAnimate(value => !value)}>
            <span aria-hidden="true">{animate ? 'Ⅱ' : '▶'}</span>
            {animate ? '暂停动画' : '播放动画'}
          </button>
          <div className="auth-orbit" data-paused={!animate} aria-hidden="true">
            <div className="auth-orbit__city" ref={art}>
              <div className="auth-city__skyline" />
              <div className="auth-city__road" />
            </div>
            <div className="auth-orbit__rider">
              <PelicanCyclist />
            </div>
          </div>
          <div className="auth-brand__caption">
            <h2>多智能体协同工作台</h2>
            <p>分配事项、跟踪运行，在一个工作区完成评审。</p>
          </div>
        </div>
      </aside>
    </div>
  );
}
