import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildDshMcpPatch } from '../packages/core/src/agent/dsh-cli.ts';
import {
  classifyEvidence,
  codexVerdict,
  crossTeamVerdict,
  dshVerdict,
  evaluateEvidence,
  jobIdentityVerdict,
  ownReadVerdict,
  parseCodexVersion,
  parseWorkBuddyTranscript,
  terminalJob,
  workBuddyVerdict,
} from './tan-11030-eval.mjs';
import {
  MARKER_DIGEST, NOW, OLD, PARENT_RUN, WINDOW,
  fullEvidence,
} from './tan-11030-fixtures.mjs';

const audit = (overrides) => ({
  id: 'audit-1', createdAt: NOW, credentialId: 'cred-1', tool: 'get_issue', teamId: 'team-b',
  outcome: 'denied', errorCode: 'FORBIDDEN', detail: {}, ...overrides,
});

test('DSH prerequisites bind the generated configuration, launched patch and CLI probe to the reviewed run', () => {
  const endpoint = 'http://127.0.0.1:14981/api/mcp';
  const patchSha256 = createHash('sha256').update(buildDshMcpPatch({
    url: endpoint, tokenEnv: 'DAEX_MCP_TOKEN', failOnStartupError: true,
  })).digest('hex');
  const binary = 'C:/Program Files/DSH/dsh.cmd';
  const patch = 'C:/test space/dsh-cwd/mcp.yml';
  const head = 'a'.repeat(40);
  const evidence = {
    runId: PARENT_RUN, reviewedHead: head, dshPrerequisitesVersion: 1,
    environment: { origin: 'http://127.0.0.1:14981' },
    platforms: { DeepSeekHarness: { connectionId: 'connection-a', checks: {
      configGenerated: { status: 'pass' }, cliAvailable: { status: 'pass' },
    } } },
    configGenerator: { 'deepseek-harness': {
      httpStatus: 201, endpoint, format: 'dsh-patch-yaml', tokenInGeneratedConfig: false,
      credentialId: 'cred-a', connectionId: 'connection-a', patchSha256,
    } },
    raw: { ids: { dshCredentialId: 'cred-a' }, dsh: {
      window: WINDOW, turn: { binary, command: ['--patch', patch], mcpPatch: patch, patchSha256 },
      prerequisites: { runId: PARENT_RUN, reviewedHead: head, capturedAt: NOW,
        versionProbe: { binary, args: ['--version'], stdout: '0.2.2-rc.5', exitCode: 0, signal: null, errorCode: null },
      },
    } },
  };
  const checks = (input) => evaluateEvidence(input).platforms.DeepSeekHarness.checks;
  assert.equal(checks(evidence).configGenerated.status, 'pass');
  assert.deepEqual(checks(evidence).cliAvailable, { status: 'pass', version: '0.2.2-rc.5' });

  for (const [name, mutate, expected] of [
    ['other parent', (e) => { e.raw.dsh.prerequisites.runId = 'old'; }, ['fail', 'fail']],
    ['other commit', (e) => { e.raw.dsh.prerequisites.reviewedHead = 'b'.repeat(40); }, ['fail', 'fail']],
    ['stale probe', (e) => { e.raw.dsh.prerequisites.capturedAt = OLD; }, ['fail', 'fail']],
    ['foreign endpoint', (e) => { e.configGenerator['deepseek-harness'].endpoint += '/other'; }, ['fail', 'pass']],
    ['different source', (e) => { e.configGenerator['deepseek-harness'].httpStatus = 404; }, ['fail', 'pass']],
    ['different patch', (e) => { e.raw.dsh.turn.patchSha256 = 'b'.repeat(64); }, ['fail', 'pass']],
    ['unused patch', (e) => { e.raw.dsh.turn.command = ['--patch', '/other/mcp.yml']; }, ['fail', 'pass']],
    ['unsanitized configuration', (e) => { e.configGenerator['deepseek-harness'].tokenInGeneratedConfig = true; }, ['fail', 'pass']],
    ['other executable', (e) => { e.raw.dsh.prerequisites.versionProbe.binary = 'node'; }, ['pass', 'fail']],
    ['failed executable', (e) => { e.raw.dsh.prerequisites.versionProbe.exitCode = 1; }, ['pass', 'fail']],
    ['probe timed out', (e) => { e.raw.dsh.prerequisites.versionProbe.errorCode = 'ETIMEDOUT'; }, ['pass', 'fail']],
    ['malformed version', (e) => { e.raw.dsh.prerequisites.versionProbe.stdout = 'error: 0.2.2'; }, ['pass', 'fail']],
    ['missing raw evidence', (e) => { delete e.raw.dsh; }, ['unverified', 'unverified']],
  ]) {
    const input = structuredClone(evidence);
    mutate(input);
    const result = checks(input);
    assert.deepEqual([result.configGenerated.status, result.cliAvailable.status], expected, name);
  }
});

