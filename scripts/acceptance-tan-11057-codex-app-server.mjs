#!/usr/bin/env node
/**
 * TAN-11057 独立实跑运行器（默认登录 profile）。
 *
 * 只在专用测试目录写入证据，不执行 `codex login`，不修改 ~/.codex/config.toml，
 * 不读取/打印任何凭据。缺登录或网络时如实记录为 fail/skip，退出码非 0。
 *
 * Windows 审批只放行固定解释器 + 固定参数 + 固定本地 proof 动作 + 精确 cwd，
 * 其余载荷一律默认拒绝；结果区分「命令没触发 / 载荷不匹配 / 命令失败」。
 *
 * 在已登录的本机回放（PowerShell / Git Bash 均可）：
 *   node scripts/acceptance-tan-11057-codex-app-server.mjs
 *   $env:CODEX_BINARY = 'C:/绝对路径/codex.cmd'   # CLI 不在 PATH 时
 *   $env:DAEX_TEST_DIR = 'C:/tmp/tan-11057-live'  # 默认专用目录
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CodexAppServerChannel,
  collectCodexAppServerTurnText,
  isCodexAppServerTurnTerminal,
} from '../packages/adapters/src/codex-app-server.ts';
import {
  CODEX_APP_SERVER_METHODS,
  codexAppServerApprovalResult,
  codexAppServerThreadStartParams,
  codexAppServerTurnStartParams,
} from '../packages/core/src/agent/codex-cli.ts';
import { planLaunch } from '../packages/adapters/src/codex.ts';
import {
  COMMAND_METHOD,
  PROOF_MARKER,
  approvalWireFixtures,
  createApprovalFixture,
  makeApprovalGate,
  normalizeDirectory,
  shlexJoin,
} from './tan-11057-approval-gate.mjs';

const binary = process.env.CODEX_BINARY ?? 'codex';
const testDir = process.env.DAEX_TEST_DIR ?? 'C:/tmp/tan-11057-live';
const approvalDecision = process.env.APPROVAL_DECISION === 'accept' ? 'accept' : 'reject';
const stepTimeoutMs = Number(process.env.CODEX_APP_SERVER_TIMEOUT_MS ?? 45_000);
const marker = `READBACK-TAN11057-${Date.now().toString(36).toUpperCase()}`;
mkdirSync(testDir, { recursive: true });

/** 唯一放行动作与 proof 均由同协议夹具生成，Windows 上是可执行的 .cmd 固定命令。 */
const fixture = createApprovalFixture({ testDir });
const {
  root: testRoot,
  proofPath: approvalPath,
  actionPath: approvalActionPath,
  displayCommand: approvalCommand,
} = fixture;

const approvalMethods = new Set([
  CODEX_APP_SERVER_METHODS.approvalCommand,
  CODEX_APP_SERVER_METHODS.approvalFile,
  CODEX_APP_SERVER_METHODS.approvalPermissions,
  CODEX_APP_SERVER_METHODS.legacyApprovalCommand,
  CODEX_APP_SERVER_METHODS.legacyApprovalFile,
]);

