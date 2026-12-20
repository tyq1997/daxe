import assert from 'node:assert/strict';
import test from 'node:test';
import { approveNativeAcpMemory, nativeAcpMemoryServers, workBuddyMemoryAllowedTools } from '../src/native-acp.ts';

const memory = { url: 'http://127.0.0.1:9000/api/mcp', token: 'turn-token',
  tools: ['search_team_memory', 'save_team_memory'], writable: true, teamMemory: true };
const options = [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }];
const once = { outcome: { outcome: 'selected', optionId: 'once' } };
const antigravity = (tool: string, server = 'daxe_memory') => ({
  sessionId: 'current', toolCall: { rawInput: { ServerName: server, ToolName: tool } }, options,
});
const workbuddy = (tool: string) => ({
  sessionId: 'current', toolCall: {
    _meta: { 'codebuddy.ai/toolName': 'DeferExecuteTool' }, rawInput: { toolName: tool },
  }, options,
});

test('native ACP sends authenticated MCP setup only for a turn with team-memory access', () => {
  assert.deepEqual(nativeAcpMemoryServers(undefined, {}), []);
  assert.deepEqual(nativeAcpMemoryServers({ ...memory, teamMemory: false }, {}), []);
  assert.throws(() => nativeAcpMemoryServers(memory, {}), /HTTP MCP/);
  assert.deepEqual(nativeAcpMemoryServers(memory, { agentCapabilities: { mcpCapabilities: { http: true } } }), [
    { type: 'http', name: 'daxe_memory', url: memory.url, headers: [{ name: 'Authorization', value: 'Bearer turn-token' }] },
  ]);
});

test('native ACP grants only the verified Daxe Memory tool and session for a single call', () => {
  const readOnly = { ...memory, writable: false };
  assert.deepEqual(approveNativeAcpMemory(antigravity('search_team_memory'), 'current', readOnly), once);
  assert.deepEqual(approveNativeAcpMemory(workbuddy('mcp__daxe_memory__search_team_memory'), 'current', readOnly), once);
  const direct = (tool: string) => ({ sessionId: 'current', toolCall: { _meta: { 'codebuddy.ai/toolName': tool } }, options });
  assert.deepEqual(approveNativeAcpMemory(direct('mcp__daxe_memory__search_team_memory'), 'current', readOnly), once);
  assert.deepEqual(approveNativeAcpMemory(direct('mcp__daxe_memory__save_team_memory'), 'current', memory), once);
  assert.equal(approveNativeAcpMemory(direct('mcp__daxe_memory__save_team_memory'), 'current', readOnly), undefined);
  for (const request of [antigravity('save_team_memory'), workbuddy('mcp__daxe_memory__save_team_memory')]) {
    assert.deepEqual(approveNativeAcpMemory(request, 'current', memory), once);
    assert.equal(approveNativeAcpMemory(request, 'current', readOnly), undefined);
    assert.equal(approveNativeAcpMemory(request, 'other-session', memory), undefined);
    assert.equal(approveNativeAcpMemory(request, 'current', { ...memory, tools: ['search_team_memory'] }), undefined);
    assert.equal(approveNativeAcpMemory({ ...request, options: options.slice(0, 1) }, 'current', memory), undefined);
  }
  assert.equal(approveNativeAcpMemory(antigravity('search_team_memory', 'different'), 'current', memory), undefined);
  assert.equal(approveNativeAcpMemory(workbuddy('mcp__other__search_team_memory'), 'current', memory), undefined);
  assert.equal(approveNativeAcpMemory(antigravity('run_terminal_command'), 'current', memory), undefined);
});

test('WorkBuddy only grants temporary rules for Daxe Memory tools authorized for that turn', () => {
  assert.deepEqual(workBuddyMemoryAllowedTools(undefined), []);
  assert.deepEqual(workBuddyMemoryAllowedTools({ ...memory, teamMemory: false }), []);
  assert.deepEqual(workBuddyMemoryAllowedTools({ ...memory, writable: false }), ['mcp__daxe_memory__search_team_memory']);
  assert.deepEqual(workBuddyMemoryAllowedTools({ ...memory, tools: [...memory.tools, 'run_terminal_command'] }),
    ['mcp__daxe_memory__search_team_memory', 'mcp__daxe_memory__save_team_memory']);
});