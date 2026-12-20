import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAcpTraceEmitter,
  DshChatHistory,
  formatToolTraceStep,
  mergeTraceStep,
  type NativeChatTraceStep,
} from '../src/index.ts';

test('formatToolTraceStep formats common tool calls with Chinese labels', () => {
  const cmd = formatToolTraceStep({
    id: 'c1',
    toolName: 'bash',
    args: { description: 'Check LAN reachability', command: 'ping 127.0.0.1' },
    status: 'running',
  });
  assert.equal(cmd.toolName, 'run_command');
  assert.equal(cmd.label, '运行命令 · Check LAN reachability');
  assert.equal(cmd.detail, 'ping 127.0.0.1');
  assert.equal(cmd.status, 'running');

  const read = formatToolTraceStep({
    id: 'r1',
    toolName: 'read_file',
    args: { path: 'C:\\repo\\src\\index.ts', StartLine: '1', EndLine: '20' },
  });
  assert.equal(read.toolName, 'read_file');
  assert.equal(read.label, '读取 index.ts');
  assert.equal(read.detail, 'C:\\repo\\src\\index.ts (L1-L20)');

  const grep = formatToolTraceStep({
    id: 'g1',
    toolName: 'grep',
    args: { pattern: 'mcp|forward', path: 'apps/server' },
  });
  assert.equal(grep.toolName, 'search_files');
  assert.equal(grep.label, '搜索文件内容 · mcp|forward');

  const mcp = formatToolTraceStep({
    id: 'm1',
    toolName: 'mcp__daxe__search_issues',
    status: 'done',
  });
  assert.equal(mcp.toolName, 'call_mcp_tool');
  assert.equal(mcp.label, '调用 MCP · search_issues');
});

test('createAcpTraceEmitter and mergeTraceStep accumulate thinking and upsert tools', () => {
  let trace: NativeChatTraceStep[] = [];
  const emitter = createAcpTraceEmitter((step, opts) => {
    trace = mergeTraceStep(trace, step, opts);
  });

  emitter.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First ' } });
  emitter.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought.' } });
  assert.equal(trace.length, 1);
  assert.equal(trace[0]?.kind, 'thinking');
  assert.equal(trace[0]?.detail, 'First thought.');
  assert.equal(trace[0]?.status, 'running');

  emitter.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    title: 'Inspect repo',
    kind: 'execute',
    rawInput: { command: 'git status' },
    status: 'in_progress',
  });
  assert.equal(trace.length, 2);
  assert.equal(trace[0]?.status, 'done');
  assert.equal(trace[1]?.id, 'tc-1');
  assert.equal(trace[1]?.status, 'running');
  assert.equal(trace[1]?.label, '运行命令 · Inspect repo');

  emitter.observe({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    status: 'completed',
  });
  assert.equal(trace.length, 2);
  assert.equal(trace[1]?.status, 'done');
  assert.equal(trace[1]?.label, '运行命令 · Inspect repo');

  emitter.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Second thought.' } });
  emitter.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } });
  emitter.finish();
  assert.equal(trace.length, 3);
  assert.equal(trace[2]?.kind, 'thinking');
  assert.equal(trace[2]?.detail, 'Second thought.');
  assert.equal(trace[2]?.status, 'done');
});

test('DshChatHistory extracts thinking and tool_use blocks including active trailing trace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const sessionId = 'session-trace-001';
  const sessionDir = join(dir, 'ws', sessionId);
  mkdirSync(sessionDir, { recursive: true });

  const now = Date.now();
  const lines = [
    JSON.stringify({ type: 'session', id: sessionId, version: 4, cwd, createdAt: now - 5000 }),
    JSON.stringify({ type: 'turn/start', seq: 1, time: now - 4000, data: {} }),
    JSON.stringify({ type: 'user/message', seq: 2, time: now - 3900, data: { content: 'Check status' } }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 3,
      time: now - 3000,
      data: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking local DB first.' },
            { type: 'tool_use', id: 'call-1', name: 'bash', input: { description: 'Inspect DB', command: 'ls -la' } },
          ],
        },
      },
    }),
  ];
  writeFileSync(join(sessionDir, 'session.v4.jsonl'), lines.join('\n') + '\n', 'utf8');

  const history = new DshChatHistory(dir, () => true);
  const runningSnap = await history.read(sessionId);
  assert.ok(runningSnap);
  assert.equal(runningSnap.messages.length, 2);
  assert.equal(runningSnap.messages[1]?.role, 'assistant');
  assert.equal(runningSnap.messages[1]?.status, 'streaming');
  assert.equal(runningSnap.messages[1]?.trace?.length, 2);
  assert.equal(runningSnap.messages[1]?.trace?.[0]?.kind, 'thinking');
  assert.equal(runningSnap.messages[1]?.trace?.[1]?.label, '运行命令 · Inspect DB');
});