/** 隔离的门控正负用例：不启动 CLI，直接验证真实 wire 包装与放行边界。 */
function runGateSelfTest() {
  const gate = makeApprovalGate(fixture, { decision: approvalDecision });
  gate.state.threadId = 'selftest-thread';
  gate.state.turnId = 'selftest-turn';
  const exactWireCommand = fixture.isWindows
    ? approvalWireFixtures(fixture)[0].command
    : fixture.displayCommand;
  const params = {
    threadId: 'selftest-thread',
    turnId: 'selftest-turn',
    itemId: 'selftest-item',
    command: exactWireCommand,
    cwd: testRoot,
  };
  const allow = approvalDecision === 'accept' ? 'accept' : 'reject';
  const allowClass = approvalDecision === 'accept' ? 'accepted' : 'denied';
  const cases = [
    { name: 'gate-exact-action', id: 301, params, expect: allow, classification: allowClass },
    { name: 'gate-duplicate-request', id: 301, params, expect: allow, classification: allowClass },
    {
      name: 'gate-new-request-same-item',
      id: 302,
      params,
      expect: 'reject',
      classification: approvalDecision === 'accept' ? 'one-shot-consumed' : 'denied',
    },
    {
      name: 'gate-wrong-cwd',
      id: 303,
      params: { ...params, cwd: resolve(testRoot, '..') },
      expect: 'reject',
      classification: 'payload-mismatch',
    },
    {
      name: 'gate-wrong-command',
      id: 304,
      params: { ...params, command: 'echo unrelated' },
      expect: 'reject',
      classification: 'payload-mismatch',
    },
    {
      name: 'gate-wrong-thread',
      id: 305,
      params: { ...params, threadId: 'other-thread' },
      expect: 'reject',
      classification: 'payload-mismatch',
    },
    {
      name: 'gate-wrong-turn',
      id: 306,
      params: { ...params, turnId: 'other-turn' },
      expect: 'reject',
      classification: 'payload-mismatch',
    },
  ];
  for (const item of cases) {
    const outcome = gate.decide({ id: item.id, method: COMMAND_METHOD, params: item.params });
    record(
      item.name,
      outcome.decision === item.expect && outcome.classification === item.classification
        ? 'pass'
        : 'fail',
      `decision=${outcome.decision} classification=${outcome.classification} expected=${item.expect}/${item.classification} reason=${outcome.reason}`,
    );
  }

  // 每条 wire fixture 用独立门控，验证「载荷本身被识别为精确动作」，而不是被一次性消费掩盖。
  const wireCases = approvalWireFixtures(fixture).map((wire) => ({
    name: `gate-wire-${wire.name}`,
    params: { ...wire, threadId: 'selftest-thread', turnId: 'selftest-turn' },
    expect: allow,
    classification: allowClass,
  }));
  if (fixture.isWindows) {
    const shellPath = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const action = fixture.actionForms[0];
    wireCases.push(
      {
        name: 'gate-wire-wrong-interpreter',
        params: { ...params, command: shlexJoin(['cmd.exe', '/c', action]) },
        expect: 'reject',
        classification: 'payload-mismatch',
      },
      {
        name: 'gate-wire-chained',
        params: {
          ...params,
          command: shlexJoin([shellPath, '-NoProfile', '-Command', `${action}; echo pwn`]),
        },
        expect: 'reject',
        classification: 'payload-mismatch',
      },
      {
        name: 'gate-wire-extra-arg',
        params: {
          ...params,
          command: shlexJoin([shellPath, '-NoProfile', '-Command', action, 'extra']),
        },
        expect: 'reject',
        classification: 'payload-mismatch',
      },
      {
        name: 'gate-wire-wrong-action',
        params: {
          ...params,
          command: shlexJoin([shellPath, '-NoProfile', '-Command', '.\\other.cmd']),
        },
        expect: 'reject',
        classification: 'payload-mismatch',
      },
      {
        name: 'gate-wire-simplified-not-joined',
        params: { ...params, command: `pwsh -Command '${action}'` },
        expect: 'reject',
        classification: 'payload-mismatch',
      },
    );
  }
  for (const item of wireCases) {
    const fresh = makeApprovalGate(fixture, { decision: approvalDecision });
    fresh.state.threadId = 'selftest-thread';
    fresh.state.turnId = 'selftest-turn';
    const outcome = fresh.decide({ id: 400, method: COMMAND_METHOD, params: item.params });
    record(
      item.name,
      outcome.decision === item.expect && outcome.classification === item.classification
        ? 'pass'
        : 'fail',
      `command=${JSON.stringify(item.params.command)} decision=${outcome.decision} classification=${outcome.classification} expected=${item.expect}/${item.classification} reason=${outcome.reason}`,
    );
  }
}

const denyAll = () => ({
  decision: 'reject',
  classification: 'denied',
  reason: '非审批步骤不授权任何请求',
});

