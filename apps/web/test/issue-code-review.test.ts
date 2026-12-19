/**
 * TAN-11196：事项详情内嵌 Git Diff、行级评论直发智能体、测试报告与一键回滚组件验证。
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import type { ApiClient, RequestOptions } from '../src/lib/api.ts';
import { ACCESS_TOKEN_KEY } from '../src/features/auth/session.ts';
import { emitWeb } from './emit-web.ts';

interface RecordedCall {
  method: string;
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
}

const SAMPLE_DIFF = [
  'diff --git a/apps/server/src/diff.ts b/apps/server/src/diff.ts',
  'index 1111111..2222222 100644',
  '--- a/apps/server/src/diff.ts',
  '+++ b/apps/server/src/diff.ts',
  '@@ -40,4 +40,5 @@ export async function getIssueDiff() {',
  '   const base = resolveBase();',
  '-  const raw = runGit(["diff"]);',
  '+  const raw = runGit(["diff", "--no-ext-diff"]);',
  '+  const truncated = truncateLargePatch(raw);',
  '   return truncated;',
  ' }',
  'diff --git a/apps/server/src/rollback.ts b/apps/server/src/rollback.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/apps/server/src/rollback.ts',
  '@@ -0,0 +1,2 @@',
  '+export async function revertIssueMerge() {',
  '+  return true;',
  '+}',
].join('\n');

const DELIVERY_FIXTURE = {
  issueId: 'issue-r2',
  identifier: 'TAN-11195',
  title: '[R1 · 交付后端] 事项级代码变更统计与回滚 API',
  source: 'patrol',
  repository: '/repo/daxe',
  worktree: '/repo/worktrees/tan-11195',
  branch: 'agent/tan-11195',
  baseSha: '1111111111111111111111111111111111111111',
  headSha: '7f2a9c1000000000000000000000000000000000',
  files: {
    total: 2,
    additions: 5,
    deletions: 1,
    items: [
      { path: 'apps/server/src/diff.ts', status: 'M', additions: 2, deletions: 1, binary: false },
      { path: 'apps/server/src/rollback.ts', status: 'A', additions: 3, deletions: 0, binary: false },
    ],
  },
  diff: {
    endpoint: '/api/issues/issue-r2/diff',
    supportsFileSelection: true,
    defaultMaxBytes: 512 * 1024,
  },
  testReport: {
    command: 'pnpm --filter @daex/server test changes',
    exitCode: 1,
    durationMs: 8400,
    total: 12,
    passed: 11,
    failed: 1,
    skipped: 0,
    status: 'failed',
    failures: [
      {
        test: 'diff.test.ts > truncates large diff',
        message: 'AssertionError: expected truncated=true',
        stack: 'at apps/server/src/diff.test.ts:44:5',
      },
    ],
    outputExcerpt: '✓ pass 11\n✖ diff.test.ts > truncates large diff\nAssertionError: expected truncated=true',
    finishedAt: '2026-12-20T11:28:00.000Z',
  },
  merge: {
    merged: true,
    baselineSha: '1111111111111111111111111111111111111111',
    deliverySha: '7f2a9c1000000000000000000000000000000000',
    mergedSha: '7f2a9c1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    targetBranch: 'dev',
    mergedAt: '2026-12-20T11:29:04.000Z',
    mergedBy: 'dsh-agent',
  },
  codeReview: { total: 0, pendingDispatch: 0 },
};

let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-review-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

async function setup(t: TestContext) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['HTMLButtonElement'] = dom.window.HTMLButtonElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['KeyboardEvent'] = dom.window.KeyboardEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  dom.window.localStorage.setItem(ACCESS_TOKEN_KEY, 'jwt-token');
  g['localStorage'] = dom.window.localStorage;

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueDetail } = await import(pathToFileURL(join(outDir, 'features/issues/IssueDetail.js')).href);
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  t.after(() => {
    dom.window.close();
  });
  return { dom, container, root, act, createElement, IssueDetail };
}

function createMockApi(calls: RecordedCall[]): ApiClient {
  const comments: Array<Record<string, unknown>> = [];
  let seq = 1;
  const record = (method: string, path: string, options: RequestOptions = {}, body?: unknown) => {
    calls.push({
      method,
      path,
      ...(options.query ? { query: options.query } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  };
  return {
    async request<T>(path, options = {}) {
      record('REQUEST', path, options);
      return { items: [] } as T;
    },
    async get<T>(path, options = {}) {
      record('GET', path, options);
      if (path === '/api/issues/issue-r2') {
        return {
          id: 'issue-r2',
          identifier: 'TAN-11195',
          title: DELIVERY_FIXTURE.title,
          description: '实现事项级交付追溯接口。',
          state: 'in_review',
          priority: 'high',
          assigneeType: 'agent',
          assigneeId: 'dsh-agent',
          labelIds: [],
          projectId: null,
          teamId: 'team-1',
          milestoneId: null,
          parentId: null,
          estimate: null,
          dueAt: null,
          updatedAt: '2026-12-20T11:29:04.000Z',
          version: 1,
        } as T;
      }
      if (path === '/api/issues/issue-r2/delivery') return DELIVERY_FIXTURE as T;
      if (path === '/api/issues/issue-r2/diff') {
        return {
          issueId: 'issue-r2',
          base: DELIVERY_FIXTURE.baseSha,
          head: DELIVERY_FIXTURE.headSha,
          diff: SAMPLE_DIFF,
          bytes: SAMPLE_DIFF.length,
          truncated: false,
        } as T;
      }
      if (path === '/api/issues/issue-r2/code-review-comments') return { items: comments } as T;
      return { items: [] } as T;
    },
    async post<T>(path, body, options = {}) {
      record('POST', path, options, body);
      if (path === '/api/issues/issue-r2/code-review-comments') {
        const input = body as {
          filePath: string;
          lineNumber: number;
          side: 'new' | 'old';
          body: string;
          dispatchToAgent: boolean;
        };
        const id = `c-${seq++}`;
        const comment = {
          id,
          issueId: 'issue-r2',
          filePath: input.filePath,
          lineNumber: input.lineNumber,
          side: input.side,
          contextStart: Math.max(1, input.lineNumber - 1),
          contextEnd: input.lineNumber + 1,
          contextLines: [],
          body: input.body,
          authorType: 'user',
          authorId: 'local-user',
          dispatchStatus: input.dispatchToAgent ? 'dispatched' : 'pending',
          dispatchChannel: input.dispatchToAgent ? 'session' : 'none',
          dispatchTarget: input.dispatchToAgent ? 'run-910b' : null,
          dispatchReceipt: input.dispatchToAgent
            ? JSON.stringify({ runId: 'run-910b', sessionKey: 'sk-910b' })
            : null,
          createdAt: '2026-12-20T11:30:00.000Z',
          updatedAt: '2026-12-20T11:30:00.000Z',
          version: 1,
        };
        comments.push(comment);
        return {
          comment,
          instruction: 'mock',
          dispatch: {
            status: comment.dispatchStatus,
            channel: comment.dispatchChannel,
            target: comment.dispatchTarget,
            receipt: comment.dispatchReceipt,
          },
        } as T;
      }
      if (path === '/api/issues/issue-r2/rollback') {
        return {
          mode: 'merged-revert',
          status: 'completed',
          issueId: 'issue-r2',
          targetBranch: 'dev',
          baselineSha: DELIVERY_FIXTURE.baseSha,
          deliverySha: DELIVERY_FIXTURE.headSha,
          mergedSha: DELIVERY_FIXTURE.merge.mergedSha,
          previousSha: DELIVERY_FIXTURE.merge.mergedSha,
          rollbackSha: '9d4e21b000000000000000000000000000000000',
          verifiedAt: '2026-12-20T11:35:00.000Z',
          rollbackId: 'rb-1',
        } as T;
      }
      return {} as T;
    },
    async patch<T>(path, body, options = {}) {
      record('PATCH', path, options, body);
      return {} as T;
    },
    async put<T>(path, body, options = {}) {
      record('PUT', path, options, body);
      return {} as T;
    },
    async delete<T>(path, options = {}) {
      record('DELETE', path, options);
      return undefined as T;
    },
  };
}

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

test('IssueDetail R2：摘要条、Unified/Split Diff、行级评论直发、测试报告与一键回滚完整闭环', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: RecordedCall[] = [];
  const api = createMockApi(calls);
  let closed = false;

  const issue = {
    id: 'issue-r2',
    identifier: 'TAN-11195',
    title: DELIVERY_FIXTURE.title,
    state: 'in_review',
    priority: 'high' as const,
    assignee: { type: 'agent' as const, id: 'dsh-agent', name: 'DSH' },
    labelIds: [],
    teamId: 'team-1',
    updatedAt: '2026-12-20T11:29:04.000Z',
    createdAt: '2026-12-20T11:00:00.000Z',
    version: 1,
  };

  await act(async () => {
    root.render(createElement(IssueDetail, { issue, api, onClose: () => { closed = true; } }));
    await settle(80);
  });

  // 1. 概览页保留紧凑交付摘要条，并展示二级 Tab
  const summaryBar = container.querySelector('[data-testid="delivery-summary-bar"]');
  assert.ok(summaryBar, '概览页应展示紧凑交付摘要条');
  assert.match(summaryBar.textContent ?? '', /2 个文件/);
  assert.match(summaryBar.textContent ?? '', /\+5/);

  // 2. 点击「查看 Diff」切到代码变更 Tab 并切换 Unified / Split
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="delivery-summary-view-diff"]')!.click();
    await settle(80);
  });
  assert.ok(container.querySelector('[data-testid="diff-viewer"]'));
  assert.ok(container.querySelector('[data-testid="diff-file-item-apps/server/src/diff.ts"]'));

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="diff-mode-split"]')!.click();
    await settle(20);
  });
  assert.ok(container.querySelector('[data-testid="diff-split-view"]'), '应切换为 Split 双栏模式');

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="diff-mode-unified"]')!.click();
    await settle(20);
  });

  // 3. 点击第 42 行 `+` 弹出就地行内评论编辑器并发送返修
  const plusBtn = container.querySelector<HTMLButtonElement>('[data-testid="diff-add-comment-new-42"]');
  assert.ok(plusBtn, '第 42 行应存在行级评论触发按钮');
  await act(async () => {
    plusBtn.click();
    await settle(20);
  });
  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="inline-comment-input"]');
  assert.ok(textarea, '应展开行内评论编辑器');
  await act(async () => {
    const setVal = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set;
    setVal?.call(textarea, '请补充截断边界单测');
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await settle(10);
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="inline-comment-send-rework"]')!.click();
    await settle(60);
  });

  const postComment = calls.find((c) => c.method === 'POST' && c.path === '/api/issues/issue-r2/code-review-comments');
  assert.ok(postComment, '应调用 POST /code-review-comments');
  const postBody = postComment.body as Record<string, unknown>;
  assert.equal(postBody['filePath'], 'apps/server/src/diff.ts');
  assert.equal(postBody['lineNumber'], 42);
  assert.equal(postBody['side'], 'new');
  assert.equal(postBody['body'], '请补充截断边界单测');
  assert.equal(postBody['dispatchToAgent'], true);
  assert.match(String(postBody['codeContext'] ?? ''), /truncateLargePatch/);
  assert.ok(container.querySelector('[data-testid="review-comment-session-c-1"]'), '发送后应展示返修会话跳转链接');
  assert.ok(container.querySelector('[data-testid="diff-file-comment-badge-apps/server/src/diff.ts"]'), '文件树应显示未解决评论角标');

  // 4. 切换到测试报告 Tab：验证失败置顶、发回修复与只看错误行
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="issue-tab-tests"]')!.click();
    await settle(30);
  });
  assert.ok(container.querySelector('[data-testid="test-report-failures"]'));
  await act(async () => {
    container.querySelector<HTMLInputElement>('[data-testid="test-log-errors-only"]')!.click();
    await settle(10);
  });
  assert.doesNotMatch(container.querySelector('[data-testid="test-log-output"]')?.textContent ?? '', /✓ pass 11/);

  // 5. 切换到合并与回滚 Tab：打开确认弹窗，Esc 关闭仅关弹窗不关详情，再确认回滚
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="issue-tab-merges"]')!.click();
    await settle(30);
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="merge-open-rollback"]')!.click();
    await settle(20);
  });
  const modal = container.querySelector('[data-testid="rollback-modal"]');
  assert.ok(modal, '应弹出高安全回滚确认弹窗');
  assert.match(modal.textContent ?? '', /git revert --no-edit -m 1 7f2a9c1/);

  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle(20);
  });
  assert.equal(container.querySelector('[data-testid="rollback-modal"]'), null, 'Esc 应关闭回滚弹窗');
  assert.equal(closed, false, 'Esc 关闭弹窗时不应关闭事项详情');

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="merge-open-rollback"]')!.click();
    await settle(20);
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="rollback-confirm"]')!.click();
    await settle(80);
  });
  const postRollback = calls.find((c) => c.method === 'POST' && c.path === '/api/issues/issue-r2/rollback');
  assert.ok(postRollback, '应调用 POST /rollback');
  assert.ok(container.querySelector('[data-testid="rollback-record-rb-1"]'), '时间轴应新增已回滚审计记录');

  await act(async () => root.unmount());
});
