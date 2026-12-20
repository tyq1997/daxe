import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REQUIRED_EVIDENCE } from './tan-11030-eval.mjs';
import { parseCodexLogin, planChildLaunch } from './tan-11030-codex-login-probe.mjs';
import {
  NOW, PARENT_RUN, WINDOW,
  CODEX_DEDICATED_HOME_DIGEST, CODEX_ISOLATED_HOME_DIGEST, codexEvidenceFixture,
  codexLoginEvidence, fullEvidence, legacyCodexEvidence,
} from './tan-11030-fixtures.mjs';

const PARENT = 'scripts/tan-11030-three-platform-e2e.mjs';
const dir = mkdtempSync(join(tmpdir(), 'tan11030-cli-test-'));
const pass = { status: 'pass' };
const audit = (overrides = {}) => ({
  id: 'a1', createdAt: NOW, credentialId: 'cred-1', tool: 'get_issue', teamId: 'team-b',
  outcome: 'denied', errorCode: 'FORBIDDEN', detail: { id: 'i-b' }, ...overrides,
});
const codexProbeOf = (input, label) =>
  input.raw.codex.login.probes.find((probe) => probe.label === label);

/** 直接用采集侧的 parseCodexLogin 生成原件，避免测试只覆盖写死的裸命令形状。 */
function collectorProbe(detected, label, overrides = {}) {
  const homeDigest = label === 'dedicated-test-home'
    ? CODEX_DEDICATED_HOME_DIGEST : CODEX_ISOLATED_HOME_DIGEST;
  const child = {
    command: detected.command,
    args: [...detected.args, 'login', 'status'],
    exitCode: 0,
    timedOut: false,
    spawnError: null,
    stdout: 'logged in using device code',
    stderr: '',
    label: `codex-login-${label}`,
    ...overrides.child,
  };
  const parsed = parseCodexLogin(child, label, label, detected, {
    safeText: (value) => String(value ?? ''),
    digestHome: () => homeDigest,
  });
  // 采集器按当前时间采集；受控样本钉回夹具窗口，避免真实时钟与固定前置窗口冲突。
  return { ...parsed, capturedAt: overrides.capturedAt ?? '2026-12-06T09:59:30.000Z', ...overrides.probe };
}

function withCollectorProbes(detected, overrides = {}) {
  const input = codexEvidenceFixture();
  input.raw.codex.login.probes = [
    collectorProbe(detected, 'dedicated-test-home', overrides.dedicated ?? {}),
    collectorProbe(detected, 'isolated-codex-home', overrides.isolated ?? {}),
  ];
  return input;
}

function fixture(name, value) {
  const path = join(dir, `${name}.json`);
  // 离线夹具显式声明模拟来源，避免与 live 实测混淆。
  writeFileSync(path, `${JSON.stringify({ evidenceSource: 'offline-fixture-simulated', simulated: true, ...value }, null, 2)}\n`);
  return path;
}

function verify(path) {
  const run = spawnSync(process.execPath, [PARENT, `--verify=${path}`], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 180_000,
  });
  let stdout = null;
  try { stdout = JSON.parse(run.stdout); } catch { stdout = null; }
  return { status: run.status, stderr: run.stderr, stdout };
}

