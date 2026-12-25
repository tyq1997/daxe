import assert from 'node:assert/strict';
import test from 'node:test';
import { DaexClient } from './client.ts';
import { handleMessage, type JsonRpcRequest } from './server.ts';
import { tools } from './tools.ts';

process.env['DAEX_MCP_POLICY'] = '0';
process.env['NODE_ENV'] = 'development';

const STUDIO_TOOL_NAMES = [
  'studio_list_templates',
  'studio_list_projects',
  'studio_create_project',
  'studio_import_project',
  'studio_get_project',
  'studio_delete_project',
  'studio_save_project_as_template',
  'studio_check_env',
  'studio_start_preview',
  'studio_stop_preview',
  'studio_get_status',
  'studio_get_errors',
  'studio_capture_preview',
  'studio_list_annotations',
  'studio_resolve_annotation',
  'studio_build_project',
  'studio_get_deploy_config',
  'studio_configure_deploy',
  'studio_test_deploy',
  'studio_run_deploy',
  'studio_stop_deploy',
  'studio_get_repo_status',
  'studio_configure_repo',
  'studio_push_repo',
  'studio_get_database_config',
  'studio_configure_database',
  'studio_test_database',
  'studio_init_test_database',
  'studio_list_database_tables',
  'studio_prepare_database_confirm',
  'studio_query_database_rows',
  'studio_insert_database_row',
  'studio_update_database_row',
  'studio_delete_database_row',
  'studio_execute_database_sql',
  'studio_list_database_backups',
  'studio_backup_database',
  'studio_delete_database_backup',
] as const;

interface RecordedCall {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: unknown;
}

type FakeReply =
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | { status?: number; raw: Uint8Array; headers?: Record<string, string> };

function jsonResponse(status: number, body: unknown): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createHarness(handler: (call: RecordedCall) => FakeReply | undefined): {
  client: DaexClient;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const client = new DaexClient({
    baseUrl: 'http://daex.test',
    token: 'studio-token',
    fetchImpl: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const call: RecordedCall = {
        method: (init.method ?? 'GET').toUpperCase(),
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: (init.headers ?? {}) as Record<string, string>,
        ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
      };
      calls.push(call);
      if (call.path === '/api/audit') return jsonResponse(201, { id: 'audit-1' });
      const reply = handler(call);
      if (!reply) throw new Error(`unexpected request ${call.method} ${call.path}`);
      if ('raw' in reply) {
        return new Response(reply.raw as unknown as BodyInit, {
          status: reply.status ?? 200,
          headers: reply.headers,
        });
      }
      return jsonResponse(reply.status ?? 200, reply.body ?? {});
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

function rpc(id: number, method: string, params?: unknown): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, params };
}

type CallResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent: Record<string, unknown>;
};

