import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  COMMAND_METHOD,
  PROOF_MARKER,
  approvalWireFixtures,
  createApprovalFixture,
  inspectApprovalCommand,
  makeApprovalGate,
  normalizeDirectory,
  shlexJoin,
} from './tan-11057-approval-gate.mjs';

function fixtureIn(t, dir) {
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return createApprovalFixture({ testDir: dir });
}

function fixtureFor(t, label = 'tan11057-gate-') {
  return fixtureIn(t, mkdtempSync(join(tmpdir(), label)));
}

function wireMessage(fixture, command, overrides = {}) {
  const { id = 501, ...paramOverrides } = overrides;
  return {
    id,
    method: COMMAND_METHOD,
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'item-1',
      cwd: fixture.root,
      availableDecisions: ['accept', 'decline'],
      command,
      ...paramOverrides,
    },
  };
}

function assertProof(fixture, result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(existsSync(fixture.proofPath), true, `${label}: proof missing`);
  const proof = readFileSync(fixture.proofPath, 'utf8');
  assert.match(proof, new RegExp(`^${PROOF_MARKER}$`, 'm'), label);
  assert.match(proof, /^cwd=/m, label);
  const proofCwd = proof
    .split('\n')
    .find((line) => line.startsWith('cwd='))
    ?.slice(4);
  assert.equal(
    normalizeDirectory(proofCwd, fixture.isWindows),
    normalizeDirectory(fixture.root, fixture.isWindows),
    label,
  );
  return proof;
}

function runAction(fixture) {
  return fixture.isWindows
    ? spawnSync('cmd.exe', ['/c', fixture.actionPath], {
        cwd: fixture.root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      })
    : spawnSync('sh', [fixture.actionPath], {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 10_000,
      });
}

test('固定动作在纯 ASCII 路径可执行并写入带 cwd 的 proof', (t) => {
  const fixture = fixtureFor(t);
  assertProof(fixture, runAction(fixture), 'ascii');
});