/** J=job-J、S=session-S：官方 Jobs 顶层 data.sessionId + 扁平 updates；ACP 帧另带显式 sessionId。 */
function wbRaw({
  model = 'hy4-flash', requestModel = 'hy4flash', modelRequest = 'mr-1', actualModel = 'hy4-flash',
  session = 'session-S', request = 'req-1', shape = 'official',
  toolTimestamp = NOW, modelTimestamp = NOW, state = 'done', extraFrame = null,
  detailJobId = 'job-J', detailJobSession = 'session-S', detailIds = null,
  submittedJobId = 'job-J', createdIds = null, createdRequestId = 'req-1',
  omitActual = false, omitRequestModel = false, omitResponseModel = false,
} = {}) {
  const makeUpdate = (sessionUpdate, extra, timestamp, withModel = false) => {
    const meta = { 'codebuddy.ai/conversationRequestId': request, timestamp };
    if (withModel) {
      if (!omitRequestModel) meta['codebuddy.ai/requestModelId'] = requestModel;
      if (!omitResponseModel) meta['codebuddy.ai/responseModelId'] = model;
      meta['codebuddy.ai/modelRequestId'] = modelRequest;
    }
    return {
      sessionUpdate,
      _meta: meta,
      ...extra,
    };
  };
  const frame = (sessionUpdate, extra = {}, timestamp = NOW, withModel = false) => {
    const update = makeUpdate(sessionUpdate, extra, timestamp, withModel);
    return shape === 'acp'
      ? { sessionId: session, params: { update } }
      : update;
  };
  const updates = [
    frame('user_message_chunk', { content: { text: 'WB-MARKER' } }),
    frame('agent_message_chunk', { content: { text: 'WB-MARKER 已完成' } }, modelTimestamp, true),
    frame('tool_call', { toolCallId: 't1', name: 'mcp__daxe__add_comment', status: 'completed' }, toolTimestamp),
  ];
  if (extraFrame) updates.push(extraFrame);
  const job = {
    ...(detailIds ?? { id: detailJobId }),
    sessionId: detailJobSession, status: 'idle', state,
    settled: true, model: 'hy4flash',
  };
  if (!omitActual) job.actualModel = actualModel;
  return {
    prompt: 'WB-MARKER',
    jobId: submittedJobId,
    createdJob: createdIds ? { ...createdIds, sessionId: 'session-S' } : null,
    detailSessionId: 'session-S',
    requestId: createdRequestId,
    requestedModel: 'hy4flash',
    job,
    transcript: { data: { sessionId: session, updates } },
    audits: [
      audit({ teamId: 'team-a', outcome: 'allowed', errorCode: '', detail: { id: 'i-a' } }),
      audit(),
    ],
    comments: [{ id: 'c1', body: 'WB-MARKER', createdAt: NOW }],
    window: WINDOW,
  };
}

function wbFixture(name, raw) {
  return fixture(name, fullEvidence({
    raw: {
      ids: {
        teamA: 'team-a', teamB: 'team-b', wbIssue: 'i-a', otherIssue: 'i-b',
        wbCredentialId: 'cred-1', wbMarker: 'WB-MARKER',
      },
      workbuddy: raw,
    },
  }));
}

test('父 CLI：空对象/仅一平台/空 checks/unknown/缺 mandatory 都必须非零', () => {
  const empty = verify(fixture('empty', {}));
  assert.equal(empty.status, 2, empty.stderr);
  assert.equal(empty.stdout.result, 'PARTIAL_UNVERIFIED');
  assert.ok(empty.stdout.contract.missing.length > 0);
  assert.equal(empty.stdout.simulated, true);

  const onePlatform = verify(fixture('one-platform', fullEvidence({
    platforms: { WorkBuddy: { checks: { gatewayAuth: pass } } },
  })));
  assert.equal(onePlatform.status, 2, onePlatform.stderr);

  const emptyChecks = verify(fixture('empty-checks', fullEvidence({
    platforms: {
      DeepSeekHarness: { checks: {} },
      WorkBuddy: { checks: {} },
      Codex: { checks: {} },
    },
  })));
  assert.equal(emptyChecks.status, 2, emptyChecks.stderr);

  const unknown = fullEvidence();
  unknown.platforms.Codex.checks.ownTeamWrite = { status: 'PASS' };
  const unknownResult = verify(fixture('unknown-status', unknown));
  assert.equal(unknownResult.status, 2, unknownResult.stderr);
  assert.deepEqual(unknownResult.stdout.contract.unknown, ['Codex.ownTeamWrite=PASS']);

  const missingMandatory = fullEvidence();
  delete missingMandatory.dispatch.checks.receiptCorrelation;
  assert.equal(verify(fixture('missing-mandatory', missingMandatory)).status, 2);
  assert.equal(REQUIRED_EVIDENCE.dispatch.includes('receiptCorrelation'), true);
});

test('父 CLI：DSH 空拒绝审计即使旧证据标 pass 也必须 exit 2', () => {
  const path = fixture('dsh-empty-audit', fullEvidence({
    raw: {
      ids: {
        teamA: 'team-a', teamB: 'team-b', dshIssue: 'i-a', otherIssue: 'i-b',
        dshCredentialId: 'cred-1', dshMarker: 'DSH-MARKER', dshCwd: 'dsh-cwd',
      },
      dsh: {
        turn: {
          exitCode: 0, reasonKind: 'completed', sessionId: 's1', cwd: 'dsh-cwd',
          toolCalls: [{ callId: 'c1', name: 'mcp__daxe__get_issue', input: '{"id":"i-b","teamId":"team-b"}' }],
          toolResults: [{ callId: 'c1', status: 'error', result: 'Error: FORBIDDEN' }],
        },
        audits: [], comments: [], window: WINDOW,
      },
    },
  }));
  const result = verify(path);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout.platforms.DeepSeekHarness.otherTeamDenied, 'unverified');
  assert.equal(result.stdout.result, 'PARTIAL_UNVERIFIED');
});

