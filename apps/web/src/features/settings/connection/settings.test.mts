import assert from 'node:assert/strict';
import test from 'node:test';
import { describeError, renderPage, type McpConnection } from './index.ts';

const connection: McpConnection = {
  id: 'connection-1',
  name: 'Codex',
  platformId: 'codex',
  mode: 'native',
  credentialId: 'cred-1',
  agentId: null,
  scopes: ['read', 'write'],
  teamIds: ['team-a'],
  createdAt: '2026-12-03T10:00:00.000Z',
  expiresAt: '2026-12-04T10:00:00.000Z',
  status: 'active',
  connection: {
    endpoint: 'https://www.daxe.online/api/mcp',
    header: 'Authorization: Bearer ${DAEX_MCP_TOKEN}',
    credentialRef: 'cred-1',
    credentialKind: 'mcp_token',
    mcpJson: { mcpServers: { daxe: { type: 'http', url: 'https://www.daxe.online/api/mcp' } } },
    installSteps: [],
    binding: 'remote',
    scopes: ['read', 'write'],
    teamIds: ['team-a'],
    remoteNotice: '远程连接必须 HTTPS',
    restriction: null,
  },
};

function state() {
  return {
    agents: [
      { id: 'agent-codex', name: 'Codex', teamName: '开发团队', kind: 'managed' as const, state: 'connected' as const },
      { id: 'agent-dsh', name: 'DSH', teamName: null, kind: 'native' as const, state: 'on-demand' as const },
    ],
    selectedAgentId: 'agent-codex',
    items: [connection],
    remoteEnabled: true,
    loading: false,
    loadError: '',
    actionError: '',
    notice: '',
    busy: null,
    pendingRevoke: null,
    saved: { 'connection-1': true },
    revealed: null,
    credential: null,
    testResults: {},
  };
}

test('设置页展示地址、状态、权限和撤销操作', () => {
  const html = renderPage(state());
  assert.match(html, /https:\/\/www\.daxe\.online\/api\/mcp/);
  assert.match(html, /已授权 · 凭据已安全保存/);
  assert.match(html, /读取 \+ 写入/);
  assert.match(html, /撤销授权/);
  assert.match(html, /远程 HTTPS/);
});

test('错误分类可区分地址、网络、权限和服务发布开关', () => {
  assert.match(describeError(Object.assign(new Error('bad'), { status: 400 })), /地址或参数错误/);
  assert.match(describeError(new TypeError('Failed to fetch')), /网络错误/);
  assert.match(describeError(Object.assign(new Error('no'), { status: 403 })), /权限错误/);
  assert.match(describeError(Object.assign(new Error('disabled'), { status: 503 })), /服务错误/);
});

test('无需手动授权即可显示受管连接，页面只提供智能体选择', () => {
  const current = { ...state(), items: [] };
  const html = renderPage(current);
  assert.equal((html.match(/<select\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /授权并生成配置|连接地址|登录态无效/);
  assert.match(html, /data-mcp-state="connected">已连接/);
  assert.match(html, /开发团队/);
  assert.match(renderPage({ ...current, selectedAgentId: 'agent-dsh' }), /data-mcp-state="on-demand">随会话连接/);
  assert.match(renderPage({ ...current, agents: [], selectedAgentId: '' }), /暂无可用的智能体/);
});

test('远程发布开关关闭时展示入口已关闭', () => {
  const html = renderPage({ ...state(), remoteEnabled: false });
  assert.match(html, /远程入口已关闭/);
});