async function callTool(
  client: DaexClient,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<CallResult> {
  const response = await handleMessage(rpc(id, 'tools/call', { name, arguments: args }), {
    client,
  });
  assert.ok(response && 'result' in response, JSON.stringify(response));
  return (response as { result: CallResult }).result;
}

async function okResult(
  client: DaexClient,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<CallResult> {
  const result = await callTool(client, name, args, id);
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return result;
}

function findCall(calls: RecordedCall[], method: string, path: string): RecordedCall {
  const call = calls.find((item) => item.method === method && item.path === path);
  assert.ok(
    call,
    `缺少请求 ${method} ${path}，实际：${calls.map((c) => `${c.method} ${c.path}`).join(', ')}`,
  );
  return call;
}

test('Studio：38 个工具均可发现、schema 为严格对象且不重名', async () => {
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length, '工具名不得重复');
  const studio = tools.filter((tool) => tool.name.startsWith('studio_'));
  assert.deepEqual(studio.map((tool) => tool.name).sort(), [...STUDIO_TOOL_NAMES].sort());

  const response = await handleMessage(rpc(1, 'tools/list'), {
    client: createHarness(() => undefined).client,
  });
  const listed = (
    response?.result as {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    }
  ).tools;
  const listedStudio = listed.filter((tool) => tool.name.startsWith('studio_'));
  assert.equal(listedStudio.length, STUDIO_TOOL_NAMES.length);
  for (const tool of listedStudio) {
    assert.ok(tool.description.length > 0, `${tool.name} 缺少描述`);
    assert.equal(tool.inputSchema['type'], 'object', `${tool.name} inputSchema 必须是 object`);
    assert.equal(tool.inputSchema['additionalProperties'], false, `${tool.name} 必须拒绝未知字段`);
  }
});

test('Studio：参数异常返回结构化 INVALID_ARGUMENT 与可读中文提示', async () => {
  const { client } = createHarness(() => undefined);
  const invalidEnum = await callTool(client, 'studio_list_templates', { projectType: 'mobile' });
  assert.equal(invalidEnum.isError, true);
  assert.equal(invalidEnum.structuredContent['code'], 'INVALID_ARGUMENT');
  assert.match(String(invalidEnum.structuredContent['message']), /projectType/);
  assert.match(String(invalidEnum.structuredContent['message']), /[一-龥]/);

  const missing = await callTool(client, 'studio_create_project', {
    projectName: 'demo',
    targetDir: 'C:/tmp/demo',
  });
  assert.equal(missing.structuredContent['code'], 'INVALID_ARGUMENT');
  assert.match(String(missing.structuredContent['message']), /templateId/);

  const badViewport = await callTool(client, 'studio_capture_preview', {
    projectId: 'p1',
    viewport: { width: 5000, height: 5000 },
  });
  assert.equal(badViewport.structuredContent['code'], 'INVALID_ARGUMENT');
  assert.match(String(badViewport.structuredContent['message']), /视口像素总量过大/);

  const missingLocator = await callTool(client, 'studio_get_status', {});
  assert.equal(missingLocator.structuredContent['code'], 'INVALID_ARGUMENT');
  assert.match(
    String(missingLocator.structuredContent['message']),
    /必须提供 projectId 或 sessionId/,
  );

  const unknownKey = await callTool(client, 'studio_get_project', { projectId: 'p1', extra: 1 });
  assert.equal(unknownKey.structuredContent['code'], 'INVALID_ARGUMENT');
});

test('Studio：写工具确认门禁返回 confirmation_required 时不调用 REST；只读工具可放行', async () => {
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/projects/p1') {
      return {
        body: {
          project: { id: 'p1' },
          config: null,
          sessions: [],
          activeSessions: [],
        },
      };
    }
    return undefined;
  });

  const blockedResponse = await handleMessage(
    rpc(20, 'tools/call', {
      name: 'studio_start_preview',
      arguments: { projectId: 'p1' },
    }),
    {
      client,
      policy: (input) =>
        input.tool === 'studio_start_preview'
          ? { decision: 'confirm', confirmationId: 'confirm-studio-1', reason: '启动预览需要确认' }
          : { decision: 'allow' },
    },
  );
  const blocked = (blockedResponse as { result: CallResult }).result;
  assert.equal(blocked.content.length, 1);
  const blockedPayload = JSON.parse(blocked.content[0]!.text ?? '{}') as {
    status?: string;
    confirmationId?: string;
    tool?: string;
  };
  assert.equal(blockedPayload.status, 'confirmation_required');
  assert.equal(blockedPayload.confirmationId, 'confirm-studio-1');
  assert.equal(blockedPayload.tool, 'studio_start_preview');
  assert.equal(
    calls.some((call) => call.path.includes('/sessions/start')),
    false,
    '未批准的写工具不得触碰 Studio REST',
  );

  const allowed = await okResult(client, 'studio_get_status', { projectId: 'p1' }, 21);
  assert.equal(allowed.structuredContent['projectId'], 'p1');
  assert.ok(calls.some((call) => call.method === 'GET' && call.path === '/api/studio/projects/p1'));
});

