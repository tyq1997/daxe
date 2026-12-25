import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-auth-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM 注册/登录：注册后验证码验证、重复邮箱友好提示', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/register',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { AuthPage } = await import(pathToFileURL(join(outDir, 'features/auth/AuthPage.js')).href);

  let loggedIn = false;
  const calls: string[] = [];
  const session = {
    hasSession: () => loggedIn,
    login: async (email: string, password: string) => {
      calls.push(`login:${email}:${password}`);
      loggedIn = true;
    },
    logout: async () => {
      calls.push('logout');
      loggedIn = false;
    },
    restore: async () => loggedIn,
    get: async () => ({}),
    post: async (path: string, body: object) => {
      calls.push(`${path}:${JSON.stringify(body)}`);
      return {};
    },
    patch: async () => ({}),
    del: async () => undefined,
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  let successes = 0;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => {
      root.render(
        createElement(AuthPage, {
          mode: 'register',
          session: session as never,
          onSuccess: () => {
            successes += 1;
          },
        }),
      );
    });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }

  const orbit = container.querySelector<HTMLElement>('.auth-orbit__city')!;
  assert.ok(container.querySelector('.auth-orbit__rider .auth-cyclist'));
  assert.equal(orbit.querySelector('.auth-cyclist'), null, '骑手独立于跟动背景');
  const moveOverForm = new window.MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 60 });
  Object.defineProperty(moveOverForm, 'pointerType', { value: 'mouse' });
  container.querySelector('[data-testid="auth-email"]')!.dispatchEvent(moveOverForm);
  assert.ok(parseFloat(orbit.style.getPropertyValue('--orbit-x')) < -40, '左侧表单区域带动城市背景向左');
  container.querySelector('.auth-brand h2')!.dispatchEvent(
    new window.MouseEvent('mousemove', { bubbles: true, clientX: window.innerWidth - 20, clientY: 480 }),
  );
  assert.ok(parseFloat(orbit.style.getPropertyValue('--orbit-x')) > 40, '右侧文字区域带动城市背景向右');
  window.document.documentElement.dispatchEvent(new window.Event('pointerleave'));
  assert.equal(orbit.style.getPropertyValue('--orbit-x'), '', '离开窗口后恢复居中');

  const toggle = container.querySelector<HTMLButtonElement>('.auth-motion')!;
  toggle.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(orbit.parentElement?.dataset.paused, 'true');
  window.dispatchEvent(moveOverForm);
  assert.equal(orbit.style.getPropertyValue('--orbit-x'), '');
  toggle.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(orbit.parentElement?.dataset.paused, 'false');
  window.dispatchEvent(moveOverForm);
  assert.ok(parseFloat(orbit.style.getPropertyValue('--orbit-x')) < -40);

  const setInput = (selector: string, value: string): void => {
    const input = container.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };

  const sendCode = () => container.querySelector<HTMLButtonElement>('[data-testid="auth-send-code"]')!;
  container.querySelector<HTMLInputElement>('[data-testid="auth-email"]')!.focus();
  setInput('[data-testid="auth-email"]', 'alice@');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(container.querySelector('[data-testid="auth-email-feedback"]')?.textContent ?? '', /请输入有效/);
  assert.equal(sendCode().disabled, true);
  setInput('[data-testid="auth-email"]', 'alice@example.com');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(container.querySelector('[data-testid="auth-email-feedback"]')?.textContent ?? '', /邮箱格式正确/);
  sendCode().click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(calls, ['/api/auth/register/request-code:{"email":"alice@example.com"}']);
  assert.equal(successes, 0);
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="auth-verification-code"]')?.disabled, false);
  setInput('[data-testid="auth-name"]', 'Alice');
  setInput('[data-testid="auth-password"]', 'password-123');
  setInput('[data-testid="auth-confirm"]', 'password-123');
  assert.ok(container.querySelector('.auth-brand'), '桌面右侧品牌大卡存在');
  assert.ok(container.querySelector('[data-testid="auth-remember"]'), '记住会话开关存在');
  const agreeTerms = container.querySelector<HTMLInputElement>('[data-testid="auth-agree-terms"]')!;
  const submitBtn = container.querySelector<HTMLButtonElement>('[data-testid="auth-submit"]')!;
  assert.ok(agreeTerms, '注册页应展示须知与免责声明勾选框');
  assert.equal(agreeTerms.checked, false);
  assert.equal(submitBtn.disabled, true, '未勾选注册须知与免责声明时禁止注册');
  container.querySelector<HTMLButtonElement>('[data-testid="auth-terms-toggle"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(container.querySelector('[data-testid="auth-terms-box"]'), '点击后应展开注册须知与免责声明内容');
  agreeTerms.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(submitBtn.disabled, false, '勾选后注册按钮应可用');
  setInput('[data-testid="auth-verification-code"]', '123456');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(calls.slice(1), [
    '/api/auth/register/complete:{"email":"alice@example.com","name":"Alice","password":"password-123","code":"123456"}',
    'login:alice@example.com:password-123',
  ]);
  assert.equal(successes, 1, '输入第六位后自动登录并调用工作台跳转');

  // 重复邮箱：重新注册触发 409 → 友好提示
  root.unmount();
  const emailError = Object.assign(new Error('conflict'), { status: 409 });
  const failing = {
    ...session,
    hasSession: () => false,
    post: async () => {
      throw emailError;
    },
  };
  const container2 = window.document.createElement('div');
  window.document.body.append(container2);
  const root2 = createRoot(container2);
  root2.render(createElement(AuthPage, { mode: 'register', session: failing as never }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const set2 = (selector: string, value: string): void => {
    const input = container2.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  set2('[data-testid="auth-name"]', 'Alice');
  set2('[data-testid="auth-email"]', 'alice@example.com');
  set2('[data-testid="auth-password"]', 'password-123');
  set2('[data-testid="auth-confirm"]', 'password-123');
  await new Promise((resolve) => setTimeout(resolve, 40));
  container2.querySelector<HTMLButtonElement>('[data-testid="auth-send-code"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(container2.textContent ?? '', /该邮箱已注册/, '409 转友好提示');

  root2.unmount();

  // admin 子域仅登录模式（allowRegister=false）：即使传 mode=register 也强制渲染登录，隐藏注册链接与注册表单字段
  const loginCalls: string[] = [];
  const adminSession = {
    ...session,
    hasSession: () => false,
    login: async (email: string, password: string) => {
      loginCalls.push(`${email}:${password}`);
    },
  };
  const container3 = window.document.createElement('div');
  window.document.body.append(container3);
  const root3 = createRoot(container3);
  let adminLoggedIn = 0;
  root3.render(
    createElement(AuthPage, {
      mode: 'register',
      allowRegister: false,
      session: adminSession as never,
      onSuccess: () => {
        adminLoggedIn += 1;
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(container3.querySelector('[data-testid="auth-to-register"]'), null, '应隐藏注册入口链接');
  assert.equal(container3.querySelector('[data-testid="auth-name"]'), null, '不应渲染注册姓名字段');
  assert.equal(container3.querySelector('[data-testid="auth-send-code"]'), null, '不应渲染发送验证码按钮');
  assert.equal(container3.querySelector('[data-testid="auth-agree-terms"]'), null, '不应渲染注册协议勾选');
  assert.match(container3.querySelector('#auth-title')?.textContent ?? '', /登录管理后台/);

  const set3 = (selector: string, value: string): void => {
    const input = container3.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  set3('[data-testid="auth-email"]', 'admin@daxe.online');
  set3('[data-testid="auth-password"]', 'AdminPass123!');
  await new Promise((resolve) => setTimeout(resolve, 20));
  container3.querySelector<HTMLButtonElement>('[data-testid="auth-submit"]')!.click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(loginCalls, ['admin@daxe.online:AdminPass123!']);
  assert.equal(adminLoggedIn, 1);

  root3.unmount();
});