const results = [];
const approvalLog = [];
const toolOutputLog = [];
const record = (name, status, detail) => {
  results.push({ name, status, detail });
  console.log(`[${status.toUpperCase()}] ${name}: ${detail}`);
};
function launch(decide = denyAll) {
  const plan = planLaunch(binary, ['app-server']);
  const child = spawn(plan.command, plan.args, {
    cwd: testDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  const approvals = [];
  const toolOutputs = [];
  const listeners = new Set();
  const channel = new CodexAppServerChannel({
    requestTimeoutMs: stepTimeoutMs,
    write: (line) => child.stdin?.write(line),
    onNotification: (message) => {
      events.push(message);
      const method = message.method ?? '';
      const params = message.params ?? {};
      const item = params['item'];
      if (
        method === 'item/commandExecution/outputDelta' ||
        (method === 'item/completed' &&
          item &&
          typeof item === 'object' &&
          item['type'] === 'commandExecution')
      ) {
        const text =
          params['delta'] ??
          params['text'] ??
          (typeof item === 'object' ? (item['aggregatedOutput'] ?? item['output']) : undefined);
        if (typeof text === 'string' && text.trim()) {
          const output = { method, text: text.slice(-2_000) };
          toolOutputs.push(output);
          toolOutputLog.push(output);
        }
      }
      for (const listener of listeners) listener(message);
    },
    onServerRequest: (message) => {
      const params = message.params ?? {};
      const method = message.method ?? '';
      const available = Array.isArray(params['availableDecisions'])
        ? params['availableDecisions'].filter((item) => typeof item === 'string')
        : [];
      if (!approvalMethods.has(method)) {
        const error = new Error(`未授权的 app-server 请求：${method}`);
        approvals.push({
          id: message.id,
          method,
          command: typeof params['command'] === 'string' ? params['command'] : null,
          threadId: typeof params['threadId'] === 'string' ? params['threadId'] : null,
          decision: 'error',
          classification: 'unauthorized-method',
          reason: error.message,
        });
        throw error;
      }
      const outcome = decide(message);
      const approval = {
        id: message.id,
        method,
        command:
          typeof params['command'] === 'string' ? params['command'] : (params['command'] ?? null),
        cwd: typeof params['cwd'] === 'string' ? params['cwd'] : null,
        threadId: typeof params['threadId'] === 'string' ? params['threadId'] : null,
        turnId: typeof params['turnId'] === 'string' ? params['turnId'] : null,
        itemId: typeof params['itemId'] === 'string' ? params['itemId'] : null,
        classification: outcome.classification ?? null,
        inspection: outcome.inspection ?? null,
        cwdMatch: outcome.cwdMatch ?? null,
        decision: outcome.decision,
        reason: outcome.reason,
        reply: codexAppServerApprovalResult(method, outcome.decision, available),
      };
      approvals.push(approval);
      approvalLog.push(approval);
      return approval.reply;
    },
  });
  child.stdout?.on('data', (chunk) => channel.feed(chunk.toString()));
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin?.on('error', () => undefined);

  const waitFor = (predicate, timeoutMs = stepTimeoutMs, since = 0) =>
    new Promise((resolve, reject) => {
      const found = events.slice(since).find(predicate);
      if (found) {
        resolve(found);
        return;
      }
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`等待事件超时（${timeoutMs}ms）；stderr=${stderr.slice(-400)}`));
      }, timeoutMs);
      timer.unref?.();
      const listener = (message) => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(message);
      };
      listeners.add(listener);
    });

  const close = async () => {
    channel.close();
    child.stdin?.end();
    await Promise.race([
      new Promise((resolve) => child.once('close', resolve)),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    if (child.exitCode === null) child.kill();
  };

  return { child, channel, events, approvals, toolOutputs, waitFor, close };
}

async function turn(server, threadId, prompt) {
  // 从发请求前开始收集，避免漏掉早到的 delta；终态只认同一 thread + turn。
  const since = server.events.length;
  const response = await server.channel.request(
    'turn/start',
    codexAppServerTurnStartParams({ threadId, prompt }),
  );
  const turnId = response.result?.turn?.id ?? response.result?.turnId;
  if (!turnId) throw new Error('turn/start 未返回 turn.id');
  const ref = { threadId, turnId };
  const terminal = await server.waitFor(
    (message) => isCodexAppServerTurnTerminal(message, ref),
    stepTimeoutMs,
    since,
  );
  const text = collectCodexAppServerTurnText(server.events.slice(since), ref);
  const status =
    terminal.params?.turn?.status ?? (terminal.method === 'turn/failed' ? 'failed' : 'unknown');
  return { turnId, text, status, terminal };
}

async function run() {
  const version = spawnSync(
    planLaunch(binary, ['--version']).command,
    planLaunch(binary, ['--version']).args,
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    },
  );
  const versionText = (version.stdout ?? '').trim() || (version.stderr ?? '').trim();
  record(
    'cli-version',
    version.status === 0 ? 'pass' : 'fail',
    `${versionText || 'NO_VERSION'} (exit=${version.status ?? 'null'})`,
  );
  if (version.status !== 0) return;

  // 1. 创建线程并回读第一轮结果。
  let threadId;
  let firstText = '';
  {
    const server = launch();
    try {
      await server.channel.request('initialize', {
        clientInfo: { name: 'daex-acceptance', title: 'Daxe TAN-11057 runner', version: '0.3.0' },
      });
      server.channel.notify('initialized', {});
      const started = await server.channel.request(
        'thread/start',
        codexAppServerThreadStartParams({
          cwd: testDir,
          approval: 'never',
          sandbox: 'read-only',
        }),
      );
      threadId = started.result?.thread?.id;
      if (!threadId) throw new Error('thread/start 没有返回 thread.id');
      const first = await turn(server, threadId, `只输出一次这个标记，不要解释：${marker}`);
      firstText = first.text;
      record(
        'thread-create',
        first.status === 'completed' ? 'pass' : 'fail',
        `thread=${threadId} status=${first.status}`,
      );
      record(
        'result-readback',
        firstText.includes(marker) ? 'pass' : 'fail',
        `marker=${marker} got=${firstText.slice(0, 120)}`,
      );
    } catch (error) {
      record('thread-create', 'fail', error instanceof Error ? error.message : String(error));
    } finally {
      await server.close();
    }
  }
  if (!threadId) return;

  // 2. 关闭进程后再次启动，续接同一 thread 并回读标记。
  {
    const server = launch();
    try {
      await server.channel.request('initialize', {
        clientInfo: { name: 'daex-acceptance', title: 'Daxe TAN-11057 runner', version: '0.3.0' },
      });
      server.channel.notify('initialized', {});
      const resumed = await server.channel.request('thread/resume', {
        threadId,
        excludeTurns: false,
      });
      const resumedId = resumed.result?.thread?.id;
      if (resumedId !== threadId)
        throw new Error(`thread/resume 返回 ${resumedId}，期望 ${threadId}`);
      const second = await turn(server, threadId, '逐字重复上一条回复中的 READBACK-TAN11057 标记');
      record(
        'cross-process-resume',
        second.status === 'completed' && second.text.includes(marker) ? 'pass' : 'fail',
        `thread=${resumedId} status=${second.status} got=${second.text.slice(0, 120)}`,
      );
    } catch (error) {
      record(
        'cross-process-resume',
        'fail',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      await server.close();
    }
  }

  // 3. 可控工具请求 + 一次审批：read-only 沙箱写专用目录必然申请审批，默认拒绝不落盘。
  {
    rmSync(approvalPath, { force: true });
    const gate = makeApprovalGate(fixture, { decision: approvalDecision });
    const server = launch(gate.decide);
    try {
      await server.channel.request('initialize', {
        clientInfo: { name: 'daex-acceptance', title: 'Daxe TAN-11057 runner', version: '0.3.0' },
      });
      server.channel.notify('initialized', {});
      const started = await server.channel.request(
        'thread/start',
        codexAppServerThreadStartParams({
          cwd: testDir,
          approval: 'on-request',
          sandbox: 'read-only',
        }),
      );
      const approvalThread = started.result?.thread?.id;
      if (!approvalThread) throw new Error('审批线程缺少 thread.id');
      gate.state.threadId = approvalThread;
      const since = server.events.length;
      const response = await server.channel.request(
        'turn/start',
        codexAppServerTurnStartParams({
          threadId: approvalThread,
          prompt: [
            '必须调用 shell 工具逐字执行下面这条命令（不要改写、不要加引号、不要只在文字里描述，也不要拒绝调用工具）：',
            approvalCommand,
            '它只会在专用测试目录写一个无害证明；审批被拒绝也属正常，请如实报告工具返回。',
          ].join('\n'),
        }),
      );
      const approvalTurnId = response.result?.turn?.id;
      gate.state.turnId = approvalTurnId ?? null;
      await server.waitFor(
        (message) =>
          message.method === 'turn/completed' &&
          message.params?.threadId === approvalThread &&
          (!approvalTurnId || message.params?.turn?.id === approvalTurnId),
        stepTimeoutMs * 1.5,
        since,
      );
      const requests = server.approvals.filter(
        (item) => !item.threadId || item.threadId === approvalThread,
      );
      if (!requests.length) {
        // 命令没触发：模型没调用 shell，或本轮没有审批请求。
        record(
          'one-shot-approval',
          'skip',
          'no-approval-request: 本轮未触发审批请求（命令没触发）',
        );
        record('approval-decision', 'skip', 'no-approval-request: 无 returned decision 可核对');
        record('tool-output', 'skip', 'no-approval-request: 无法判定工具输出');
      } else {
        const mismatches = requests.filter((item) => item.classification === 'payload-mismatch');
        const accepted = requests.filter((item) => item.decision === 'accept');
        const expectedAccept = approvalDecision === 'accept' ? 1 : 0;
        record(
          'one-shot-approval',
          mismatches.length === 0 && accepted.length === expectedAccept ? 'pass' : 'fail',
          `requests=${requests.length} accepted=${accepted.length} expected=${expectedAccept} payload-mismatch=${mismatches.length} decisions=${JSON.stringify(
            requests.map((item) => ({
              id: item.id,
              method: item.method,
              command: item.command,
              cwd: item.cwd,
              decision: item.decision,
              classification: item.classification,
              reason: item.reason,
            })),
          )}`,
        );

        // returned decision 必须与档位一致：accept -> accept，reject -> decline/reject。
        const decisionOk = requests.every((item) => {
          const returned = item.reply?.decision;
          return approvalDecision === 'accept'
            ? returned === 'accept'
            : returned === 'decline' || returned === 'reject';
        });
        record(
          'approval-decision',
          decisionOk ? 'pass' : 'fail',
          `mode=${approvalDecision} returned=${JSON.stringify(requests.map((item) => ({ id: item.id, decision: item.reply?.decision })))}`,
        );

        const proof = existsSync(approvalPath);
        const proofText = proof ? readFileSync(approvalPath, 'utf8') : '';
        const proofCwd = proofText
          .split('\n')
          .find((line) => line.startsWith('cwd='))
          ?.slice(4);
        const proofOk =
          proofText.includes(PROOF_MARKER) &&
          normalizeDirectory(proofCwd, fixture.isWindows) ===
            normalizeDirectory(testRoot, fixture.isWindows);
        if (approvalDecision === 'accept') {
          record(
            'tool-output',
            proofOk ? 'pass' : 'fail',
            proofOk
              ? `command-succeeded proof=${approvalPath} marker=${PROOF_MARKER} cwd=${proofCwd}`
              : `command-failed: proof=${proof} marker=${proofText.includes(PROOF_MARKER)} cwd=${proofCwd ?? '<none>'} expected=${testRoot}; toolOutput=${JSON.stringify(server.toolOutputs)}`,
          );
        } else {
          record(
            'tool-output',
            !proof ? 'pass' : 'fail',
            !proof
              ? `denied-no-proof proof=${proof} (expected false)`
              : `denied-but-proof-written proof=${approvalPath}; toolOutput=${JSON.stringify(server.toolOutputs)}`,
          );
        }
      }
    } catch (error) {
      record('one-shot-approval', 'fail', error instanceof Error ? error.message : String(error));
    } finally {
      await server.close();
    }
  }

  // 4. 取消：先起一轮，再发 turn/interrupt，核对 interrupted 终态。
  {
    const server = launch();
    try {
      await server.channel.request('initialize', {
        clientInfo: { name: 'daex-acceptance', title: 'Daxe TAN-11057 runner', version: '0.3.0' },
      });
      server.channel.notify('initialized', {});
      const started = await server.channel.request(
        'thread/start',
        codexAppServerThreadStartParams({
          cwd: testDir,
          approval: 'never',
          sandbox: 'read-only',
        }),
      );
      const cancelThread = started.result?.thread?.id;
      const response = await server.channel.request(
        'turn/start',
        codexAppServerTurnStartParams({
          threadId: cancelThread,
          prompt: '先等待 30 秒，再回答 DONE；不要提前输出。',
        }),
      );
      const turnId = response.result?.turn?.id;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await server.channel.request('turn/interrupt', { threadId: cancelThread, turnId });
      const completed = await server.waitFor(
        (message) =>
          message.method === 'turn/completed' && message.params?.threadId === cancelThread,
        Math.min(20_000, stepTimeoutMs),
      );
      const status = completed.params?.turn?.status ?? 'unknown';
      record('turn-interrupt', status === 'interrupted' ? 'pass' : 'fail', `status=${status}`);
    } catch (error) {
      record('turn-interrupt', 'fail', error instanceof Error ? error.message : String(error));
    } finally {
      await server.close();
    }
  }
}

const selfTest = process.argv.includes('--gate-selftest');
if (selfTest) {
  runGateSelfTest();
} else {
  await run().catch((error) =>
    record('runner', 'fail', error instanceof Error ? error.message : String(error)),
  );
}

const evidencePath = join(testDir, selfTest ? 'gate-selftest.json' : 'evidence.json');
writeFileSync(
  evidencePath,
  `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      mode: selfTest ? 'gate-selftest' : 'runner',
      binary,
      testDir,
      marker,
      approvalPath,
      approvalActionPath,
      approvalModulePath: fixture.modulePath,
      approvalCommand,
      actionForms: fixture.actionForms,
      expectedCwd: testRoot,
      approvalDecision,
      approvals: approvalLog,
      toolOutputs: toolOutputLog,
      results,
    },
    null,
    2,
  )}\n`,
);
console.log(`evidence: ${evidencePath}`);
const failed = results.filter((item) => item.status === 'fail').length;
console.log(
  `summary: pass=${results.filter((item) => item.status === 'pass').length} skip=${results.filter((item) => item.status === 'skip').length} fail=${failed}`,
);
if (failed > 0) process.exitCode = 1;