test('Studio：模板列表、环境检查与模板市场保存走正确 REST 路径', async () => {
  const template = { id: 'web-react-vite', name: 'React Vite' };
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/templates') {
      return { body: { items: [template], total: 1, nextCursor: '1' } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/env/check') {
      return { body: { ok: true, recommendedPackageManager: 'pnpm' } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/templates/from-project') {
      return { status: 201, body: { template: { id: 'my-template' }, version: '1.0.0' } };
    }
    return undefined;
  });

  const listed = await okResult(
    client,
    'studio_list_templates',
    {
      projectType: 'web',
      sourceType: 'builtin',
      visibility: 'public',
      tag: 'landing',
      q: 'landing',
      sort: 'recent',
      limit: 5,
      cursor: '0',
      mine: true,
      status: 'published',
    },
    1,
  );
  assert.equal((listed.structuredContent['items'] as unknown[]).length, 1);
  const listCall = findCall(calls, 'GET', '/api/studio/templates');
  assert.equal(listCall.query['projectType'], 'web');
  assert.equal(listCall.query['sourceType'], 'builtin');
  assert.equal(listCall.query['mine'], '1');
  assert.equal(listCall.query['limit'], '5');
  assert.equal(listCall.query['status'], 'published');
  assert.equal(listCall.headers['x-daex-token'], 'studio-token');

  const env = await okResult(
    client,
    'studio_check_env',
    { minNodeVersion: '>=20.0.0', preferredPackageManager: 'pnpm' },
    2,
  );
  assert.equal(env.structuredContent['ok'], true);
  const envCall = findCall(calls, 'POST', '/api/studio/env/check');
  assert.deepEqual(envCall.body, {
    minNodeVersion: '>=20.0.0',
    preferredPackageManager: 'pnpm',
  });

  const saved = await okResult(
    client,
    'studio_save_project_as_template',
    {
      projectId: 'studio-p1',
      name: '品牌官网模板',
      version: '1.2.0',
      visibility: 'team',
      tags: ['landing'],
      changelog: '沉淀首版',
    },
    3,
  );
  assert.equal((saved.structuredContent['template'] as { id: string }).id, 'my-template');
  const saveCall = findCall(calls, 'POST', '/api/studio/templates/from-project');
  assert.deepEqual(saveCall.body, {
    studioProjectId: 'studio-p1',
    name: '品牌官网模板',
    version: '1.2.0',
    visibility: 'team',
    tags: ['landing'],
    changelog: '沉淀首版',
  });
  assert.ok(saveCall.headers['idempotency-key']);
});

