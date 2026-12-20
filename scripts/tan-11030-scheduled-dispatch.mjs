import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// WorkBuddy versions wrap MCP content as either text blocks or serialized JSON.
export function replayReceipt(content, runId, issueId, depth = 0) {
  if (!content || depth > 6) return false;
  if (typeof content === 'string') {
    try { return replayReceipt(JSON.parse(content), runId, issueId, depth + 1); } catch { return false; }
  }
  if (Array.isArray(content)) return content.some(part => replayReceipt(part, runId, issueId, depth + 1));
  if (content.duplicate === true && content.runId === runId && content.issueId === issueId) return true;
  return [content.text, content.content, content.result, content.structuredContent]
    .some(part => part && replayReceipt(part, runId, issueId, depth + 1));
}

// A single fresh issue marker is stored only in the schedule goal. The model
// receives it through Daxe's timer and task brief, never from a CLI prompt.
export async function collectScheduledDispatch({
  api, sqlite, origin, suffix, planner, worker, projectId, teamId, parent, labelId,
  runChild, timeoutMs, audit,
}) {
  const marker = `SCHEDULED-${suffix}`;
  const request = async (method, path, body) => {
    const reply = await api(method, path, body);
    assert.ok(reply.status >= 200 && reply.status < 300, `${method} ${path}: HTTP ${reply.status}`);
    return reply.body;
  };
  const issues = async () => (await request('GET', `/api/issues?teamId=${teamId}`)).items;
  const before = await issues();
  assert.ok(!before.some(issue => issue.title.includes(marker)), '目标事项已存在');
  const config = await request('PUT', '/api/schedule/configs', {
    scope: 'project', refId: projectId, agentId: planner.id, frequencySeconds: 30,
    conditions: { query: parent.title, states: ['todo'] },
    goal: [
      `请只使用 Daxe MCP 工具。先用 get_issue 读取团队 ${teamId} 的目标事项 ${parent.id}。`,
      `在项目 ${projectId} 建一个 todo，标题包含 ${marker}，请根据目标设计标题和说明。`,
      `唯一标签为 ${labelId}，执行者留空。用 plan_issue_dispatch 创建一个 create 计划并 apply_dispatch_plan。`,
      '再用同一 planId 执行一次以验证幂等。只处理这个目标，不操作文件或运行终端。',
    ].join(' '),
  });
  const started = Date.now();
  const lookup = sqlite.prepare(
    'SELECT id, status FROM runs WHERE issue_id = ? AND agent_id = ? ORDER BY started_at DESC LIMIT 1',
  );
  let run;
  try {
    do {
      run = lookup.get(parent.id, planner.id);
      if (run && ['succeeded', 'failed', 'canceled', 'awaiting_approval'].includes(run.status)) break;
      await delay(500);
    } while (Date.now() - started < timeoutMs + 45_000);
    assert.equal(run?.status, 'succeeded', '定时启动的 DSH 未完成');
  } finally {
    await request('POST', '/api/schedule/pause', { scope: 'project', refId: projectId, paused: true });
  }
  const confirmation = sqlite.prepare(
    `SELECT c.schedule_run_id AS timerRun, c.worker_run_id AS run, r.state, r.delivered
       FROM schedule_delivery_confirmations c JOIN schedule_runs r ON r.id = c.schedule_run_id
      WHERE c.config_id = ? AND c.issue_id = ? AND c.worker_run_id = ?`,
  ).get(config.id, parent.id, run.id);
  assert.ok(confirmation?.state === 'succeeded' && confirmation.delivered === 1, '调度目标没有同一运行的交付确认');
  const binding = sqlite.prepare(
    'SELECT upstream_session_id AS session FROM agent_connections WHERE agent_id = ? AND last_run_id = ?',
  ).get(planner.id, run.id);
  assert.ok(binding?.session, '缺少 DSH 的真实上游会话');
  const events = sqlite.prepare(
    "SELECT type, payload FROM run_events WHERE run_id = ? AND type IN ('tool_call', 'tool_result') ORDER BY seq",
  ).all(run.id).map(row => ({ type: row.type, ...JSON.parse(row.payload) }));
  const successful = events.filter(e => e.type === 'tool_call' && events.some(
    result => result.type === 'tool_result' && result.callId === e.callId && result.ok === true,
  ));
  const toolCalls = (name) => successful.filter(e => e.name.endsWith(`__${name}`));
  assert.ok(toolCalls('get_issue').some(e => e.arguments?.id === parent.id), '调度 Agent 未读取本轮目标');
  assert.ok(toolCalls('plan_issue_dispatch').length > 0, '调度 Agent 未制定计划');
  const audits = audit().filter(row => row.credentialId === planner.credentialId && row.outcome === 'allowed'
    && Date.parse(row.createdAt) >= started - 1000);
  assert.ok(['get_issue', 'plan_issue_dispatch', 'apply_dispatch_plan'].every(tool => audits.some(a => a.tool === tool)));
  const after = await issues();
  const matches = after.filter(i => i.title.includes(marker));
  assert.equal(after.length, before.length + 1);
  assert.equal(matches.length, 1);
  const child = await request('GET', `/api/issues/${matches[0].id}`);
  assert.ok(child.labelIds.includes(labelId) && child.projectId === projectId);
  const ledger = sqlite.prepare('SELECT plan_id AS plan FROM dispatch_create_ledger WHERE team_id = ? AND issue_id = ?')
    .all(teamId, child.id);
  assert.equal(ledger.length, 1, '新事项缺少唯一的创建记录');
  const applied = toolCalls('apply_dispatch_plan').filter(e => e.arguments?.planId === ledger[0].plan);
  assert.ok(new Set(applied.map(e => e.callId)).size >= 2, '实际建单的计划未被模型重放');
  const workerProof = await collectWorker({ request, origin, worker, child, teamId, suffix, labelId, marker, runChild, timeoutMs });
  assert.equal((await issues()).length, after.length);
  return {
    parentIssue: parent.id, issue: child.id, label: labelId, timerConfig: config.id, timerRun: confirmation.timerRun,
    timerPlannerRun: confirmation.run, scheduledDeliveries: confirmation.delivered, createdIssues: after.length - before.length,
    plannerRun: run.id, plannerSession: binding.session, plan: ledger[0].plan, replayCallIds: applied.map(e => e.callId),
    plannerCalls: successful.map(e => ({ callId: e.callId, name: e.name })),
    auditIds: audits.map(a => a.id), ...workerProof,
  };
}