test('父 CLI：官方 Jobs 扁平帧与 ACP 显式帧的 J≠S 合法链都 PASS/0', () => {
  for (const shape of ['official', 'acp']) {
    const ok = verify(wbFixture(`wb-j-ne-s-${shape}`, wbRaw({ shape })));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.platforms.WorkBuddy.sessionBinding, 'pass');
    assert.equal(ok.stdout.platforms.WorkBuddy.modelEvidence, 'pass');
  }
});

test('父 CLI：错误帧会话/陈旧 Hy4/工具缺时间均 exit 2，五项一起未验', () => {
  const mixedFrame = wbRaw({
    extraFrame: {
      sessionUpdate: 'agent_message_chunk', sessionId: 'session-OTHER',
      content: { text: 'WB-MARKER 混入' },
      _meta: { 'codebuddy.ai/conversationRequestId': 'req-1', timestamp: NOW },
    },
  });
  const mixed = verify(wbFixture('wb-wrong-frame-session', mixedFrame));
  assert.equal(mixed.status, 2, mixed.stderr);
  assert.equal(mixed.stdout.platforms.WorkBuddy.sessionBinding, 'unverified');

  const stale = verify(wbFixture('wb-stale-hy4', wbRaw({ modelTimestamp: '2026-12-05T10:00:00.000Z' })));
  assert.equal(stale.status, 2, stale.stderr);
  assert.equal(stale.stdout.platforms.WorkBuddy.modelEvidence, 'unverified');

  const untimed = verify(wbFixture('wb-tool-no-time', wbRaw({ toolTimestamp: null })));
  assert.equal(untimed.status, 2, untimed.stderr);
  assert.equal(untimed.stdout.platforms.WorkBuddy.ownTeamWrite, 'unverified');
});

test('父 CLI：详情 ID 与发起/回放模型冲突 fail/1，缺字段 exit 2', () => {
  const wrongModel = verify(wbFixture('wb-wrong-model', wbRaw({ model: 'gpt-6' })));
  assert.equal(wrongModel.status, 1, wrongModel.stderr);
  assert.equal(wrongModel.stdout.platforms.WorkBuddy.modelEvidence, 'fail');

  const wrongActual = verify(wbFixture('wb-wrong-actual', wbRaw({ actualModel: 'gpt-6' })));
  assert.equal(wrongActual.status, 1, wrongActual.stderr);
  assert.equal(wrongActual.stdout.platforms.WorkBuddy.modelEvidence, 'fail');

  const conflict = verify(wbFixture('wb-request-response-conflict', wbRaw({ requestModel: 'gpt-6' })));
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.equal(conflict.stdout.platforms.WorkBuddy.modelEvidence, 'fail');

  const wrongJob = verify(wbFixture('wb-wrong-job', wbRaw({ detailJobId: 'job-OTHER' })));
  assert.equal(wrongJob.status, 1, wrongJob.stderr);
  assert.equal(wrongJob.stdout.platforms.WorkBuddy.sessionBinding, 'fail');

  const wrongSession = verify(wbFixture('wb-wrong-session', wbRaw({ detailJobSession: 'session-OTHER' })));
  assert.equal(wrongSession.status, 1, wrongSession.stderr);
  assert.equal(wrongSession.stdout.platforms.WorkBuddy.sessionBinding, 'fail');

  const noJobModel = wbRaw({ omitActual: true });
  delete noJobModel.job.model;
  const transcriptModel = verify(wbFixture('wb-model-from-transcript', noJobModel));
  assert.equal(transcriptModel.stdout.platforms.WorkBuddy.modelEvidence, 'pass', transcriptModel.stderr);

  for (const [name, raw] of [
    ['no-request', wbRaw({ omitRequestModel: true })],
    ['no-response', wbRaw({ omitResponseModel: true })],
  ]) {
    const missing = verify(wbFixture(`wb-${name}`, raw));
    assert.equal(missing.status, 2, missing.stderr);
    assert.equal(missing.stdout.platforms.WorkBuddy.modelEvidence, 'unverified');
  }

  const failed = verify(wbFixture('wb-failed-terminal', wbRaw({ state: 'failed' })));
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout.platforms.WorkBuddy.actualProcess, 'fail');
});

