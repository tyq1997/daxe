import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser, type Page } from 'playwright';
import { buildApp } from '../../app.ts';

const OPEN_ENV = { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' };
const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');
const REPO_NODE_MODULES = join(REPO_ROOT, 'node_modules');
const MCP_CLI = join(REPO_ROOT, 'packages', 'mcp-server', 'src', 'cli.ts');

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows 上被结束中的子进程延迟占用时允许残留临时目录
    }
  });
  return dir;
}

interface McpToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent: Record<string, unknown>;
}

/** 通过真实 stdio JSON-RPC 与 daex-mcp 进程通信的最小 MCP 客户端。 */
class McpStdioAgent {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 1;
  private stderr = '';
  private closed = false;

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, ['--import', 'tsx', MCP_CLI], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let message: {
        id?: number | string | null;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return;
      }
      if (typeof message.id !== 'number') return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(message.id);
      if (message.error) {
        waiter.reject(
          new Error(`JSON-RPC ${message.error.code ?? ''}: ${message.error.message ?? '未知错误'}`),
        );
      } else {
        waiter.resolve((message.result ?? {}) as Record<string, unknown>);
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-8_000);
    });
    this.child.once('exit', (code, signal) => {
      this.closed = true;
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `daex-mcp 进程提前退出 code=${String(code)} signal=${String(signal)} stderr=${this.stderr}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  private request(
    method: string,
    params?: unknown,
    timeoutMs = 180_000,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error(`daex-mcp 已退出：${this.stderr}`));
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(
          new Error(`MCP 请求超时：${method} ${JSON.stringify(params)} stderr=${this.stderr}`),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'tan-11269-e2e-agent', version: '1.0.0' },
    });
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
    );
  }

  async listTools(): Promise<Array<{ name: string; description: string; inputSchema: unknown }>> {
    const result = await this.request('tools/list');
    return (result['tools'] ?? []) as Array<{
      name: string;
      description: string;
      inputSchema: unknown;
    }>;
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const result = await this.request('tools/call', { name, arguments: args });
    const toolResult = result as unknown as McpToolResult;
    if (toolResult.isError) {
      throw new Error(`MCP 工具 ${name} 失败：${toolResult.content?.[0]?.text ?? '未知错误'}`);
    }
    return toolResult;
  }

  close(): void {
    try {
      this.child.stdin.end();
    } catch {
      // 已关闭
    }
    if (!this.closed) {
      this.child.kill();
    }
  }
}

async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${path}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = await probe();
    if (done(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`等待超时：${label}；最后一次结果=${JSON.stringify(last).slice(0, 2000)}`);
    }
    await delay(250);
  }
}

async function preauthorizeWriteTools(
  baseUrl: string,
  sessionId: string,
  toolNames: readonly string[],
): Promise<void> {
  for (const tool of toolNames) {
    const evaluated = await postJson(baseUrl, '/api/mcp-policy/evaluate', {
      tool,
      args: {},
      sessionId,
    });
    if (evaluated['decision'] === 'confirm' && typeof evaluated['confirmationId'] === 'string') {
      const confirmationId = evaluated['confirmationId'];
      await postJson(
        baseUrl,
        `/api/mcp-policy/confirmations/${encodeURIComponent(confirmationId)}/decision`,
        { decision: 'session_allow', actor: 'tan-11269-acceptance-setup' },
      );
    }
  }
}

function imageContent(result: McpToolResult): { data: string; mimeType: string } {
  const image = result.content.find((block) => block.type === 'image');
  assert.ok(image?.data, 'studio_capture_preview 必须返回 image content');
  const mimeType = image.mimeType ?? 'image/png';
  assert.ok(mimeType.startsWith('image/'), `image mimeType 非法：${mimeType}`);
  return { data: image.data, mimeType };
}

async function launchPreviewBrowser(): Promise<Browser> {
  let lastError: unknown;
  for (const channel of [undefined, 'chrome', 'msedge'] as const) {
    try {
      return await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `无法启动 Playwright 浏览器（bundled/chrome/msedge 都不可用）：${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

test('E2E：已授权智能体通过真实 daex-mcp stdio 完成 读批注/报错 → 修代码 → 查错归零 → 截图 → 核销', async (t) => {
  const root = makeTempDir(t, 'daex-studio-mcp-e2e-');
  const targetDir = join(root, 'site');
  const dbDir = join(root, 'db');
  mkdirSync(dbDir, { recursive: true });
  const app = buildApp({
    env: { ...OPEN_ENV, DAEX_DB_PATH: join(dbDir, 'daex.db') },
    studioScaffolder: { allowedRoots: [root] },
    studio: { idleSweepIntervalMs: 0 },
  });
  let baseUrl = '';
  let agent: McpStdioAgent | null = null;
  let browser: Browser | null = null;
  let previewPage: Page | null = null;

  t.after(async () => {
    await previewPage?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    agent?.close();
    await app.close();
  });

  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const mcpSessionId = `tan11269-e2e-${Date.now().toString(36)}`;

  // 模拟用户在已接入的 MCP 会话中一次性授予写工具会话权限；后续闭环无需再人工干预。
  await preauthorizeWriteTools(baseUrl, mcpSessionId, [
    'studio_create_project',
    'studio_start_preview',
    'studio_stop_preview',
    'studio_resolve_annotation',
    'studio_save_project_as_template',
    'studio_build_project',
  ]);

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv['DAEX_MCP_POLICY'];
  delete childEnv['DAEX_RUN_ID'];
  delete childEnv['DAEX_TOKEN'];
  delete childEnv['AUTH_TOKEN'];
  Object.assign(childEnv, {
    NODE_ENV: 'development',
    DAEX_API_URL: baseUrl,
    DAEX_MCP_SESSION: mcpSessionId,
    DAEX_AGENT_ID: 'tan-11269-e2e-agent',
  });
  agent = new McpStdioAgent(childEnv);
  await agent.initialize();

  // 1) 发现工具：13 个 Studio 工具全部可见。
  const discovered = (await agent.listTools())
    .filter((tool) => tool.name.startsWith('studio_'))
    .map((tool) => tool.name);
  assert.equal(discovered.length, 13, `Studio 工具发现数量异常：${discovered.join(', ')}`);
  assert.ok(discovered.includes('studio_capture_preview'));
  assert.ok(discovered.includes('studio_resolve_annotation'));

  // 2) 用内置模板真实脚手架创建项目；补上工作区依赖链接（测试替身，不依赖网络安装）。
  const templates = await agent.call('studio_list_templates', {
    projectType: 'web',
    sourceType: 'builtin',
  });
  assert.ok(
    (templates.structuredContent['items'] as Array<{ id: string }>).some(
      (item) => item.id === 'web-static-vite',
    ),
  );
  const env = await agent.call('studio_check_env', {});
  assert.equal(typeof env.structuredContent['ok'], 'boolean');

  const created = await agent.call('studio_create_project', {
    projectName: 'Studio 验收页',
    targetDir,
    templateId: 'web-static-vite',
    packageManager: 'npm',
    variables: {
      projectTitle: 'Studio 验收页',
      projectDescription: 'TAN-11269 MCP 自主视觉验收闭环',
      accentLabel: '立即执行',
    },
    checkEnv: false,
    initGit: false,
    installDeps: false,
    writeProjectMemory: false,
  });
  const studioProject = created.structuredContent['studioProject'] as {
    id: string;
    workspacePath: string;
  };
  assert.ok(studioProject.id, 'studio_create_project 必须返回已注册的 Studio 项目');
  assert.equal(realpathSync.native(studioProject.workspacePath), realpathSync.native(targetDir));
  symlinkSync(
    REPO_NODE_MODULES,
    join(targetDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const projectId = studioProject.id;

  const projectDetail = await agent.call('studio_get_project', { projectId });
  assert.match(
    String((projectDetail.structuredContent['rules'] as { excerpt: string }).excerpt),
    /AI 自主验证闭环/,
  );
  const projectScripts = projectDetail.structuredContent['scripts'] as Record<string, string>;
  assert.ok(projectScripts['dev'], 'studio_get_project 应返回 scripts');

  // 3) 预置一条真实运行报错（页面模块顶层 throw）和一条页面元素批注。
  const mainTsPath = join(targetDir, 'src', 'main.ts');
  const indexHtmlPath = join(targetDir, 'index.html');
  const mainSource = readFileSync(mainTsPath, 'utf8');
  writeFileSync(
    mainTsPath,
    `${mainSource}\nthrow new Error('E2E seeded runtime failure');\n`,
    'utf8',
  );
  assert.ok(readFileSync(indexHtmlPath, 'utf8').includes('立即执行'));
  const seededAnnotation = await postJson(
    baseUrl,
    `/api/studio/projects/${encodeURIComponent(projectId)}/annotations`,
    {
      route: '/',
      severity: 'blocker',
      comment: '主按钮文案应为「立即体验」，当前为「立即执行」。请修复后重新截图确认没有白屏。',
      authorType: 'user',
      element: {
        elementPath: 'button#run-btn',
        tagName: 'button',
        id: 'run-btn',
        classNames: ['btn', 'btn-primary'],
        textPreview: '立即执行',
        componentStack: [],
        computedStyle: {},
        boundingBox: { x: 200, y: 320, width: 120, height: 40 },
        route: '/',
      },
    },
  );
  const annotationId = seededAnnotation['id'] as string;
  assert.ok(annotationId);

  const started = await agent.call('studio_start_preview', { projectId });
  const startedSession = started.structuredContent['session'] as { id: string; phase: string };
  assert.ok(startedSession.id);
  assert.equal(startedSession.phase, 'ready');
  const previewTarget = started.structuredContent['previewTarget'] as { url: string };
  assert.ok(previewTarget.url.startsWith('http://127.0.0.1:'));

  // 模拟用户在 Daxe 中保持预览页打开：真实浏览器加载页面，桥接脚本上报运行错误并接收 HMR。
  browser = await launchPreviewBrowser();
  previewPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await previewPage.goto(previewTarget.url, { waitUntil: 'domcontentloaded' });

  // 4) 智能体自主读取批注与报错。
  const pendingBefore = await agent.call('studio_list_annotations', {
    projectId,
    status: 'pending',
  });
  const pendingItems = pendingBefore.structuredContent['items'] as Array<{
    id: string;
    comment: string;
    element: { textPreview?: string; id?: string };
  }>;
  assert.ok(pendingItems.some((item) => item.id === annotationId));
  const annotation = pendingItems.find((item) => item.id === annotationId)!;
  const desiredLabel = /应为「([^」]+)」/.exec(annotation.comment)?.[1];
  assert.ok(desiredLabel, '批注应包含目标按钮文案');
  assert.equal(annotation.element['textPreview'], '立即执行');

  const errorsBefore = await waitFor(
    '页面真实运行错误上报',
    () => agent!.call('studio_get_errors', { projectId }),
    (value) => Number(value.structuredContent['errorCount'] ?? 0) >= 1,
  );
  const seededErrorItems = errorsBefore.structuredContent['items'] as Array<{
    source?: string;
    message?: string;
  }>;
  assert.ok(
    seededErrorItems.some(
      (item) =>
        item.source === 'runtime' && String(item.message).includes('E2E seeded runtime failure'),
    ),
    `必须采集到预置的页面运行报错：${JSON.stringify(seededErrorItems).slice(0, 1200)}`,
  );

  const readyBefore = await agent.call('studio_get_status', { projectId });
  assert.equal(readyBefore.structuredContent['ready'], true);
  assert.equal(readyBefore.structuredContent['hmrReady'], true);

  // 5) 智能体按批注修代码：改按钮文案 + 移除顶层 throw。
  const htmlBefore = readFileSync(indexHtmlPath, 'utf8');
  const htmlAfter = htmlBefore.replace('立即执行', desiredLabel);
  assert.notEqual(htmlAfter, htmlBefore, '批注对应文案必须存在于源码中');
  writeFileSync(indexHtmlPath, htmlAfter, 'utf8');
  const fixedMain = readFileSync(mainTsPath, 'utf8').replace(
    "\nthrow new Error('E2E seeded runtime failure');\n",
    '\n',
  );
  writeFileSync(mainTsPath, fixedMain, 'utf8');

  // 6) 等 HMR/整页重载就绪 → 确认错误归零。
  const readyAfter = await waitFor(
    'HMR 就绪',
    () => agent!.call('studio_get_status', { projectId }),
    (value) =>
      value.structuredContent['ready'] === true && value.structuredContent['hmrReady'] === true,
  );
  assert.equal(readyAfter.structuredContent['phase'], 'ready');
  const errorsAfter = await waitFor(
    '修复后错误归零',
    () => agent!.call('studio_get_errors', { projectId }),
    (value) => Number(value.structuredContent['errorCount'] ?? -1) === 0,
  );
  assert.equal(errorsAfter.structuredContent['errorCount'], 0);
  assert.equal(errorsAfter.structuredContent['total'], 0);

  // 页面上也必须实际生效且不是白屏/横向溢出。
  await previewPage.waitForFunction(
    (expected) =>
      (
        globalThis as {
          document?: {
            querySelector: (selector: string) => { textContent?: string | null } | null;
          };
        }
      ).document
        ?.querySelector('#run-btn')
        ?.textContent?.trim() === expected,
    desiredLabel,
    { timeout: 20_000 },
  );
  const pageFacts = await previewPage.evaluate(() => {
    const doc = (
      globalThis as unknown as {
        document: {
          querySelector: (
            selector: string,
          ) => { getBoundingClientRect: () => { width: number; height: number } } | null;
          body: { innerText: string };
          documentElement: { scrollWidth: number };
        };
        window: { innerWidth: number };
      }
    ).document;
    const button = doc.querySelector('#run-btn')?.getBoundingClientRect();
    return {
      bodyText: doc.body.innerText,
      scrollWidth: doc.documentElement.scrollWidth,
      innerWidth: (globalThis as unknown as { window: { innerWidth: number } }).window.innerWidth,
      buttonWidth: button?.width ?? 0,
      buttonHeight: button?.height ?? 0,
    };
  });
  assert.ok(pageFacts.bodyText.includes(desiredLabel));
  assert.equal(pageFacts.bodyText.includes('立即执行'), false);
  assert.ok(pageFacts.buttonWidth > 0 && pageFacts.buttonHeight > 0, '主按钮必须可见');
  assert.ok(
    pageFacts.scrollWidth <= pageFacts.innerWidth + 1,
    `页面存在横向溢出：${pageFacts.scrollWidth} > ${pageFacts.innerWidth}`,
  );

  // 7) 截图验收：MCP 返回可直接查看的 PNG image content。
  const captured = await agent.call('studio_capture_preview', {
    projectId,
    viewport: { width: 1280, height: 720 },
    channel: 'playwright-headless',
    includeImage: true,
  });
  const meta = captured.structuredContent as {
    assetId?: string;
    width?: number;
    height?: number;
    channel?: string;
    mimeType?: string;
  };
  assert.ok(meta.assetId);
  assert.equal(meta.channel, 'playwright-headless');
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 720);
  const snapshot = imageContent(captured);
  assert.equal(snapshot.mimeType, 'image/png');
  const png = Buffer.from(snapshot.data, 'base64');
  assert.ok(png.length > 1000, '截图内容过小，疑似空图');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const screenshotPath = process.env['TAN11269_SCREENSHOT_PATH'];
  if (screenshotPath) {
    mkdirSync(resolve(screenshotPath, '..'), { recursive: true });
    writeFileSync(screenshotPath, png);
  }

  // 真实页面内容验收：用刚修复的预览页确认按钮文案与排版目标（非白屏）。
  const page = await fetch(previewTarget.url);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.ok(pageHtml.includes(desiredLabel));
  assert.equal(pageHtml.includes('立即执行'), false);

  // 8) 核销批注并回读确认。
  const resolved = await agent.call('studio_resolve_annotation', {
    annotationId,
    resolutionNote: `已按批注将主按钮文案改为「${desiredLabel}」并移除页面运行错误；studio_get_errors errorCount=0，截图复核通过。`,
  });
  assert.equal(resolved.structuredContent['status'], 'resolved');
  const pendingAfter = await agent.call('studio_list_annotations', {
    projectId,
    status: 'pending',
  });
  assert.equal((pendingAfter.structuredContent['items'] as unknown[]).length, 0);
  const resolvedAfter = await agent.call('studio_list_annotations', {
    projectId,
    status: 'resolved',
  });
  assert.ok(
    (resolvedAfter.structuredContent['items'] as Array<{ id: string }>).some(
      (item) => item.id === annotationId,
    ),
  );

  // 9) 模板沉淀与生产构建也走真实 MCP/REST；收尾停预览。
  const saved = await agent.call('studio_save_project_as_template', {
    projectId,
    name: `Studio 验收模板 ${Date.now()}`,
    visibility: 'private',
    changelog: 'TAN-11269 E2E 自动沉淀',
  });
  assert.ok((saved.structuredContent['template'] as { id: string }).id);

  const built = await agent.call('studio_build_project', { projectId });
  const buildResult = built.structuredContent as {
    ok?: boolean;
    adapterId?: string;
    outputDir?: string;
    diagnostics?: unknown[];
    logs?: string[];
  };
  assert.equal(
    buildResult.ok,
    true,
    `构建应成功：diagnostics=${JSON.stringify(buildResult.diagnostics)} logs=${JSON.stringify(buildResult.logs)?.slice(0, 1500)}`,
  );
  assert.equal(buildResult.adapterId, 'vite-web');
  assert.equal(buildResult.outputDir, 'dist');
  assert.ok(existsSync(join(targetDir, 'dist', 'index.html')));

  const stopped = await agent.call('studio_stop_preview', { projectId });
  assert.equal(stopped.structuredContent['stoppedCount'], 1);
});