test('Studio：create_project 用 designMarkdown 建站并自动注册 Studio 项目', async () => {
  const { client, calls } = createHarness((call) => {
    if (call.method === 'POST' && call.path === '/api/studio/projects/from-template') {
      return {
        status: 201,
        body: {
          taskId: 'task-12345678',
          targetDir: 'C:/tmp/studio-site',
          daxeProject: { projectId: 'daxe-proj-1', created: true },
          template: { id: 'web-react-vite' },
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects') {
      return {
        status: 201,
        body: { id: 'studio-project-1', workspacePath: 'C:/tmp/studio-site', name: '品牌站' },
      };
    }
    return undefined;
  });

  const result = await okResult(
    client,
    'studio_create_project',
    {
      projectName: '品牌站',
      projectSlug: 'brand-site',
      targetDir: 'C:/tmp/studio-site',
      templateId: 'web-react-vite',
      designMarkdown: '# 品牌站设计规范\n\n- 主色：深蓝\n',
      variables: { projectTitle: '品牌站', showBanner: true },
      initGit: false,
      checkEnv: false,
      writeProjectMemory: false,
    },
    7,
  );
  assert.equal(
    (result.structuredContent['studioProject'] as { id: string }).id,
    'studio-project-1',
  );
  const scaffoldCall = findCall(calls, 'POST', '/api/studio/projects/from-template');
  const scaffoldBody = scaffoldCall.body as Record<string, unknown>;
  assert.equal(scaffoldBody['designMarkdown'], '# 品牌站设计规范\n\n- 主色：深蓝');
  assert.equal(scaffoldBody['templateId'], 'web-react-vite');
  assert.ok(scaffoldCall.headers['idempotency-key']);

  const registerCall = findCall(calls, 'POST', '/api/studio/projects');
  assert.deepEqual(registerCall.body, {
    workspacePath: 'C:/tmp/studio-site',
    name: '品牌站',
    slug: 'brand-site',
    projectId: 'daxe-proj-1',
    upsert: true,
  });
});

test('Studio：get_project 返回 project.yaml、DESIGN.md 摘要、rules 摘要与脚本', async () => {
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/projects/p1') {
      return {
        body: {
          project: { id: 'p1', name: '官网', adapterId: 'vite-web' },
          config: {
            services: [
              {
                id: 'web',
                adapter: 'vite-web',
                commands: { dev: 'vite', build: 'vite build', test: 'vitest run' },
              },
            ],
          },
          sessions: [],
          activeSessions: [],
        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/studio/projects/p1/files/content') {
      const path = call.query['path'];
      if (path === '.daxe/project.yaml') {
        return {
          body: { path, content: 'schemaVersion: 1\nproject:\n  name: 官网\n', sizeBytes: 41 },
        };
      }
      if (path === '.daxe/DESIGN.md') {
        return {
          body: {
            path,
            content: '# 设计规范\n\n## 色彩\n主色深蓝。\n',
            sizeBytes: 31,
          },
        };
      }
      if (path === '.daxe/rules.md') {
        return {
          body: {
            path,
            content: '# 开发约定\n\n- 修改后必须 studio_get_errors 确认 0 错误。\n',
            sizeBytes: 44,
          },
        };
      }
    }
    return undefined;
  });

  const result = await okResult(client, 'studio_get_project', { projectId: 'p1' }, 9);
  assert.deepEqual(result.structuredContent['scripts'], {
    dev: 'vite',
    build: 'vite build',
    test: 'vitest run',
  });
  assert.equal(
    (result.structuredContent['projectYaml'] as { content: string }).content.includes('name: 官网'),
    true,
  );
  const design = result.structuredContent['design'] as {
    exists: boolean;
    excerpt: string;
    headings: string[];
  };
  assert.equal(design.exists, true);
  assert.match(design.excerpt, /主色深蓝/);
  assert.deepEqual(design.headings, ['# 设计规范', '## 色彩']);
  assert.match(
    (result.structuredContent['rules'] as { excerpt: string }).excerpt,
    /studio_get_errors/,
  );
  assert.ok(calls.some((call) => call.query['path'] === '.daxe/rules.md'));
});

test('Studio：预览 start / status / stop 的 REST 调用与状态汇总', async () => {
  const session = {
    id: 's1',
    studioProjectId: 'p1',
    phase: 'ready',
    serviceId: 'web',
  };
  const status = {
    sessionId: 's1',
    serviceId: 'web',
    phase: 'ready',
    previewTarget: {
      url: 'http://127.0.0.1:6001/',
      route: '/',
      capabilities: { supportsHmr: true, supportsScreenshot: true },
    },
    errorCount: 0,
    warningCount: 0,
  };
  const { client, calls } = createHarness((call) => {
    if (call.method === 'POST' && call.path === '/api/studio/projects/p1/sessions/start') {
      return { status: 201, body: { session, status, previewTarget: status.previewTarget } };
    }
    if (call.method === 'GET' && call.path === '/api/studio/projects/p1') {
      return {
        body: {
          project: { id: 'p1', name: '官网' },
          config: null,
          sessions: [session],
          activeSessions: [status],
        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/studio/sessions') {
      const secondSession = { ...session, id: 's2' };
      return {
        body: {
          items: [
            { session, status, previewTarget: status.previewTarget },
            {
              session: secondSession,
              status: { ...status, sessionId: 's2' },
              previewTarget: status.previewTarget,
            },
          ],
        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/studio/sessions/s1') {
      return { body: { session, status, previewTarget: status.previewTarget } };
    }
    if (
      call.method === 'POST' &&
      call.path.startsWith('/api/studio/sessions/') &&
      call.path.endsWith('/stop')
    ) {
      return { body: { session: { ...session, phase: 'stopped' } } };
    }
    return undefined;
  });

  const started = await okResult(
    client,
    'studio_start_preview',
    { projectId: 'p1', serviceId: 'web', forceRestart: true, idleTimeoutMs: 60_000 },
    10,
  );
  assert.equal(
    (started.structuredContent['previewTarget'] as { url: string }).url,
    'http://127.0.0.1:6001/',
  );
  const startCall = findCall(calls, 'POST', '/api/studio/projects/p1/sessions/start');
  assert.deepEqual(startCall.body, { serviceId: 'web', forceRestart: true, idleTimeoutMs: 60_000 });
  assert.ok(startCall.headers['idempotency-key']);

  const projectStatus = await okResult(client, 'studio_get_status', { projectId: 'p1' }, 11);
  assert.equal(projectStatus.structuredContent['ready'], true);
  assert.equal(projectStatus.structuredContent['hmrReady'], true);
  assert.equal(projectStatus.structuredContent['sessionId'], 's1');
  assert.equal(
    (projectStatus.structuredContent['previewTarget'] as { url: string }).url,
    'http://127.0.0.1:6001/',
  );

  const sessionStatus = await okResult(client, 'studio_get_status', { sessionId: 's1' }, 12);
  assert.equal(sessionStatus.structuredContent['ready'], true);
  assert.equal(sessionStatus.structuredContent['hmrReady'], true);
  const statusCall = findCall(calls, 'GET', '/api/studio/sessions/s1');
  assert.equal(statusCall.headers['x-daex-token'], 'studio-token');

  // 按 projectId 停止全部活跃会话（两路）：同一 JSON-RPC call 内两次 stop 必须使用不同幂等键。
  const stopped = await okResult(client, 'studio_stop_preview', { projectId: 'p1' }, 13);
  assert.equal(stopped.structuredContent['stoppedCount'], 2);
  const stopCalls = calls.filter((call) => call.method === 'POST' && call.path.endsWith('/stop'));
  assert.equal(stopCalls.length, 2);
  assert.ok(stopCalls[0]!.headers['idempotency-key']);
  assert.ok(stopCalls[1]!.headers['idempotency-key']);
  assert.notEqual(
    stopCalls[0]!.headers['idempotency-key'],
    stopCalls[1]!.headers['idempotency-key'],
    '同一 call 内不同会话 stop 的幂等键必须不同，否则第二次会拿到第一次的缓存',
  );
});

test('Studio：get_errors 自动定位会话并聚合诊断；list/resolve 批注路径正确', async () => {
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/sessions') {
      return {
        body: {
          items: [
            {
              session: { id: 's-err', phase: 'ready' },
              status: { sessionId: 's-err', phase: 'ready' },
            },
          ],
        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/studio/sessions/s-err/diagnostics') {
      return {
        body: {
          sessionId: 's-err',
          errorCount: 2,
          warningCount: 1,
          items: [
            { id: 'd1', source: 'compiler', severity: 'error', message: 'Unexpected token' },
            { id: 'd2', source: 'console', severity: 'error', message: 'boom' },
            { id: 'd3', source: 'network', severity: 'warning', message: 'slow' },
          ],
        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/studio/projects/p1/annotations') {
      return {
        body: {
          items: [
            {
              id: 'ann-1',
              status: 'pending',
              comment: '按钮太靠左',
              element: { tagName: 'button', textPreview: '发布', route: '/pricing' },
            },
          ],
        },
      };
    }
    if (call.method === 'PATCH' && call.path === '/api/studio/annotations/ann-1') {
      return {
        body: { id: 'ann-1', status: 'resolved', resolutionNote: '已调整间距并截图确认' },
      };
    }
    return undefined;
  });

  const errors = await okResult(
    client,
    'studio_get_errors',
    { projectId: 'p1', severity: 'error', source: 'compiler', limit: 1 },
    14,
  );
  assert.equal(errors.structuredContent['errorCount'], 2);
  assert.equal(errors.structuredContent['warningCount'], 1);
  assert.equal(errors.structuredContent['total'], 3);
  assert.equal(errors.structuredContent['truncated'], true);
  assert.equal((errors.structuredContent['items'] as unknown[]).length, 1);
  assert.deepEqual(errors.structuredContent['bySource'], { compiler: 1, console: 1, network: 1 });
  const listSessionsCall = findCall(calls, 'GET', '/api/studio/sessions');
  assert.equal(listSessionsCall.query['studioProjectId'], 'p1');
  assert.equal(listSessionsCall.query['activeOnly'], 'true');
  const diagnosticsCall = findCall(calls, 'GET', '/api/studio/sessions/s-err/diagnostics');
  assert.equal(diagnosticsCall.query['severity'], 'error');
  assert.equal(diagnosticsCall.query['source'], 'compiler');

  const annotations = await okResult(
    client,
    'studio_list_annotations',
    { projectId: 'p1', status: 'pending', route: '/pricing', limit: 20 },
    15,
  );
  assert.equal(annotations.structuredContent['total'], 1);
  const annotationsCall = findCall(calls, 'GET', '/api/studio/projects/p1/annotations');
  assert.equal(annotationsCall.query['status'], 'pending');
  assert.equal(annotationsCall.query['route'], '/pricing');
  assert.equal(annotationsCall.query['limit'], '20');

  const resolved = await okResult(
    client,
    'studio_resolve_annotation',
    {
      annotationId: 'ann-1',
      resolutionNote: '已调整间距并截图确认',
      resolvedBy: 'agent-1',
    },
    16,
  );
  assert.equal(resolved.structuredContent['status'], 'resolved');
  const resolveCall = findCall(calls, 'PATCH', '/api/studio/annotations/ann-1');
  assert.deepEqual(resolveCall.body, {
    status: 'resolved',
    resolutionNote: '已调整间距并截图确认',
    resolvedBy: 'agent-1',
  });
});

test('Studio：capture_preview 返回 PNG image content；build_project 调用构建接口', async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const meta = {
    assetId: 'asset-1',
    sessionId: 's1',
    channel: 'playwright-headless',
    mimeType: 'image/png',
    width: 640,
    height: 480,
    capturedAt: '2026-12-24T00:00:00.000Z',
    expiresAt: '2026-12-24T01:00:00.000Z',
    url: '/api/studio/sessions/s1/screenshots/asset-1',
  };
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/sessions') {
      return {
        body: {
          items: [
            {
              session: { id: 's1', phase: 'ready' },
              status: { sessionId: 's1', phase: 'ready' },
              previewTarget: {
                url: 'http://127.0.0.1:6001/',
                capabilities: { supportsHmr: true },
              },
            },
          ],
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/studio/sessions/s1/screenshots/capture') {
      return { status: 201, body: meta };
    }
    if (call.method === 'GET' && call.path === '/api/studio/sessions/s1/screenshots/asset-1') {
      return { raw: png, headers: { 'content-type': 'image/png' } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/p1/build') {
      return {
        body: {
          ok: true,
          durationMs: 120,
          outputDir: 'dist',
          artifacts: [{ path: 'dist/index.html', sizeBytes: 100 }],
          diagnostics: [],
          logs: ['built in 120ms'],
          studioProjectId: 'p1',
          serviceId: 'web',
          adapterId: 'vite-web',
        },
      };
    }
    return undefined;
  });

  const capture = await okResult(
    client,
    'studio_capture_preview',
    {
      projectId: 'p1',
      viewport: { width: 640, height: 480 },
      selector: '#app',
      channel: 'playwright-headless',
      fullPage: false,
      includeImage: true,
    },
    17,
  );
  assert.equal(capture.structuredContent['assetId'], 'asset-1');
  const text = capture.content.find((item) => item.type === 'text');
  const image = capture.content.find((item) => item.type === 'image');
  assert.ok(text?.text?.includes('playwright-headless'));
  assert.ok(image, '截图工具必须返回 image content 供视觉自检');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.data, Buffer.from(png).toString('base64'));
  const captureCall = findCall(calls, 'POST', '/api/studio/sessions/s1/screenshots/capture');
  const captureBody = captureCall.body as Record<string, unknown>;
  assert.equal(captureBody['url'], 'http://127.0.0.1:6001/');
  assert.deepEqual(captureBody['viewport'], { width: 640, height: 480 });
  assert.equal(captureBody['selector'], '#app');
  assert.equal(captureBody['channel'], 'playwright-headless');
  assert.equal(captureBody['includeImage'], undefined);
  const imageCall = findCall(calls, 'GET', '/api/studio/sessions/s1/screenshots/asset-1');
  assert.equal(imageCall.headers['x-daex-token'], 'studio-token');

  const built = await okResult(
    client,
    'studio_build_project',
    { projectId: 'p1', serviceId: 'web' },
    18,
  );
  assert.equal(built.structuredContent['ok'], true);
  assert.equal(built.structuredContent['studioProjectId'], 'p1');
  const buildCall = findCall(calls, 'POST', '/api/studio/projects/p1/build');
  assert.deepEqual(buildCall.body, { serviceId: 'web' });
  assert.ok(buildCall.headers['idempotency-key']);
});

test('Studio：import_project、deploy 服务器配置与 repo 代码仓库工具均走正确 REST 路径', async () => {
  const { client, calls } = createHarness((call) => {
    if (call.method === 'GET' && call.path === '/api/studio/projects') {
      return { body: { items: [{ id: 'sp-1', name: 'admin-site' }] } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/import') {
      return {
        status: 201,
        body: {
          dirPath: 'D:/work/admin',
          detected: { adapter: 'generic-web', framework: 'node-web' },
          config: { project: { name: 'Daxe Admin', slug: 'daxe-admin', type: 'web' } },
          daxeProject: null,
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects') {
      return { status: 201, body: { id: 'sp-admin', name: 'Daxe Admin', workspacePath: 'D:/work/admin' } };
    }
    if (call.method === 'GET' && call.path === '/api/studio/projects/sp-admin/deploy') {
      return {
        body: {
          config: {
            mode: 'local',
            outputDir: 'dist',
            local: { host: '127.0.0.1', port: 0, exportDir: '' },
            ssh: { host: '', port: 22, username: 'root', remotePath: '/var/www/html' },
            custom: { command: '', publicUrl: '' },
          },
          localRuntime: null,
          history: [],
        },
      };
    }
    if (call.method === 'PUT' && call.path === '/api/studio/projects/sp-admin/deploy') {
      return { body: { config: call.body, localRuntime: null, history: [] } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/sp-admin/deploy/test') {
      return { body: { ok: true, message: 'SSH 连通正常', output: 'daxe-ssh-ok' } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/sp-admin/deploy/run') {
      return { body: { record: { ok: true, mode: 'ssh' }, state: { localRuntime: null, history: [] } } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/sp-admin/deploy/stop') {
      return { body: { localRuntime: null, history: [] } };
    }
    if (call.method === 'GET' && call.path === '/api/studio/projects/sp-admin/repo') {
      return { body: { isGitRepo: true, branch: 'dev', remoteUrl: 'https://gitee.com/Tanyongquan/daex.git' } };
    }
    if (call.method === 'PUT' && call.path === '/api/studio/projects/sp-admin/repo') {
      return { body: { isGitRepo: true, branch: 'dev', remoteUrl: 'https://gitee.com/Tanyongquan/daex.git' } };
    }
    if (call.method === 'POST' && call.path === '/api/studio/projects/sp-admin/repo/push') {
      return { body: { ok: true, pushed: true, branch: 'dev', remoteName: 'origin' } };
    }
    if (call.method === 'DELETE' && call.path === '/api/studio/projects/sp-admin') {
      return { status: 204, body: {} };
    }
    return undefined;
  });

  const listed = await okResult(client, 'studio_list_projects', {}, 30);
  assert.equal(listed.structuredContent['total'], 1);

  const imported = await okResult(
    client,
    'studio_import_project',
    { dirPath: 'D:/work/admin', name: 'Daxe Admin', defaultRoute: '/#/admin/users' },
    31,
  );
  assert.equal((imported.structuredContent['studioProject'] as { id: string }).id, 'sp-admin');
  findCall(calls, 'POST', '/api/studio/projects/import');
  findCall(calls, 'POST', '/api/studio/projects');

  const deployedCfg = await okResult(
    client,
    'studio_configure_deploy',
    {
      projectId: 'sp-admin',
      mode: 'ssh',
      ssh: { host: '43.142.98.233', remotePath: '/opt/daxe/admin-site', publicUrl: 'https://admin.daxe.online' },
      testConnection: true,
    },
    32,
  );
  assert.equal((deployedCfg.structuredContent['connectionTest'] as { ok: boolean }).ok, true);
  findCall(calls, 'PUT', '/api/studio/projects/sp-admin/deploy');
  findCall(calls, 'POST', '/api/studio/projects/sp-admin/deploy/test');

  const tested = await okResult(client, 'studio_test_deploy', { projectId: 'sp-admin' }, 33);
  assert.equal(tested.structuredContent['ok'], true);

  const ran = await okResult(client, 'studio_run_deploy', { projectId: 'sp-admin', mode: 'ssh' }, 34);
  assert.equal((ran.structuredContent['record'] as { ok: boolean }).ok, true);

  await okResult(client, 'studio_stop_deploy', { projectId: 'sp-admin' }, 35);
  await okResult(client, 'studio_get_deploy_config', { projectId: 'sp-admin' }, 36);

  const repo = await okResult(
    client,
    'studio_configure_repo',
    {
      projectId: 'sp-admin',
      remoteUrl: 'https://gitee.com/Tanyongquan/daex.git',
      branch: 'dev',
      switchBranch: false,
    },
    37,
  );
  assert.equal(repo.structuredContent['branch'], 'dev');

  const status = await okResult(client, 'studio_get_repo_status', { projectId: 'sp-admin' }, 38);
  assert.equal(status.structuredContent['isGitRepo'], true);

  const pushed = await okResult(client, 'studio_push_repo', { projectId: 'sp-admin', branch: 'dev' }, 39);
  assert.equal(pushed.structuredContent['pushed'], true);

  const removed = await okResult(client, 'studio_delete_project', { projectId: 'sp-admin' }, 40);
  assert.equal(removed.structuredContent['deleted'], true);
});