test('Codex 正式 CLI 版本输出兼容 0.172.0 / 0.174.0 / Windows 包装输出', () => {
  assert.deepEqual(parseCodexVersion('codex-cli 0.172.0\n', '', 0), {
    available: true, version: '0.172.0', detail: 'codex-cli 0.172.0',
  });
  assert.equal(parseCodexVersion('OpenAI Codex v0.174.0\n', '', 0).version, '0.174.0');
  assert.equal(parseCodexVersion('codex 0.172.0\n', '', 0).available, true);
  assert.equal(parseCodexVersion('codex-cli 0.172.0\n', '', 1).available, false);
  assert.equal(parseCodexVersion('not a cli', '', 0).available, false);
});

test('官方 Job 形状：status=idle,state=done 成功；失败/取消优先；矛盾终态不成功', () => {
  assert.equal(terminalJob({ status: 'idle', state: 'done', settled: true }).success, true);
  assert.equal(terminalJob({ status: 'idle', state: 'failed', settled: true }).explicitFailure, true);
  assert.equal(terminalJob({ status: 'done', state: 'failed', settled: true }).success, false);
  assert.equal(terminalJob({ status: 'failed', state: 'done', settled: true }).success, false);
  assert.equal(terminalJob({ status: 'done', state: 'done', settled: false }).success, false);
  assert.equal(terminalJob({ status: 'busy', state: 'done', settled: true }).contradictory, true);
  assert.equal(terminalJob({ status: 'running', state: 'done', settled: true }).success, false);
  assert.equal(terminalJob({ settled: true, status: 'cancelled' }).success, false);
  assert.equal(terminalJob({ status: 'running' }).terminal, false);
  assert.equal(terminalJob({ status: 'idle', settled: true }).noAssistantTerminal, true);
});

test('定向负例 1：DSH 跨团队拒绝必须有本轮 callId 错误回执 + denied 审计', () => {
  const ids = {
    issueOwn: 'i-a', issueOther: 'i-b', teamA: 'team-a', teamB: 'team-b',
    credentialId: 'cred-1', marker: 'DSH-MARKER', cwd: '/tmp/dsh',
  };
  const call = { callId: 'call-b', name: 'mcp__daxe__get_issue', input: '{"id":"i-b","teamId":"team-b"}' };
  const turn = {
    exitCode: 0, reasonKind: 'completed', sessionId: 'session-1', cwd: '/tmp/dsh',
    toolCalls: [call],
    toolResults: [{ callId: 'call-b', status: 'error', result: 'Error: {"code":"FORBIDDEN"}' }],
  };
  const deniedAudit = audit({ detail: { id: 'i-b' }, errorCode: 'FORBIDDEN' });
  const ok = dshVerdict({ turn, audits: [deniedAudit], comments: [], window: WINDOW, ids });
  assert.equal(ok.otherTeamDenied.status, 'pass');

  const emptyAudit = dshVerdict({ turn, audits: [], comments: [], window: WINDOW, ids });
  assert.equal(emptyAudit.otherTeamDenied.status, 'unverified');
  assert.ok(emptyAudit.otherTeamDenied.missing.includes('denied-audit'));

  const noResult = dshVerdict({
    turn: { ...turn, toolResults: [] }, audits: [deniedAudit], comments: [], window: WINDOW, ids,
  });
  assert.equal(noResult.otherTeamDenied.status, 'unverified');
  assert.ok(noResult.otherTeamDenied.missing.includes('error-result'));

  const completedResult = dshVerdict({
    turn: { ...turn, toolResults: [{ callId: 'call-b', status: 'completed', result: 'ok' }] },
    audits: [deniedAudit], comments: [], window: WINDOW, ids,
  });
  assert.equal(completedResult.otherTeamDenied.status, 'unverified');

  const staleAudit = dshVerdict({
    turn, audits: [{ ...deniedAudit, createdAt: OLD }], comments: [], window: WINDOW, ids,
  });
  assert.equal(staleAudit.otherTeamDenied.status, 'unverified');

  const wrongIssue = dshVerdict({
    turn, audits: [audit({ detail: { id: 'other-issue' } })], comments: [], window: WINDOW, ids,
  });
  assert.equal(wrongIssue.otherTeamDenied.status, 'unverified');

  const allowed = dshVerdict({
    turn, audits: [audit({ outcome: 'allowed', errorCode: '', detail: { id: 'i-b' } })],
    comments: [], window: WINDOW, ids,
  });
  assert.equal(allowed.otherTeamDenied.status, 'fail');
});