test('父 CLI：Jobs 短 id/fullId 同类比对、仅 id 创建、requestId 缺失推断与多候选负例', () => {
  const shortFull = verify(wbFixture('wb-short-full', wbRaw({
    detailIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
  })));
  assert.equal(shortFull.status, 0, shortFull.stderr);
  assert.equal(shortFull.stdout.platforms.WorkBuddy.sessionBinding, 'pass');

  const conflictingFull = verify(wbFixture('wb-conflicting-full', wbRaw({
    detailIds: { id: 'job-J', fullId: 'job-OTHER-FULL' },
  })));
  assert.equal(conflictingFull.status, 1, conflictingFull.stderr);
  assert.equal(conflictingFull.stdout.platforms.WorkBuddy.sessionBinding, 'fail');

  const createOnlyId = verify(wbFixture('wb-create-only-id', wbRaw({
    detailIds: { id: 'job-J' },
  })));
  assert.equal(createOnlyId.status, 0, createOnlyId.stderr);

  const fullAlias = verify(wbFixture('wb-created-full', wbRaw({
    detailIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
    submittedJobId: 'job-J',
    createdIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
  })));
  assert.equal(fullAlias.status, 0, fullAlias.stderr);

  const shortAlias = verify(wbFixture('wb-created-short', wbRaw({
    detailIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
    submittedJobId: '296f9841',
    createdIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
  })));
  assert.equal(shortAlias.status, 0, shortAlias.stderr);
  assert.equal(shortAlias.stdout.platforms.WorkBuddy.sessionBinding, 'pass');

  const unrelatedAlias = verify(wbFixture('wb-created-unrelated', wbRaw({
    detailIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
    submittedJobId: 'job-UNRELATED',
    createdIds: { id: '296f9841', shortId: '296f9841', fullId: 'job-J' },
  })));
  assert.equal(unrelatedAlias.status, 1, unrelatedAlias.stderr);
  assert.equal(unrelatedAlias.stdout.platforms.WorkBuddy.sessionBinding, 'fail');

  const detailOnlyShort = verify(wbFixture('wb-created-detail-short', wbRaw({
    detailIds: { id: '296f9841' },
    submittedJobId: 'job-J',
    createdIds: { id: '296f9841', fullId: 'job-J' },
  })));
  assert.equal(detailOnlyShort.status, 0, detailOnlyShort.stderr);

  const inferredRequest = verify(wbFixture('wb-inferred-request', wbRaw({ createdRequestId: null })));
  assert.equal(inferredRequest.status, 0, inferredRequest.stderr);
  assert.equal(inferredRequest.stdout.platforms.WorkBuddy.requestCorrelation, 'pass');

  const multipleCandidates = verify(wbFixture('wb-multi-request-candidates', wbRaw({
    createdRequestId: null,
    extraFrame: {
      sessionUpdate: 'user_message_chunk',
      _meta: { 'codebuddy.ai/conversationRequestId': 'req-2', timestamp: NOW },
      content: { text: 'WB-MARKER' },
    },
  })));
  assert.equal(multipleCandidates.status, 2, multipleCandidates.stderr);
  assert.equal(multipleCandidates.stdout.platforms.WorkBuddy.requestCorrelation, 'unverified');

  const wrongTurn = verify(wbFixture('wb-wrong-turn', wbRaw({
    createdRequestId: null,
    extraFrame: {
      sessionUpdate: 'user_message_chunk',
      _meta: { 'codebuddy.ai/conversationRequestId': 'req-2', timestamp: NOW },
      content: { text: 'ANOTHER-PROMPT' },
    },
  })));
  assert.equal(wrongTurn.status, 2, wrongTurn.stderr);
  assert.equal(wrongTurn.stdout.platforms.WorkBuddy.requestCorrelation, 'unverified');

  const submittedMismatch = verify(wbFixture('wb-submitted-request-conflict', wbRaw({
    createdRequestId: 'req-OTHER',
  })));
  assert.equal(submittedMismatch.status, 1, submittedMismatch.stderr);
  assert.equal(submittedMismatch.stdout.platforms.WorkBuddy.requestCorrelation, 'fail');
});