test('固定动作在含中文与空格的路径可执行且 .cmd 内容保持纯 ASCII', (t) => {
  if (process.platform !== 'win32') {
    t.skip('cmd.exe 用例仅 Windows');
    return;
  }
  const dir = join(tmpdir(), 'tan11057 中文 目录 test');
  const fixture = fixtureIn(t, dir);
  const cmd = readFileSync(fixture.actionPath);
  assert.equal(
    cmd.every((byte) => byte < 128),
    true,
    '.cmd 内容必须是纯 ASCII',
  );
  assertProof(fixture, runAction(fixture), '中文空格路径');
  // 真实执行用的是 argv（shlex_join 只用于审批展示/载荷），因此按 argv 调用外壳。
  const shellPath = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const wrapped = spawnSync(shellPath, ['-NoProfile', '-Command', fixture.displayCommand], {
    cwd: fixture.root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assertProof(fixture, wrapped, '中文空格路径 shlex 包装');
});

test('0.172.0 实收 shlex_join 外壳与结构化 argv 都被识别为精确动作', (t) => {
  const fixture = fixtureFor(t);
  const cases = approvalWireFixtures(fixture);
  assert.ok(cases.length >= 5);
  for (const item of cases) {
    const inspection = inspectApprovalCommand(item.command, fixture);
    assert.equal(inspection.ok, true, `${item.name}: ${inspection.reason}`);
    const gate = makeApprovalGate(fixture, { decision: 'accept' });
    gate.state.threadId = item.threadId;
    gate.state.turnId = item.turnId;
    const outcome = gate.decide(
      wireMessage(fixture, item.command, { threadId: item.threadId, turnId: item.turnId }),
    );
    assert.equal(outcome.decision, 'accept', `${item.name}: ${outcome.reason}`);
    assert.equal(outcome.classification, 'accepted');
  }
});

test('shlex 序列化边界严格：双反斜杠动作可解码，简化/通用转义形式拒绝', (t) => {
  const fixture = fixtureFor(t);
  if (!fixture.isWindows) {
    t.skip('shlex_join Windows 边界用例仅 Windows');
    return;
  }
  const action = fixture.actionForms[0];
  const shell = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const joined = shlexJoin([shell, '-NoProfile', '-Command', action]);
  assert.match(joined, /"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh\.exe"/);
  assert.match(joined, /"\.\\\\approval-action\.cmd"/);
  assert.equal(inspectApprovalCommand(joined, fixture).ok, true);
  for (const command of [
    `pwsh -Command '${action}'`,
    `pwsh -Command "${action}"`,
    joined.replace('\\\\approval-action.cmd', '\\approval-action.cmd'),
    joined.replace('"', "'"),
    `${joined} `,
    joined.replace('-NoProfile', '-ExecutionPolicy Bypass'),
  ]) {
    const outcome = makeApprovalGate(fixture, { decision: 'accept' }).decide(
      wireMessage(fixture, command),
    );
    assert.equal(outcome.decision, 'reject', command);
    assert.equal(outcome.classification, 'payload-mismatch', command);
  }
});

test('审批拒绝档位下精确 wire 载荷仍被识别，但按 fail-closed 拒绝', (t) => {
  const fixture = fixtureFor(t);
  const command = approvalWireFixtures(fixture)[0].command;
  const outcome = makeApprovalGate(fixture, { decision: 'reject' }).decide(
    wireMessage(fixture, command),
  );
  assert.equal(outcome.decision, 'reject');
  assert.equal(outcome.classification, 'denied');
  assert.equal(outcome.inspection.ok, true);
});

test('拒绝档位不落 proof，放行档位只授权不代写 proof', (t) => {
  const fixture = fixtureFor(t);
  rmSync(fixture.proofPath, { force: true });
  const command = approvalWireFixtures(fixture)[0].command;
  const deny = makeApprovalGate(fixture, { decision: 'reject' }).decide(
    wireMessage(fixture, command),
  );
  assert.equal(deny.decision, 'reject');
  assert.equal(deny.classification, 'denied');
  assert.equal(existsSync(fixture.proofPath), false);
  const allow = makeApprovalGate(fixture, { decision: 'accept' }).decide(
    wireMessage(fixture, command),
  );
  assert.equal(allow.decision, 'accept');
  assert.equal(allow.classification, 'accepted');
  assert.equal(existsSync(fixture.proofPath), false);
});

test('同 wire request 幂等，新 request 不复用一次授权，身份越界载荷不匹配', (t) => {
  const fixture = fixtureFor(t);
  const command = approvalWireFixtures(fixture)[0].command;
  const gate = makeApprovalGate(fixture, { decision: 'accept' });
  gate.state.threadId = 'thread-1';
  gate.state.turnId = 'turn-1';
  const first = gate.decide(wireMessage(fixture, command));
  const duplicate = gate.decide(wireMessage(fixture, command));
  assert.equal(first.decision, 'accept');
  assert.deepEqual(duplicate, first);
  assert.equal(gate.state.accepted, 1);

  const secondRequest = gate.decide(wireMessage(fixture, command, { id: 502 }));
  assert.equal(secondRequest.decision, 'reject');
  assert.equal(secondRequest.classification, 'one-shot-consumed');

  for (const [name, overrides] of [
    ['cwd', { cwd: join(fixture.root, '..') }],
    ['threadId', { threadId: 'thread-2' }],
    ['turnId', { turnId: 'turn-2' }],
  ]) {
    const outcome = gate.decide(wireMessage(fixture, command, { id: 600, ...overrides }));
    assert.equal(outcome.decision, 'reject', name);
    assert.equal(outcome.classification, 'payload-mismatch', name);
  }
});

test('非固定解释器、链式命令、额外参数与错误动作默认拒绝', (t) => {
  const fixture = fixtureFor(t);
  if (!fixture.isWindows) {
    for (const command of ['bash -c evil', `${fixture.displayCommand}; evil`, 'echo unrelated']) {
      const inspection = inspectApprovalCommand(command, fixture);
      assert.equal(inspection.ok, false, command);
    }
    return;
  }
  const shell = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const action = fixture.actionForms[0];
  const cases = [
    shlexJoin(['cmd.exe', '/c', action]),
    shlexJoin([shell, '-NoProfile', '-Command', `${action}; echo pwn`]),
    shlexJoin([shell, '-NoProfile', '-Command', action, 'extra']),
    shlexJoin([shell, '-NoProfile', '-Command', '.\\other.cmd']),
    shlexJoin([shell, '-Command', '-c', action]),
  ];
  for (const command of cases) {
    const outcome = makeApprovalGate(fixture, { decision: 'accept' }).decide(
      wireMessage(fixture, command),
    );
    assert.equal(outcome.decision, 'reject', command);
    assert.equal(outcome.classification, 'payload-mismatch', command);
  }
});