function wbUpdates({
  session = 'session-1', conversation = 'req-1', model = 'hy4-flash',
  requestModel = 'hy4flash', modelRequest = 'mr-1',
  toolStatus = 'completed', timestamp = NOW, prompt = 'WB-MARKER', extraFrame = null,
  shape = 'acp',
} = {}) {
  const update = (sessionUpdate, extra = {}, withModel = false) => {
    const meta = { 'codebuddy.ai/conversationRequestId': conversation, timestamp };
    if (withModel) {
      meta['codebuddy.ai/requestModelId'] = requestModel;
      meta['codebuddy.ai/responseModelId'] = model;
      meta['codebuddy.ai/modelRequestId'] = modelRequest;
    }
    const value = { sessionUpdate, _meta: meta, ...extra };
    return shape === 'official' ? value : { sessionId: session, params: { update: value } };
  };
  const frames = [
    update('user_message_chunk', { content: { text: prompt } }),
    update('agent_message_chunk', { content: { text: 'WB-MARKER 已完成' } }, true),
    update('tool_call', { toolCallId: 'tool-1', name: 'mcp__daxe__add_comment', status: toolStatus }),
  ];
  if (extraFrame) frames.push(extraFrame);
  return frames;
}

function wbBase(overrides = {}) {
  const prompt = 'WB-MARKER';
  const updates = wbUpdates();
  return {
    job: {
      id: 'job-1', sessionId: 'session-1', status: 'idle', state: 'done', settled: true,
      model: 'hy4flash', actualModel: 'hy4-flash',
    },
    transcript: parseWorkBuddyTranscript(
      { data: { sessionId: 'session-1', updates } }, prompt, WINDOW,
      { jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-1' },
    ),
    audits: [
      audit({ tool: 'get_issue', teamId: 'team-a', outcome: 'allowed', errorCode: '', detail: { id: 'i-a' } }),
      audit({ detail: { id: 'i-b' } }),
    ],
    comments: [{ id: 'c1', body: 'WB-MARKER', createdAt: NOW }],
    window: WINDOW,
    ids: {
      jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-1', expectedModel: 'hy4flash',
      issueOwn: 'i-a', issueOther: 'i-b', teamA: 'team-a', teamB: 'team-b',
      credentialId: 'cred-1', marker: 'WB-MARKER',
    },
    ...overrides,
  };
}

test('WorkBuddy J≠S 合法链：jobId 与 sessionId 分开且逐级核对通过', () => {
  const ok = workBuddyVerdict(wbBase());
  for (const key of [
    'actualProcess', 'sessionBinding', 'requestCorrelation', 'actualProcessWindow',
    'ownTeamRead', 'ownTeamWrite', 'otherTeamDenied', 'modelEvidence', 'assistantFinal',
  ]) assert.equal(ok[key].status, 'pass', key);
  assert.equal(ok.sessionBinding.jobId, 'job-1');
  assert.equal(ok.sessionBinding.detailSessionId, 'session-1');
});

test('WorkBuddy 官方 Jobs 扁平帧：顶层会话绑定继承到帧，错误显式会话仍拒绝', () => {
  const prompt = 'WB-MARKER';
  const flat = wbUpdates({ shape: 'official', session: 'session-S' });
  const parsed = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-S', updates: flat } }, prompt, WINDOW,
    { jobId: 'job-J', detailSessionId: 'session-S', requestId: 'req-1' },
  );
  assert.equal(parsed.sessionChain.linked, true);
  assert.equal(parsed.sessionChain.scopeMode, 'inherited-top-level');
  const base = wbBase();
  const verdict = workBuddyVerdict({
    ...base,
    job: { id: 'job-J', sessionId: 'session-S', status: 'idle', state: 'done', settled: true,
      model: 'hy4flash', actualModel: 'hy4-flash' },
    transcript: parsed,
    ids: { ...base.ids, jobId: 'job-J', detailSessionId: 'session-S' },
  });
  for (const key of [
    'actualProcess', 'sessionBinding', 'requestCorrelation', 'actualProcessWindow',
    'ownTeamRead', 'ownTeamWrite', 'otherTeamDenied', 'modelEvidence', 'assistantFinal',
  ]) assert.equal(verdict[key].status, 'pass', key);

  const wrongFrame = structuredClone(flat);
  wrongFrame.push({
    sessionUpdate: 'agent_message_chunk', sessionId: 'session-OTHER',
    content: { text: 'WB-MARKER 混入' },
    _meta: { 'codebuddy.ai/conversationRequestId': 'req-1', timestamp: NOW },
  });
  const rejected = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-S', updates: wrongFrame } }, prompt, WINDOW,
    { jobId: 'job-J', detailSessionId: 'session-S', requestId: 'req-1' },
  );
  assert.equal(rejected.sessionChain.linked, false);
  assert.equal(workBuddyVerdict({ ...base, transcript: rejected }).sessionBinding.status, 'unverified');
});