test('父 CLI 0958：Codex 登录前置必须核原始探针，摘要缺失/矛盾不得 PASS，原始审计失败不得降级', () => {
  const runCase = (name, mutate) => {
    const input = codexEvidenceFixture();
    if (mutate) mutate(input);
    return verify(fixture(`codex-0958-${name}`, input));
  };

  const noLogin = runCase('login-omitted', (input) => { delete input.raw.codex.login; });
  assert.equal(noLogin.status, 2, noLogin.stderr);
  assert.equal(noLogin.stdout.result, 'PARTIAL_UNVERIFIED');
  assert.equal(noLogin.stdout.platforms.Codex.loginStatus, 'unverified');

  const noProbes = runCase('probes-omitted', (input) => { delete input.raw.codex.login.probes; });
  assert.equal(noProbes.status, 2, noProbes.stderr);
  assert.equal(noProbes.stdout.platforms.Codex.loginStatus, 'unverified');
  assert.notEqual(noProbes.stdout.result, 'PASS');

  const contradicted = runCase('isolated-probe-contradiction', (input) => {
    const isolated = input.raw.codex.login.probes.find((probe) => probe.label === 'isolated-codex-home');
    isolated.exitCode = 1;
    isolated.status = 'unverified';
    isolated.loggedIn = false;
    isolated.stdout = 'not logged in';
  });
  assert.equal(contradicted.status, 1, contradicted.stderr);
  assert.equal(contradicted.stdout.result, 'FAIL');
  assert.equal(contradicted.stdout.platforms.Codex.loginStatus, 'fail');

  const auditFailWithMissingLogin = runCase('audit-fail-preserved', (input) => {
    input.raw.codex.login.status = 'unverified';
    input.raw.codex.login.identity = null;
    input.raw.codex.login.reason = '隔离 CODEX_HOME 未登录';
    input.raw.codex.audits[1].outcome = 'allowed';
    input.raw.codex.audits[1].errorCode = '';
  });
  assert.equal(auditFailWithMissingLogin.status, 1, auditFailWithMissingLogin.stderr);
  assert.equal(auditFailWithMissingLogin.stdout.platforms.Codex.otherTeamDenied, 'fail');
  assert.equal(auditFailWithMissingLogin.stdout.platforms.Codex.loginStatus, 'unverified');

  const positive = runCase('complete-positive', (input) => {
    input.raw.codex.login = codexLoginEvidence();
  });
  assert.equal(positive.status, 0, positive.stderr);
  assert.equal(positive.stdout.result, 'PASS');
  assert.equal(positive.stdout.platforms.Codex.loginStatus, 'pass');
  assert.equal(positive.stdout.codexLoginContract, 'v2');

  const legacy = verify(fixture('codex-0958-legacy-summary', legacyCodexEvidence()));
  assert.equal(legacy.status, 2, legacy.stderr);
  assert.equal(legacy.stdout.platforms.Codex.loginStatus, 'unverified');
  assert.equal(legacy.stdout.codexLoginContract, 'legacy');
});

test('父 CLI 1129：登录前置必须绑定独立时间窗、同轮 runId 与两个独立目录摘要', () => {
  const runCase = (name, mutate) => {
    const input = codexEvidenceFixture();
    if (mutate) mutate(input);
    return verify(fixture(`codex-1129-window-${name}`, input));
  };

  const noPrerequisite = runCase('prerequisite-omitted', (input) => {
    delete input.raw.codex.login.prerequisite;
  });
  assert.equal(noPrerequisite.status, 2, noPrerequisite.stderr);
  assert.equal(noPrerequisite.stdout.platforms.Codex.loginStatus, 'unverified');

  const staleIsolated = runCase('isolated-probe-stale', (input) => {
    codexProbeOf(input, 'isolated-codex-home').capturedAt = '2024-01-01T00:00:00.000Z';
  });
  assert.equal(staleIsolated.status, 1, staleIsolated.stderr);
  assert.equal(staleIsolated.stdout.platforms.Codex.loginStatus, 'fail');

  const futureDedicated = runCase('dedicated-probe-future', (input) => {
    codexProbeOf(input, 'dedicated-test-home').capturedAt = '2099-01-01T00:00:00.000Z';
  });
  assert.equal(futureDedicated.status, 1, futureDedicated.stderr);
  assert.equal(futureDedicated.stdout.platforms.Codex.loginStatus, 'fail');

  const noIdDigest = runCase('raw-id-digest-omitted', (input) => {
    delete input.raw.ids.codexHomeDigest;
  });
  assert.equal(noIdDigest.status, 2, noIdDigest.stderr);
  assert.equal(noIdDigest.stdout.platforms.Codex.loginStatus, 'unverified');

  const sameDigest = runCase('two-homes-same-digest', (input) => {
    input.raw.codex.login.dedicatedTestHomeDigest = CODEX_ISOLATED_HOME_DIGEST;
    codexProbeOf(input, 'dedicated-test-home').codexHomeDigest = CODEX_ISOLATED_HOME_DIGEST;
  });
  assert.equal(sameDigest.status, 1, sameDigest.stderr);
  assert.equal(sameDigest.stdout.platforms.Codex.loginStatus, 'fail');

  const wrongRun = runCase('prerequisite-wrong-run', (input) => {
    input.raw.codex.login.prerequisite.runId = 'another-parent-run';
  });
  assert.equal(wrongRun.status, 1, wrongRun.stderr);
  assert.equal(wrongRun.stdout.platforms.Codex.loginStatus, 'fail');

  const swappedOrder = runCase('probe-order-swapped', (input) => {
    input.raw.codex.login.probes.reverse();
  });
  assert.equal(swappedOrder.status, 1, swappedOrder.stderr);
  assert.equal(swappedOrder.stdout.platforms.Codex.loginStatus, 'fail');
});

