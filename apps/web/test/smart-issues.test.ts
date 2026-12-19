import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

function setupDom(initialHash = '#/smart-issues') {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <nav class="sidebar">
        <a class="nav-item" href="#/smart-issues" data-nav="智能新建事项" data-nav-scope="workspace" data-nav-key="smart-issues">
          <span class="nav-label">智能新建事项</span>
        </a>
        <a class="nav-item" href="#/issues" data-nav="我的事项" data-nav-scope="workspace" data-nav-key="my-issues">
          <span class="nav-label">我的事项</span>
        </a>
      </nav>
      <div id="root"></div>
    </body></html>`,
    { url: `http://localhost/${initialHash}` },
  );
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement as unknown as typeof HTMLTextAreaElement;
  globalThis.HTMLInputElement = window.HTMLInputElement as unknown as typeof HTMLInputElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement as unknown as typeof HTMLSelectElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.location = window.location as unknown as Location;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return { dom, window, container: window.document.querySelector<HTMLElement>('#root')! };
}

const flush = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

test('SmartIssues：实时 SSE 流式展示、卸载切页不中断、重挂完整恢复且侧栏蓝点正确切换', async () => {
  const { window, container } = setupDom('#/smart-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const {
    configureSmartStoreTransport,
    resetSmartStoreForTests,
    syncNavSmartIssuesIndicator,
    updateSmartTeamState,
  } = await import('../src/features/issues/smart-store.ts');
  const { SmartIssues } = await import('../src/features/issues/SmartIssues.tsx');

  resetSmartStoreForTests();
  window.localStorage.clear();

  let enqueueEvent!: (chunk: string) => void;
  let closeStream!: () => void;
  let cancelled = false;
  const plan = {
    size: 'local' as const,
    issues: [{
      title: '修复生成草案 500 报错',
      development: '将异常转为 AppError',
      tests: '补充集成测试',
      acceptance: '无 500 返回',
      milestone: 'S2 交付',
      dependsOn: [],
      candidate: 1,
      reason: '匹配',
    }],
  };

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/smart-issues/team-1')) {
      return Response.json({ projects: [{ id: 'proj-1', name: 'daxe' }] });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({ items: [{ agentId: 'agent-agy', status: 'idle' }] });
    }
    if (url.includes('/api/agents')) {
      return Response.json({
        items: [{ id: 'agent-agy', name: '反重力', adapterType: 'antigravity', enabled: true, status: 'idle', source: 'local' }],
      });
    }
    if (url.includes('/models/agent-agy')) {
      return Response.json({ models: [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }] });
    }
    if (url.endsWith('/preview-jobs')) {
      assert.equal(JSON.parse(String(init?.body)).detailMode, 'detailed');
      return new Response(JSON.stringify({
        jobId: 'smart-job-1',
        status: 'running',
        stage: 'context',
        stageCompleted: { context: false, analyze: false, assemble: false },
        createdAt: new Date().toISOString(),
      }), { status: 202, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/preview-jobs/smart-job-1/stream')) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          enqueueEvent = (chunk: string) => controller.enqueue(encoder.encode(chunk));
          closeStream = () => controller.close();
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ seq: 1, type: 'stage', stage: 'context', stageCompleted: { context: false, analyze: false, assemble: false }, at: new Date().toISOString() })}\n\n` +
            `data: ${JSON.stringify({ seq: 2, type: 'session', sessionId: 'agy-sess-9', at: new Date().toISOString() })}\n\n` +
            `data: ${JSON.stringify({ seq: 3, type: 'thinking', text: '正在分析 SmartIssues 上下文…', at: new Date().toISOString() })}\n\n` +
            `data: ${JSON.stringify({ seq: 4, type: 'tool', toolName: 'read_file', toolStatus: 'done', durationMs: 42, at: new Date().toISOString() })}\n\n` +
            `data: ${JSON.stringify({ seq: 5, type: 'delta', text: '拟拆分为 1 个局部改进事项', at: new Date().toISOString() })}\n\n`,
          ));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.includes('/preview-jobs/smart-job-1/cancel') && init?.method === 'POST') {
      cancelled = true;
      return Response.json({ jobId: 'smart-job-1', status: 'cancelled' });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  globalThis.fetch = mockFetch;
  configureSmartStoreTransport({ fetchImpl: mockFetch });

  try {
    let root = createRoot(container);
    root.render(createElement(SmartIssues, { teams: [{ id: 'team-1', name: '核心团队' }], current: 'team-1' }));
    await flush(80);

    // 填写需求描述并附加测试附件
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    assert.ok(textarea, '应渲染需求描述框');
    updateSmartTeamState('team-1', {
      requirement: '修复智能新建事项生成草案 500 并支持流式输出',
      attachments: [{ id: 'att-1', name: 'design.md', mimeType: 'text/markdown', size: 128, base64: 'IyBkZXNpZ24=' }],
    });
    await flush(50);

    // 等待异步项目、智能体与模型目录加载就绪
    let genBtn: HTMLButtonElement | undefined;
    for (let i = 0; i < 40; i++) {
      genBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('生成草案'));
      if (genBtn && !genBtn.disabled) break;
      await flush(30);
    }
    assert.ok(genBtn && !genBtn.disabled, '生成草案按钮应可用');
    genBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await flush(80);

    // 验证实时流卡片渲染出思考、工具、输出与吸顶状态条
    assert.ok(container.querySelector('.si-bg-banner'), '应显示吸顶后台状态条');
    assert.match(container.textContent ?? '', /正在分析 SmartIssues 上下文/);
    assert.match(container.textContent ?? '', /read_file/);
    assert.match(container.textContent ?? '', /拟拆分为 1 个局部改进事项/);
    assert.match(container.textContent ?? '', /agy-sess-9/);

    // 模拟切页到 #/issues 并卸载组件
    window.location.hash = '#/issues';
    root.unmount();
    syncNavSmartIssuesIndicator();
    await flush(40);

    const navDotRunning = window.document.querySelector('[data-nav-key="smart-issues"] .si-nav__dot');
    assert.ok(navDotRunning?.classList.contains('is-running'), '后台生成中离开页面时侧栏应显示蓝色脉冲圆点');
    assert.equal(cancelled, false, '离开页面不应取消后台生成');

    // 后台继续完成并推送 done 事件
    enqueueEvent(
      `data: ${JSON.stringify({ seq: 6, type: 'done', stage: 'assemble', stageCompleted: { context: true, analyze: true, assemble: true }, result: { plan, milestones: ['S2 交付'] }, at: new Date().toISOString() })}\n\n`,
    );
    closeStream();
    await flush(60);

    const navDotDone = window.document.querySelector('[data-nav-key="smart-issues"] .si-nav__dot');
    assert.ok(navDotDone && !navDotDone.classList.contains('is-running'), '后台完成后未查看时侧栏应显示静态蓝点');

    // 切回 #/smart-issues 并重挂组件
    window.location.hash = '#/smart-issues';
    root = createRoot(container);
    root.render(createElement(SmartIssues, { teams: [{ id: 'team-1', name: '核心团队' }], current: 'team-1' }));
    await flush(80);

    assert.equal(window.document.querySelector('[data-nav-key="smart-issues"] .si-nav__dot'), null, '切回页面查看后应清除未读蓝点');
    assert.match(container.textContent ?? '', /修复生成草案 500 报错/, '切回后应保留已生成的草案');
    assert.match(container.textContent ?? '', /拟拆分为 1 个局部改进事项/, '切回后应保留实时流细节');

    // 清理草案回到表单态，验证需求文本与附件依然完整保留
    const clearBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('清空草案'));
    clearBtn?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await flush(40);
    assert.equal(container.querySelector<HTMLTextAreaElement>('textarea')?.value, '修复智能新建事项生成草案 500 并支持流式输出');
    assert.match(container.textContent ?? '', /design\.md/);

    root.unmount();
  } finally {
    resetSmartStoreForTests();
    window.close();
  }
});

test('SmartIssues：无回执结构化错误卡展示中文原因、尾部输出与重试入口', async () => {
  const { window, container } = setupDom('#/smart-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const {
    configureSmartStoreTransport,
    resetSmartStoreForTests,
    updateSmartTeamState,
  } = await import('../src/features/issues/smart-store.ts');
  const { SmartIssues } = await import('../src/features/issues/SmartIssues.tsx');

  resetSmartStoreForTests();
  window.localStorage.clear();

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/smart-issues/team-err')) {
      return Response.json({ projects: [{ id: 'proj-1', name: 'daxe' }] });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({ items: [{ agentId: 'agent-agy', status: 'idle' }] });
    }
    if (url.includes('/api/agents')) {
      return Response.json({
        items: [{ id: 'agent-agy', name: '反重力', adapterType: 'antigravity', enabled: true, status: 'idle', source: 'local' }],
      });
    }
    if (url.includes('/models/agent-agy')) {
      return Response.json({
        models: [
          { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
          { id: 'gemini-4-flash', label: 'Gemini 4 Flash' },
        ],
      });
    }
    if (url.endsWith('/preview-jobs')) {
      assert.equal(JSON.parse(String(init?.body)).detailMode, 'standard');
      return new Response(JSON.stringify({
        error: {
          code: 'CONFLICT',
          message: '规划智能体未返回可核实的会话回执（会话可能已中断或提前退出）',
          details: {
            code: 'NO_RECEIPT',
            message: '规划智能体未返回可核实的会话回执（会话可能已中断或提前退出）',
            suggestion: '请确认本机智能体已登录并可用。',
            tailOutput: 'partial tail output from planner',
            sessionId: 'sess-broken-1',
          },
        },
      }), { status: 409, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  globalThis.fetch = mockFetch;
  configureSmartStoreTransport({ fetchImpl: mockFetch });

  try {
    const root = createRoot(container);
    root.render(createElement(SmartIssues, { teams: [{ id: 'team-err', name: '测试团队' }], current: 'team-err' }));
    await flush(80);

    updateSmartTeamState('team-err', { requirement: '需要保留的需求文本' });
    await flush(40);
    const mode = [...container.querySelectorAll('select')].find(el => el.textContent?.includes('细节模式'));
    assert.ok(mode);
    assert.equal(mode.value, 'detailed');
    mode.value = 'standard';
    mode.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush(30);

    let genBtn: HTMLButtonElement | undefined;
    for (let i = 0; i < 40; i++) {
      genBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('生成草案'));
      if (genBtn && !genBtn.disabled) break;
      await flush(30);
    }
    assert.ok(genBtn && !genBtn.disabled, '生成草案按钮应可用');
    genBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await flush(80);

    const errorCard = container.querySelector('.si-error-card');
    assert.ok(errorCard, '应渲染结构化错误卡而不是裸奔 500');
    assert.match(errorCard.textContent ?? '', /规划智能体未返回可核实的会话回执/);
    assert.match(errorCard.textContent ?? '', /partial tail output from planner/);
    assert.match(errorCard.textContent ?? '', /立即重试/);
    assert.match(errorCard.textContent ?? '', /切换其他规划模型重试/);
    assert.equal(container.querySelector<HTMLTextAreaElement>('textarea')?.value, '需要保留的需求文本', '异常后应保留用户需求输入');

    root.unmount();
  } finally {
    resetSmartStoreForTests();
    window.close();
  }
});

test('SmartIssues：推荐模型选择器支持智能体分页、关键词搜索、批量勾选与已选胶囊一键移除', async () => {
  const { window, container } = setupDom('#/smart-issues');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Simulate } = await import('react-dom/test-utils');
  const {
    configureSmartStoreTransport,
    resetSmartStoreForTests,
  } = await import('../src/features/issues/smart-store.ts');
  const { SmartIssues } = await import('../src/features/issues/SmartIssues.tsx');

  resetSmartStoreForTests();
  window.localStorage.clear();

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/smart-issues/team-picker')) {
      return Response.json({ projects: [{ id: 'proj-1', name: 'daxe' }] });
    }
    if (url.endsWith('/api/agents/status')) {
      return Response.json({
        items: [
          { agentId: 'agent-dsh', status: 'idle' },
          { agentId: 'agent-agy', status: 'idle' },
        ],
      });
    }
    if (url.includes('/api/agents')) {
      return Response.json({
        items: [
          { id: 'agent-dsh', name: 'DSH', adapterType: 'dsh', enabled: true, status: 'idle', source: 'local' },
          { id: 'agent-agy', name: '反重力 (AntiGravity)', adapterType: 'antigravity', enabled: true, status: 'idle', source: 'local' },
        ],
      });
    }
    if (url.includes('/models/agent-dsh')) {
      return Response.json({
        models: [
          { id: 'deepseek-v4-flash', label: 'DeepSeek-V4.1-Flash', group: '火山方舟' },
          { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', group: 'DeepSeek 官方 API' },
        ],
      });
    }
    if (url.includes('/models/agent-agy')) {
      return Response.json({
        models: [
          { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
          { id: 'claude-sonnet', label: 'Claude Sonnet' },
        ],
      });
    }
    return Response.json({});
  }) as unknown as typeof fetch;

  globalThis.fetch = mockFetch;
  configureSmartStoreTransport({ fetchImpl: mockFetch });

  try {
    const root = createRoot(container);
    root.render(createElement(SmartIssues, { teams: [{ id: 'team-picker', name: '测试团队' }], current: 'team-picker' }));
    await flush(100);

    // 勾选「为每个事项推荐执行智能体与模型」
    const recommendCheckbox = Array.from(container.querySelectorAll<HTMLLabelElement>('label.si-check'))
      .find((label) => label.textContent?.includes('为每个事项推荐执行智能体与模型'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    assert.ok(recommendCheckbox, '应找到推荐模型复选框');
    recommendCheckbox.click();
    await flush(100);

    const picker = container.querySelector('[data-testid="smart-model-picker"]');
    assert.ok(picker, '应渲染新版搜索+标签推荐模型选择器');

    // 默认在 DSH 标签下，切换到反重力标签应仅展示反重力的 3 个模型
    const agyTab = picker.querySelector<HTMLButtonElement>('[data-agent-tab="agent-agy"]')!;
    assert.ok(agyTab, '应渲染反重力智能体标签');
    agyTab.click();
    await flush(40);
    assert.equal(picker.querySelectorAll('.si-pool-item').length, 3);

    // 搜索关键词「Gemini」只保留 2 个匹配项，点击「全选当前」选中它们
    const search = picker.querySelector<HTMLInputElement>('input[aria-label="搜索推荐模型"]')!;
    search.value = 'Gemini';
    Simulate.change(search);
    await flush(30);
    assert.equal(picker.querySelectorAll('.si-pool-item').length, 2);

    const selectAllBtn = Array.from(picker.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === '全选当前')!;
    selectAllBtn.click();
    await flush(40);
    assert.equal(picker.querySelectorAll('.si-pool-chip').length, 2, '顶部应以胶囊展示已选 2 个模型');

    // 通过胶囊上的 × 移除一个模型
    picker.querySelector<HTMLButtonElement>('.si-pool-chip__remove')!.click();
    await flush(30);
    assert.equal(picker.querySelectorAll('.si-pool-chip').length, 1);

    // 点击「清空已选」全部清除
    const clearBtn = Array.from(picker.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === '清空已选')!;
    clearBtn.click();
    await flush(30);
    assert.equal(picker.querySelectorAll('.si-pool-chip').length, 0);

    root.unmount();
  } finally {
    resetSmartStoreForTests();
    window.close();
  }
});