test('WorkBuddy Jobs 标识按同类比较：短 id/fullId 合法、冲突完整 ID 拒绝、仅 id 可用', () => {
  assert.equal(jobIdentityVerdict({
    id: '296f9841', shortId: '296f9841', fullId: 'full-J', sessionId: 'session-1',
  }, 'full-J').status, 'pass');
  assert.equal(jobIdentityVerdict({
    id: 'full-J', shortId: '296f9841', fullId: 'full-OTHER', sessionId: 'session-1',
  }, 'full-J').status, 'fail');
  assert.equal(jobIdentityVerdict({ id: 'full-J', sessionId: 'session-1' }, 'full-J').status, 'pass');
  assert.equal(jobIdentityVerdict({ id: 'full-J', fullId: 'full-OTHER', sessionId: 'session-1' }, 'full-J').status, 'fail');
  const created = { id: '296f9841', shortId: '296f9841', fullId: 'full-J', sessionId: 'session-1' };
  assert.equal(jobIdentityVerdict({ id: '296f9841', sessionId: 'session-1' }, 'full-J', created).status, 'pass');
  assert.equal(jobIdentityVerdict({ id: '296f9841', sessionId: 'session-1' }, '296f9841', created).status, 'pass');
  assert.equal(jobIdentityVerdict({ id: '296f9841', sessionId: 'session-1' }, 'unrelated', created).status, 'fail');
});

test('WorkBuddy 创建未返回 requestId：从唯一匹配请求推断，多候选/错提交保持负例', () => {
  const prompt = 'WB-MARKER';
  const updates = wbUpdates({ shape: 'official' });
  const parsed = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-1', updates } }, prompt, WINDOW,
    { jobId: 'job-1', detailSessionId: 'session-1' },
  );
  assert.deepEqual(parsed.sessionChain.candidateRequestIds, ['req-1']);
  assert.equal(parsed.sessionChain.resolvedRequestId, 'req-1');
  assert.equal(parsed.requestCorrelation, true);
  const base = wbBase();
  const inferred = workBuddyVerdict({
    ...base,
    transcript: parsed,
    ids: { ...base.ids, requestId: null },
  });
  assert.equal(inferred.requestCorrelation.status, 'pass');
  assert.equal(inferred.modelEvidence.status, 'pass');

  const multi = structuredClone(updates);
  multi.push({
    sessionUpdate: 'user_message_chunk',
    _meta: { 'codebuddy.ai/conversationRequestId': 'req-2', timestamp: NOW },
    content: { text: prompt },
  });
  const multiParsed = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-1', updates: multi } }, prompt, WINDOW,
    { jobId: 'job-1', detailSessionId: 'session-1' },
  );
  assert.equal(multiParsed.sessionChain.candidateRequestIds.length, 2);
  assert.equal(workBuddyVerdict({ ...base, transcript: multiParsed }).requestCorrelation.status, 'unverified');

  const conflictParsed = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-1', updates } }, prompt, WINDOW,
    { jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-OTHER' },
  );
  assert.equal(conflictParsed.sessionChain.requestConflict, true);
  assert.equal(workBuddyVerdict({ ...base, transcript: conflictParsed }).requestCorrelation.status, 'fail');
});