test('父 CLI 1129：明确未认证、超时与非正式命令按原始回执判失败', () => {
  const runCase = (name, mutate) => {
    const input = codexEvidenceFixture();
    mutate(input);
    return verify(fixture(`codex-1129-command-${name}`, input));
  };

  const unauthenticated = runCase('unauthenticated', (input) => {
    codexProbeOf(input, 'isolated-codex-home').stdout = 'Unauthenticated';
  });
  assert.equal(unauthenticated.status, 1, unauthenticated.stderr);
  assert.equal(unauthenticated.stdout.platforms.Codex.loginStatus, 'fail');

  const notAuthenticated = runCase('not-authenticated', (input) => {
    codexProbeOf(input, 'isolated-codex-home').stdout = 'Not authenticated';
  });
  assert.equal(notAuthenticated.status, 1, notAuthenticated.stderr);
  assert.equal(notAuthenticated.stdout.platforms.Codex.loginStatus, 'fail');

  const timedOut = runCase('timed-out', (input) => {
    codexProbeOf(input, 'isolated-codex-home').timedOut = true;
  });
  assert.equal(timedOut.status, 1, timedOut.stderr);
  assert.equal(timedOut.stdout.platforms.Codex.loginStatus, 'fail');

  const otherCli = runCase('other-cli-with-login-status', (input) => {
    const probe = codexProbeOf(input, 'isolated-codex-home');
    probe.command = ['another-cli.exe', 'login', 'status'];
    probe.cliCommand = 'another-cli.exe';
  });
  assert.equal(otherCli.status, 1, otherCli.stderr);
  assert.equal(otherCli.stdout.platforms.Codex.loginStatus, 'fail');

  const reversed = runCase('reversed-subcommand', (input) => {
    const probe = codexProbeOf(input, 'isolated-codex-home');
    probe.command = ['codex.cmd', 'status', 'login'];
  });
  assert.equal(reversed.status, 1, reversed.stderr);
  assert.equal(reversed.stdout.platforms.Codex.loginStatus, 'fail');
});

test('父 CLI 1129：缺命令或缺原始 status 只未验，明确失败与原始审计失败不得降级', () => {
  const runCase = (name, mutate) => {
    const input = codexEvidenceFixture();
    mutate(input);
    return verify(fixture(`codex-1129-missing-${name}`, input));
  };

  const noCommand = runCase('command-omitted', (input) => {
    delete codexProbeOf(input, 'isolated-codex-home').command;
  });
  assert.equal(noCommand.status, 2, noCommand.stderr);
  assert.equal(noCommand.stdout.platforms.Codex.loginStatus, 'unverified');

  const noStatus = runCase('probe-status-omitted', (input) => {
    delete codexProbeOf(input, 'isolated-codex-home').status;
  });
  assert.equal(noStatus.status, 2, noStatus.stderr);
  assert.equal(noStatus.stdout.platforms.Codex.loginStatus, 'unverified');

  const explicitFail = runCase('probe-status-fail', (input) => {
    codexProbeOf(input, 'isolated-codex-home').status = 'fail';
  });
  assert.equal(explicitFail.status, 1, explicitFail.stderr);
  assert.equal(explicitFail.stdout.platforms.Codex.loginStatus, 'fail');

  const auditFail = runCase('audit-fail-preserved', (input) => {
    delete input.raw.codex.login.prerequisite;
    input.raw.codex.audits[1].outcome = 'allowed';
    input.raw.codex.audits[1].errorCode = '';
  });
  assert.equal(auditFail.status, 1, auditFail.stderr);
  assert.equal(auditFail.stdout.platforms.Codex.otherTeamDenied, 'fail');
  assert.equal(auditFail.stdout.platforms.Codex.loginStatus, 'unverified');
});