async function collectWorker({ request, origin, worker, child, teamId, suffix, labelId, marker, runChild, timeoutMs }) {
  const { server, cwd, token, id, cli } = worker;
  assert.equal(server.url, new URL('/api/agent-worker/mcp', origin).href);
  assert.equal(server.headers?.Authorization, 'Bearer ${DAEX_AGENT_TOKEN}');
  const tools = ['claim_issue', 'renew_issue_lease', 'report_issue_result'];
  const names = tools.map(name => `mcp__daxe-worker__${name}`);
  const file = join(cwd, '.mcp.json');
  const settings = join(cwd, '.codebuddy', 'settings.local.json');
  mkdirSync(join(cwd, '.codebuddy'), { recursive: true });
  writeFileSync(file, JSON.stringify({ mcpServers: { 'daxe-worker': { ...server, defer_loading: false,
    tools: Object.fromEntries(tools.map(name => [name, { defer_loading: false }])) } } }));
  writeFileSync(settings, JSON.stringify({ enabledMcpjsonServers: ['daxe-worker'],
    permissions: { allow: names, deny: ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch'] } }));
  const sessionKey = `worker-${suffix}`;
  const summary = `scheduled-result-${suffix}`;
  const reply = await runChild({ command: process.execPath, cwd, timeoutMs, env: {
    DAEX_AGENT_TOKEN: token, DAEX_MCP_TOKEN: '', DEEPSEEK_API_KEY: '',
  }, args: [
    cli, '--print', '--output-format', 'stream-json', '--verbose', '--model', 'hy4flash',
    '--mcp-config', file, '--settings', settings, '--strict-mcp-config', '--permission-mode', 'dontAsk',
    '--tools', ['default', ...names.map(name => `NoDefer(${name})`)].join(','), '--allowedTools', names.join(','),
    '--disallowedTools', 'Bash,Write,Edit,WebFetch,WebSearch',
  ], stdin: [
    `用 claim_issue 领取工作，deviceId=worker-${suffix}，cwd=${cwd}，sessionKey=${sessionKey}。`,
    `核对标题含 ${marker} 且标签含 ${labelId}，否则停止。用同一 runId 执行 renew_issue_lease。`,
    `用 report_issue_result 回报 succeeded，summary 精确填写 ${summary}。再用完全相同的参数回报一次验证幂等。只用以上三项工具。`,
  ].join('\n') });
  assert.equal(reply.exitCode, 0, 'WorkBuddy 未正常退出');
  const frames = reply.stdout.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const blocks = (type, kind) => frames.filter(frame => frame.type === type)
    .flatMap(frame => frame.message?.content ?? []).filter(block => block.type === kind);
  const calls = blocks('assistant', 'tool_use');
  const replies = blocks('user', 'tool_result');
  const final = frames.findLast(frame => frame.type === 'result');
  const models = frames.filter(frame => frame.type === 'assistant').map(frame => frame.message?.model).filter(Boolean);
  assert.ok(final?.session_id && !final.is_error && models.length && models.every(model => /^hy4[-_ ]?flash$/i.test(model)));
  const workerCalls = tools.map(name => calls.filter(call => call.name.endsWith(`__${name}`)));
  assert.deepEqual(workerCalls.map(list => list.length), [1, 1, 2]);
  for (const call of workerCalls.flat()) assert.ok(replies.some(r => r.tool_use_id === call.id && !r.is_error));
  const sessions = (await request('GET', `/api/agent-worker/sessions?teamId=${teamId}&issueId=${child.id}`)).items;
  const bound = sessions.find(s => s.issueId === child.id && s.agentId === id && s.sessionKey === sessionKey);
  assert.ok(bound?.runId && [...workerCalls[1], ...workerCalls[2]].every(c => c.input?.runId === bound.runId));
  const replay = replies.find(r => r.tool_use_id === workerCalls[2][1].id);
  assert.ok(replayReceipt(replay.content, bound.runId, child.id), 'Worker 重传没有同一事项和执行的去重回执');
  const comments = (await request('GET', `/api/issues/${child.id}/comments`)).items.filter(c => c.body.includes(summary));
  assert.equal(comments.length, 1);
  const audit = (await request('GET', '/api/dispatch/audit?limit=200')).items.filter(a => a.issueId === child.id && a.agentId === id);
  assert.ok(audit.some(a => a.action === 'assign' && a.detail === 'label'));
  assert.ok(audit.some(a => a.action === 'dispatch' && a.detail.includes(bound.runId)));
  return { workerRun: bound.runId, workerSession: final.session_id, model: models[0], comment: comments[0].id,
    workerCalls: workerCalls.flat().map(c => ({ callId: c.id, name: c.name })) };
}