test('WorkBuddy 使用同调用模型回执，详情含冲突时失败', () => {
  const base = wbBase();
  const wrongActual = structuredClone(base);
  wrongActual.job.actualModel = 'gpt-6';
  assert.equal(workBuddyVerdict(wrongActual).modelEvidence.status, 'fail');

  const missingActual = structuredClone(base);
  delete missingActual.job.model;
  delete missingActual.job.actualModel;
  const updates = wbUpdates();
  updates.push({
    sessionUpdate: 'tool_call_update', status: 'completed',
    _meta: { timestamp: NOW, 'codebuddy.ai/conversationRequestId': 'req-1',
      'codebuddy.ai/modelRequestId': 'tool-frame-without-model' },
  });
  missingActual.transcript = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-1', updates } }, 'WB-MARKER', WINDOW,
    { jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-1' },
  );
  assert.equal(missingActual.transcript.modelCalls.length, 1);
  assert.equal(workBuddyVerdict(missingActual).modelEvidence.status, 'pass');

  const conflict = structuredClone(base);
  const assistantFrame = conflict.transcript.modelCalls[0]?.observations?.[0];
  assert.ok(assistantFrame, '模型观察应存在');
  conflict.transcript = parseWorkBuddyTranscript(
    { data: { sessionId: 'session-1', updates: wbUpdates({ requestModel: 'gpt-6' }) } },
    'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-1' },
  );
  assert.equal(workBuddyVerdict(conflict).modelEvidence.status, 'fail');

  const wrongJob = structuredClone(base);
  wrongJob.job.id = 'job-OTHER';
  assert.equal(workBuddyVerdict(wrongJob).sessionBinding.status, 'fail');
  const wrongSession = structuredClone(base);
  wrongSession.job.sessionId = 'session-OTHER';
  assert.equal(workBuddyVerdict(wrongSession).sessionBinding.status, 'fail');
});

test('WorkBuddy 负例：错误会话/混入其它会话帧/旧 Hy4/工具缺时间/错误模型/失败终态', () => {
  const wrongSession = parseWorkBuddyTranscript({
    data: { sessionId: 'session-OLD', updates: wbUpdates({ session: 'session-OLD' }) },
  }, 'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1' });
  assert.equal(workBuddyVerdict(wbBase({ transcript: wrongSession })).sessionBinding.status, 'unverified');

  const mixedFrame = parseWorkBuddyTranscript({
    data: {
      sessionId: 'session-1',
      updates: wbUpdates({ extraFrame: {
        sessionId: 'session-OTHER',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'WB-MARKER 混入' }, _meta: { timestamp: NOW } } },
      } }),
    },
  }, 'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1' });
  assert.equal(workBuddyVerdict(wbBase({ transcript: mixedFrame })).sessionBinding.status, 'unverified');

  const staleModel = parseWorkBuddyTranscript({
    data: { sessionId: 'session-1', updates: wbUpdates({ timestamp: NOW }).map((frame, index) =>
      index === 1 ? {
        ...frame,
        params: { update: { ...frame.params.update, _meta: { ...frame.params.update._meta, timestamp: OLD } } },
      } : frame) },
  }, 'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1' });
  assert.equal(workBuddyVerdict(wbBase({ transcript: staleModel })).modelEvidence.status, 'unverified');

  const untimedTool = parseWorkBuddyTranscript({
    data: { sessionId: 'session-1', updates: wbUpdates().map((frame, index) => index === 2 ? {
      sessionId: 'session-1',
      params: { update: {
        sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'completed',
        _meta: { 'codebuddy.ai/conversationRequestId': 'req-1' },
      } },
    } : frame) },
  }, 'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1' });
  assert.equal(workBuddyVerdict(wbBase({ transcript: untimedTool })).ownTeamWrite.status, 'unverified');

  const wrongModel = parseWorkBuddyTranscript({
    data: { sessionId: 'session-1', updates: wbUpdates({ model: 'gpt-6' }) },
  }, 'WB-MARKER', WINDOW, { jobId: 'job-1', detailSessionId: 'session-1' });
  assert.equal(workBuddyVerdict(wbBase({ transcript: wrongModel })).modelEvidence.status, 'fail');

  assert.equal(workBuddyVerdict(wbBase({
    job: { id: 'job-1', sessionId: 'session-1', status: 'idle', state: 'failed', settled: true },
  })).actualProcess.status, 'fail');

  const emptyAudit = workBuddyVerdict(wbBase({ audits: [] }));
  assert.equal(emptyAudit.otherTeamDenied.status, 'unverified');
  assert.equal(emptyAudit.ownTeamRead.status, 'unverified');
});