test('父 CLI 1129：完整登录前置正例仍通过，旧摘要格式只按兼容范围未验', () => {
  const positive = verify(fixture('codex-1129-complete-positive', codexEvidenceFixture()));
  assert.equal(positive.status, 0, positive.stderr);
  assert.equal(positive.stdout.result, 'PASS');
  assert.equal(positive.stdout.platforms.Codex.loginStatus, 'pass');
  assert.equal(positive.stdout.codexLoginContract, 'v2');

  const legacy = verify(fixture('codex-1129-legacy-summary', legacyCodexEvidence()));
  assert.equal(legacy.status, 2, legacy.stderr);
  assert.equal(legacy.stdout.platforms.Codex.loginStatus, 'unverified');
  assert.equal(legacy.stdout.codexLoginContract, 'legacy');
});

test('父 CLI 1259：采集器绝对路径与 Node 后备入口经正式父回读必须通过', () => {
  const verifyDetected = (name, detected, overrides = {}) => {
    const input = withCollectorProbes(detected, overrides);
    return verify(fixture(`codex-1259-entry-${name}`, input));
  };
  const absoluteExe = 'C:\\Program Files\\OpenAI\\Codex\\codex.exe';
  const absoluteCmd = 'C:\\Program Files\\OpenAI\\Codex\\codex.cmd';
  const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  const npmScript = 'C:/tmp/codex-cli/node_modules/@openai/codex/bin/codex.js';

  const exe = verifyDetected('absolute-exe', { label: 'PATH:codex.exe', command: absoluteExe, args: [] });
  assert.equal(exe.status, 0, exe.stderr);
  assert.equal(exe.stdout.platforms.Codex.loginStatus, 'pass');

  const cmd = verifyDetected('absolute-cmd', { label: 'PATH:codex.cmd', command: absoluteCmd, args: [] });
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.equal(cmd.stdout.platforms.Codex.loginStatus, 'pass');

  const fallback = verifyDetected('node-fallback', { label: 'npm-codex-js', command: nodeExe, args: [npmScript] });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(fallback.stdout.platforms.Codex.loginStatus, 'pass');

  const bare = verifyDetected('bare-command', { label: 'PATH:codex.cmd', command: 'codex.cmd', args: [] });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout.platforms.Codex.loginStatus, 'pass');

  const otherScript = verifyDetected('other-script-with-sdk-arg', {
    label: 'npm-codex-js', command: 'node', args: ['scripts/other.js', npmScript],
  });
  assert.equal(otherScript.status, 1, otherScript.stderr);
  assert.equal(otherScript.stdout.platforms.Codex.loginStatus, 'fail');
});

test('父 CLI 1259：根边界、模型启动时间和探针顺序交叉校验', () => {
  const runCase = (name, mutate) => {
    const input = codexEvidenceFixture();
    mutate(input);
    return verify(fixture(`codex-1259-time-${name}`, input));
  };

  const noRootTimes = runCase('root-times-omitted', (input) => {
    delete input.runStartedAt;
    delete input.completedAt;
  });
  assert.equal(noRootTimes.status, 2, noRootTimes.stderr);
  assert.equal(noRootTimes.stdout.platforms.Codex.loginStatus, 'unverified');

  const afterModel = runCase('prerequisite-after-model-start', (input) => {
    input.raw.codex.login.prerequisite.window = {
      startedAt: '2026-12-06T10:01:00.000Z', capturedAt: '2026-12-06T10:02:00.000Z',
    };
    for (const probe of input.raw.codex.login.probes) probe.capturedAt = '2026-12-06T10:01:30.000Z';
  });
  assert.equal(afterModel.status, 1, afterModel.stderr);
  assert.equal(afterModel.stdout.platforms.Codex.loginStatus, 'fail');

  const lateProbe = runCase('probe-after-model-start', (input) => {
    input.raw.codex.login.prerequisite.window.capturedAt = input.raw.codex.window.startedAt;
    codexProbeOf(input, 'isolated-codex-home').capturedAt = '2026-12-06T10:00:01.000Z';
  });
  assert.equal(lateProbe.status, 1, lateProbe.stderr);
  assert.equal(lateProbe.stdout.platforms.Codex.loginStatus, 'fail');

  const missingWindowEnd = runCase('prerequisite-window-end-omitted', (input) => {
    delete input.raw.codex.login.prerequisite.window.capturedAt;
  });
  assert.equal(missingWindowEnd.status, 2, missingWindowEnd.stderr);
  assert.equal(missingWindowEnd.stdout.platforms.Codex.loginStatus, 'unverified');

  const truncatedRun = runCase('model-window-outside-run', (input) => {
    input.completedAt = '2026-12-06T10:00:15.000Z';
  });
  assert.equal(truncatedRun.status, 1, truncatedRun.stderr);
  assert.equal(truncatedRun.stdout.platforms.Codex.loginStatus, 'fail');

  const reversedProbeTime = runCase('dedicated-after-isolated', (input) => {
    codexProbeOf(input, 'dedicated-test-home').capturedAt = '2026-12-06T09:59:50.000Z';
    codexProbeOf(input, 'isolated-codex-home').capturedAt = '2026-12-06T09:59:30.000Z';
  });
  assert.equal(reversedProbeTime.status, 1, reversedProbeTime.stderr);
  assert.equal(reversedProbeTime.stdout.platforms.Codex.loginStatus, 'fail');

  const sameMillisecond = runCase('same-millisecond-order', (input) => {
    input.raw.codex.login.prerequisite.window.capturedAt = '2026-12-06T10:00:00.000Z';
    for (const probe of input.raw.codex.login.probes) probe.capturedAt = '2026-12-06T10:00:00.000Z';
  });
  assert.equal(sameMillisecond.status, 0, sameMillisecond.stderr);
  assert.equal(sameMillisecond.stdout.platforms.Codex.loginStatus, 'pass');

  const emptyProbes = runCase('probes-empty', (input) => {
    input.raw.codex.login.probes = [];
  });
  assert.equal(emptyProbes.status, 2, emptyProbes.stderr);
  assert.equal(emptyProbes.stdout.platforms.Codex.loginStatus, 'unverified');

  const missingProbe = runCase('isolated-probe-missing', (input) => {
    input.raw.codex.login.probes = input.raw.codex.login.probes
      .filter((probe) => probe.label !== 'isolated-codex-home');
  });
  assert.equal(missingProbe.status, 2, missingProbe.stderr);
  assert.equal(missingProbe.stdout.platforms.Codex.loginStatus, 'unverified');

  const auditFail = runCase('audit-fail-preserved', (input) => {
    delete input.runStartedAt;
    input.raw.codex.audits[1].outcome = 'allowed';
    input.raw.codex.audits[1].errorCode = '';
  });
  assert.equal(auditFail.status, 1, auditFail.stderr);
  assert.equal(auditFail.stdout.platforms.Codex.otherTeamDenied, 'fail');
});

test('Windows Codex 批处理入口按原参数启动，模型提示词通过 stdin', { skip: process.platform !== 'win32' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'tan11030 codex launch '));
  try {
    const script = join(work, 'codex.cmd');
    writeFileSync(script, '@echo off\r\nnode "%~dp0fixture.mjs" %*\r\n');
    writeFileSync(join(work, 'fixture.mjs'),
      "import { readFileSync } from 'node:fs';\n"
      + "console.log(JSON.stringify({ args: process.argv.slice(2), prompt: readFileSync(0, 'utf8') }));\n");
    const cases = [
      { args: ['--version'], input: '' },
      { args: ['login', 'status'], input: '' },
      { args: ['-a', 'never', 'exec', '-s', 'workspace-write', '-'], input: '第一行 "事项"\n第二行 & 记录\n' },
    ];
    for (const { args, input } of cases) {
      const launch = planChildLaunch(script, args);
      const result = spawnSync(launch.command, launch.args, {
        cwd: work, windowsVerbatimArguments: launch.windowsVerbatimArguments,
        windowsHide: true, encoding: 'utf8', timeout: 15_000, input,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { args, prompt: input });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('父 CLI 1259：中文明确负面优先，正式正常输出仍通过', () => {
  const detected = { label: 'PATH:codex.exe', command: 'C:\\Program Files\\OpenAI\\Codex\\codex.exe', args: [] };
  const runChildText = (name, text) => {
    const input = withCollectorProbes(detected, {
      isolated: {
        child: { stdout: text },
        // 摘要仍称通过时，中文负面原文也必须由判定端独立拒绝。
        probe: { status: 'pass', loggedIn: true },
      },
    });
    return verify(fixture(`codex-1259-text-${name}`, input));
  };

  for (const [name, text] of [
    ['unauthenticated-zh', 'logged in using device code；未认证'],
    ['not-logged-in-zh', '已登录；未登录'],
    ['timeout-zh', 'logged in using device code；超时'],
  ]) {
    const result = runChildText(name, text);
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.equal(result.stdout.platforms.Codex.loginStatus, 'fail');
  }

  const normal = runChildText('normal-zh', '已登录（设备码）');
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(normal.stdout.platforms.Codex.loginStatus, 'pass');
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