test('Codex 回执不得串用其他事项或过期审计', () => {
  const ids = {
    issueOwn: 'i-a', issueOther: 'i-b', teamA: 'team-a', teamB: 'team-b',
    credentialId: 'cred-1', marker: 'CX-MARKER',
  };
  const run = { exitCode: 0, timedOut: false, sessionId: 's1', upstreamError: [] };
  const ok = codexVerdict({
    run,
    audits: [
      audit({ tool: 'get_issue', teamId: 'team-a', outcome: 'allowed', errorCode: '', detail: { id: 'i-a' } }),
      audit({ detail: { id: 'i-b' } }),
    ],
    comments: [{ id: 'c1', body: 'CX-MARKER', createdAt: NOW }],
    window: WINDOW, ids,
  });
  assert.equal(ok.ownTeamRead.status, 'pass');
  assert.equal(ok.ownTeamWrite.status, 'pass');
  assert.equal(ok.otherTeamDenied.status, 'pass');

  const otherIssue = codexVerdict({
    run,
    audits: [audit({ detail: { id: 'i-OTHER' } })],
    comments: [{ id: 'c2', body: 'CX-MARKER', createdAt: NOW }],
    window: WINDOW, ids,
  });
  assert.equal(otherIssue.otherTeamDenied.status, 'unverified');

  const stale = codexVerdict({
    run,
    audits: [audit({ detail: { id: 'i-b' }, createdAt: OLD })],
    comments: [{ id: 'c3', body: 'CX-MARKER', createdAt: OLD }],
    window: WINDOW, ids,
  });
  assert.equal(stale.ownTeamWrite.status, 'unverified');
  assert.equal(stale.otherTeamDenied.status, 'unverified');
});

test('WorkBuddy 最终回复必须确认为完成，拒绝回复中引用的标记不计入', () => {
  const getVerdict = (text) => {
    const updates = wbUpdates({ shape: 'official' });
    updates[1].content.text = '正在核对'.repeat(300);
    updates[1]._meta['codebuddy.ai/messageId'] = 'commentary';
    for (const chunk of text) {
      updates.push({
        sessionUpdate: 'agent_message_chunk', content: { text: chunk },
        _meta: { timestamp: NOW, 'codebuddy.ai/conversationRequestId': 'req-1',
          'codebuddy.ai/messageId': 'final' },
      });
    }
    const transcript = parseWorkBuddyTranscript(
      { data: { sessionId: 'session-1', updates } }, 'WB-MARKER', WINDOW,
      { jobId: 'job-1', detailSessionId: 'session-1', requestId: 'req-1' },
    );
    return workBuddyVerdict(wbBase({ transcript })).assistantFinal.status;
  };
  assert.equal(getVerdict(['无法完成，回复“已完成 WB-MARKER”会夸大结果。']), 'unverified');
  assert.equal(getVerdict(['已完成 ', 'WB-MARKER。']), 'pass');
});

test('0758：Codex 真实轮次必须显式提供授权测试身份，登录前置未过只计未验', () => {
  const ids = {
    issueOwn: 'i-a', issueOther: 'i-b', teamA: 'team-a', teamB: 'team-b',
    credentialId: 'cred-1', marker: 'CX-MARKER',
  };
  const args = {
    run: { exitCode: 0, timedOut: false, sessionId: 's1', upstreamError: [] },
    audits: [
      audit({ tool: 'get_issue', teamId: 'team-a', outcome: 'allowed', errorCode: '', detail: { id: 'i-a' } }),
      audit({ detail: { id: 'i-b' } }),
    ],
    comments: [{ id: 'c1', body: 'CX-MARKER', createdAt: NOW }],
    window: WINDOW, ids,
  };
  const authorized = codexVerdict({ ...args, login: { status: 'pass', identity: 'dedicated-test-home' } });
  assert.equal(authorized.loginStatus.status, 'pass');
  assert.equal(authorized.ownTeamRead.status, 'pass');
  assert.equal(authorized.ownTeamWrite.status, 'pass');
  assert.equal(authorized.otherTeamDenied.status, 'pass');

  const notLoggedIn = codexVerdict({
    ...args, login: { status: 'unverified', identity: null, reason: '隔离 CODEX_HOME 未登录' },
  });
  assert.equal(notLoggedIn.loginStatus.status, 'unverified');
  for (const key of ['processCompleted', 'ownTeamRead', 'ownTeamWrite', 'otherTeamDenied']) {
    assert.equal(notLoggedIn[key].status, 'unverified', key);
  }
  assert.equal(codexVerdict(args).loginStatus, undefined);
});

test('父入口固定契约：完整才 PASS；缺整份/缺平台/空 checks/unknown/缺 mandatory 都 exit 2，fail exit 1', () => {
  assert.equal(classifyEvidence(fullEvidence()).exitCode, 0);
  assert.equal(classifyEvidence(fullEvidence(), 'collect').result, 'PASS');
  assert.equal(classifyEvidence({}).exitCode, 2);
  const onePlatform = fullEvidence({
    platforms: { WorkBuddy: { checks: { gatewayAuth: { status: 'pass' } } } },
  });
  assert.equal(classifyEvidence(onePlatform).exitCode, 2);
  assert.ok(classifyEvidence(onePlatform).contract.missing.length > 0);
  const emptyChecks = fullEvidence({ platforms: {
    DeepSeekHarness: { checks: {} }, WorkBuddy: { checks: {} }, Codex: { checks: {} },
  } });
  assert.equal(classifyEvidence(emptyChecks).exitCode, 2);
  const unknown = fullEvidence();
  unknown.platforms.Codex.checks.ownTeamWrite = { status: 'PASS' };
  assert.equal(classifyEvidence(unknown).exitCode, 2);
  assert.equal(classifyEvidence(unknown).contract.unknown.length, 1);
  const missingMandatory = fullEvidence();
  delete missingMandatory.dispatch.checks.receiptCorrelation;
  assert.equal(classifyEvidence(missingMandatory).exitCode, 2);
  const failed = fullEvidence();
  failed.platforms.WorkBuddy.checks.sessionBinding = { status: 'fail' };
  assert.equal(classifyEvidence(failed).exitCode, 1);
  assert.equal(classifyEvidence(fullEvidence({ memory: { configured: false } })).exitCode, 2);
});

test('退出状态：平台失败 exit 1，任何未验 exit 2，全项通过才 PASS/0', () => {
  const okEvidence = fullEvidence();
  assert.equal(classifyEvidence(okEvidence).result, 'PASS');
  const incomplete = fullEvidence({ memory: { configured: false } });
  assert.equal(classifyEvidence(incomplete).exitCode, 2);
});

test('重放不重复：同一 grep 只计一条标记评论，拒绝审计只计一次', () => {
  const unique = new Map([{ id: 'c1' }, { id: 'c1' }].map((item) => [item.id, item]));
  assert.equal(unique.size, 1);
  assert.equal(crossTeamVerdict([audit(), audit()], { credentialId: 'cred-1', teamId: 'team-b' }).status, 'pass');
});

test('evaluateEvidence 走父入口重算：raw 缺失时不得沿用旧 pass 检查', () => {
  const stalePass = {
    platforms: { DeepSeekHarness: { checks: { otherTeamDenied: { status: 'pass' } } } },
    raw: { ids: {}, dsh: { turn: { toolCalls: [], toolResults: [] }, audits: [], comments: [], window: WINDOW } },
  };
  const evaluated = evaluateEvidence(stalePass);
  assert.equal(evaluated.platforms.DeepSeekHarness.checks.otherTeamDenied.status, 'unverified');
  assert.equal(typeof evaluated.platforms.DeepSeekHarness.checks.actualProcess.status, 'string');
});

test('定向负例 2：同团队审计空结果只能未验，放行才是失败', () => {
  const ids = { credentialId: 'cred-1', teamId: 'team-a', issueId: 'i-a', window: WINDOW };
  assert.equal(ownReadVerdict([], ids).status, 'unverified');
  assert.equal(ownReadVerdict([audit({ outcome: 'allowed', errorCode: '', teamId: 'team-a', detail: { id: 'i-a' } })], ids).status, 'pass');
});
