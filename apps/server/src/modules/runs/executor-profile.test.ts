import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { DbHandle } from '../../db/client.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { createAgentExecutor } from './executor.ts';
import type { RunExecutorInput } from './service.ts';

/**
 * 真实子进程 fixture：验证执行器为选中 Profile 注入的环境，以及切号前 killProcessTree 的退出等待。
 * 不依赖本机是否安装/登录 Codex 或 Antigravity。
 */
const fakeCliSource = [
  "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
  'const argv = process.argv.slice(2);',
  "const kind = process.env.FAKE_CLI_KIND || 'codex';",
  'if (argv.includes("--version")) {',
  '  process.stdout.write(kind === "antigravity" ? "agy fixture 1.0.0\\n" : "codex-cli fixture 1.0.0\\n");',
  '  process.exitCode = 0;',
  '} else {',
  '  let previousAlive = null;',
  '  const pidFile = process.env.FAKE_PREVIOUS_PID_FILE;',
  '  if (pidFile && existsSync(pidFile)) {',
  '    const prev = Number(readFileSync(pidFile, "utf8").trim());',
  '    if (Number.isFinite(prev) && prev > 0) {',
  '      try { process.kill(prev, 0); previousAlive = true; } catch { previousAlive = false; }',
  '    }',
  '  }',
  '  const prompt = readFileSync(0, "utf8");',
  '  const record = {',
  '    pid: process.pid, argv, prompt, previousAlive,',
  '    codexHome: process.env.CODEX_HOME ?? null,',
  '    home: process.env.HOME ?? null,',
  '    userProfile: process.env.USERPROFILE ?? null,',
  '    geminiHome: process.env.GEMINI_HOME ?? null,',
  '    agyConfigDir: process.env.ANTIGRAVITY_CONFIG_DIR ?? null,',
  '  };',
  '  if (process.env.FAKE_CAPTURE_FILE) appendFileSync(process.env.FAKE_CAPTURE_FILE, JSON.stringify(record) + "\\n");',
  '  if (process.env.FAKE_HOLD === "1" && prompt.includes("HOLD")) {',
  '    setInterval(() => {}, 60_000);',
  '  } else if (kind === "antigravity") {',
  '    process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-fixture" }) + "\\n");',
  '    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }) + "\\n");',
  '  } else {',
  '    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thread-fixture" }) + "\\n");',
  '    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }) + "\\n");',
  '    process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");',
  '  }',
  '}',
].join('\n');

interface CaptureRecord {
  pid: number;
  argv: string[];
  prompt: string;
  previousAlive: boolean | null;
  codexHome: string | null;
  home: string | null;
  userProfile: string | null;
  geminiHome: string | null;
  agyConfigDir: string | null;
}

function makeFakeCommand(root: string): string {
  const script = join(root, 'fake-cli.mjs');
  writeFileSync(script, fakeCliSource, 'utf8');
  if (process.platform === 'win32') {
    const wrapper = join(root, 'fake-cli.cmd');
    writeFileSync(
      wrapper,
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
      'utf8',
    );
    return wrapper;
  }
  chmodSync(script, 0o755);
  return script;
}

function insertAgent(
  handle: DbHandle,
  row: {
    id: string;
    adapterType: 'codex' | 'antigravity';
    command: string;
    env: Record<string, string>;
  },
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, command, args, env, scope, adapter_config)
       VALUES (?, ?, ?, ?, '[]', ?, 'local', '{}')`,
    )
    .run(row.id, row.id, row.adapterType, row.command, JSON.stringify(row.env));
}

function insertProfile(
  handle: DbHandle,
  row: { id: string; agentId: string; provider: 'codex' | 'antigravity'; profileDir: string },
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO agent_account_profiles
         (id, team_id, agent_id, provider, label, profile_dir, session_share_mode, billing_type, priority, enabled, state)
       VALUES (?, 'team-test', ?, ?, ?, ?, 'isolated', 'subscription', 100, 1, 'healthy')`,
    )
    .run(row.id, row.agentId, row.provider, row.id, row.profileDir);
}

function makeSetup(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'daex-tan11214-'));
  const handle = openDatabase(join(root, 'test.db'));
  migrateDatabase(handle);
  const profilesRoot = join(root, 'profiles');
  const workdir = join(root, 'work');
  mkdirSync(profilesRoot, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const command = makeFakeCommand(root);
  t.after(() => {
    closeDatabase(handle);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, handle, profilesRoot, workdir, command };
}

function runInput(
  overrides: Partial<RunExecutorInput> & Pick<RunExecutorInput, 'runId' | 'agentId'>,
): RunExecutorInput {
  return {
    prompt: 'hello',
    workdir: process.cwd(),
    signal: new AbortController().signal,
    emit: () => undefined,
    ...overrides,
  };
}

function readCapture(path: string): CaptureRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CaptureRecord);
}

function registerFixtures(setup: ReturnType<typeof makeSetup>) {
  const codexCapture = join(setup.root, 'codex-capture.jsonl');
  const agyCapture = join(setup.root, 'agy-capture.jsonl');
  const previousPidFile = join(setup.root, 'previous.pid');
  insertAgent(setup.handle, {
    id: 'codex-agent',
    adapterType: 'codex',
    command: setup.command,
    env: {
      FAKE_CLI_KIND: 'codex',
      FAKE_CAPTURE_FILE: codexCapture,
      FAKE_PREVIOUS_PID_FILE: previousPidFile,
    },
  });
  insertAgent(setup.handle, {
    id: 'agy-agent',
    adapterType: 'antigravity',
    command: setup.command,
    env: {
      FAKE_CLI_KIND: 'antigravity',
      FAKE_CAPTURE_FILE: agyCapture,
      FAKE_PREVIOUS_PID_FILE: previousPidFile,
    },
  });
  for (const row of [
    { id: 'codex-a', agentId: 'codex-agent', provider: 'codex' as const, profileDir: 'codex-a' },
    { id: 'codex-b', agentId: 'codex-agent', provider: 'codex' as const, profileDir: 'codex-b' },
    { id: 'agy-a', agentId: 'agy-agent', provider: 'antigravity' as const, profileDir: 'agy-a' },
    { id: 'agy-b', agentId: 'agy-agent', provider: 'antigravity' as const, profileDir: 'agy-b' },
  ]) {
    insertProfile(setup.handle, row);
  }
  return { codexCapture, agyCapture, previousPidFile };
}

test('TAN-11214：执行器按选中 Profile 为 Codex/Antigravity 注入隔离环境且不串号', async (t) => {
  const setup = makeSetup(t);
  const { codexCapture, agyCapture } = registerFixtures(setup);
  const executor = createAgentExecutor(setup.handle, { profilesRoot: setup.profilesRoot });
  const beforeCodexHome = process.env.CODEX_HOME;

  for (const profileId of ['codex-a', 'codex-b']) {
    const result = await executor(
      runInput({
        runId: `run-${profileId}`,
        agentId: 'codex-agent',
        workdir: setup.workdir,
        accountProfileId: profileId,
      }),
    );
    assert.equal(result.exitCode, 0);
  }
  const codexRecords = readCapture(codexCapture);
  assert.equal(codexRecords.length, 2);
  const codexHomeA = resolve(setup.profilesRoot, 'codex-a');
  const codexHomeB = resolve(setup.profilesRoot, 'codex-b');
  assert.equal(codexRecords[0]?.codexHome, codexHomeA);
  assert.equal(codexRecords[1]?.codexHome, codexHomeB);
  assert.notEqual(codexRecords[0]?.codexHome, codexRecords[1]?.codexHome);
  assert.notEqual(codexRecords[0]?.codexHome, resolve(setup.profilesRoot));
  assert.equal(process.env.CODEX_HOME, beforeCodexHome);
  assert.equal(existsSync(join(codexHomeA, 'auth.json')), false);
  assert.equal(existsSync(join(codexHomeB, 'auth.json')), false);

  for (const profileId of ['agy-a', 'agy-b']) {
    const result = await executor(
      runInput({
        runId: `run-${profileId}`,
        agentId: 'agy-agent',
        workdir: setup.workdir,
        accountProfileId: profileId,
      }),
    );
    assert.equal(result.exitCode, 0);
  }
  const agyRecords = readCapture(agyCapture);
  assert.equal(agyRecords.length, 2);
  const agyHomeA = resolve(setup.profilesRoot, 'agy-a');
  const agyHomeB = resolve(setup.profilesRoot, 'agy-b');
  assert.equal(agyRecords[0]?.home, agyHomeA);
  assert.equal(agyRecords[0]?.userProfile, agyHomeA);
  assert.equal(agyRecords[0]?.geminiHome, join(agyHomeA, '.gemini'));
  assert.equal(agyRecords[0]?.agyConfigDir, join(agyHomeA, '.gemini'));
  assert.equal(agyRecords[1]?.home, agyHomeB);
  assert.equal(agyRecords[1]?.userProfile, agyHomeB);
  assert.equal(agyRecords[1]?.geminiHome, join(agyHomeB, '.gemini'));
  assert.equal(agyRecords[1]?.agyConfigDir, join(agyHomeB, '.gemini'));
  assert.notEqual(agyRecords[0]?.home, agyRecords[1]?.home);
  assert.equal(existsSync(join(agyHomeA, '.gemini', 'config')), true);
  assert.equal(existsSync(join(agyHomeB, '.gemini', 'antigravity-cli')), true);
});

test('TAN-11214：执行器按 Profile 续接 Codex UUID（原生 exec resume）与 Antigravity conversationId', async (t) => {
  const setup = makeSetup(t);
  const { codexCapture, agyCapture } = registerFixtures(setup);
  const executor = createAgentExecutor(setup.handle, { profilesRoot: setup.profilesRoot });
  const codexUuid = '019e1fb4-7133-7fd3-a0c5-5676d856a7ff';

  const codexResult = await executor(
    runInput({
      runId: 'run-codex-resume',
      agentId: 'codex-agent',
      workdir: setup.workdir,
      accountProfileId: 'codex-b',
      sessionMode: 'resume',
      upstreamSessionId: codexUuid,
    }),
  );
  assert.equal(codexResult.exitCode, 0);
  const codexRecord = readCapture(codexCapture).at(-1);
  assert.deepEqual(codexRecord?.argv.slice(0, 2), ['exec', 'resume']);
  assert.equal(codexRecord?.argv.includes(codexUuid), true);
  assert.equal(codexRecord?.argv.at(-1), '-');
  assert.equal(codexRecord?.codexHome, resolve(setup.profilesRoot, 'codex-b'));

  const agyResult = await executor(
    runInput({
      runId: 'run-agy-resume',
      agentId: 'agy-agent',
      workdir: setup.workdir,
      accountProfileId: 'agy-a',
      sessionMode: 'resume',
      upstreamSessionId: 'conv-bound-99',
    }),
  );
  assert.equal(agyResult.exitCode, 0);
  const agyRecord = readCapture(agyCapture).at(-1);
  const conversationIndex = agyRecord?.argv.indexOf('--conversation') ?? -1;
  assert.ok(conversationIndex >= 0);
  assert.equal(agyRecord?.argv[conversationIndex + 1], 'conv-bound-99');
  assert.equal(agyRecord?.home, resolve(setup.profilesRoot, 'agy-a'));
  // 官方 agy 原版运行时：只通过参数续接，不使用包装/改写 CLI。
  assert.equal(agyRecord?.argv.includes('--input-format'), true);
});

test('TAN-11214：切号前 killProcessTree 清理旧进程树并等待退出后再拉起新 Profile', async (t) => {
  const setup = makeSetup(t);
  const capture = join(setup.root, 'switch-capture.jsonl');
  const previousPidFile = join(setup.root, 'switch-previous.pid');
  insertAgent(setup.handle, {
    id: 'codex-switch',
    adapterType: 'codex',
    command: setup.command,
    env: {
      FAKE_CLI_KIND: 'codex',
      FAKE_CAPTURE_FILE: capture,
      FAKE_PREVIOUS_PID_FILE: previousPidFile,
      FAKE_HOLD: '1',
    },
  });
  insertProfile(setup.handle, {
    id: 'switch-a',
    agentId: 'codex-switch',
    provider: 'codex',
    profileDir: 'switch-a',
  });
  insertProfile(setup.handle, {
    id: 'switch-b',
    agentId: 'codex-switch',
    provider: 'codex',
    profileDir: 'switch-b',
  });
  const executor = createAgentExecutor(setup.handle, { profilesRoot: setup.profilesRoot });

  const first = executor(
    runInput({
      runId: 'run-switch-a',
      agentId: 'codex-switch',
      workdir: setup.workdir,
      accountProfileId: 'switch-a',
      prompt: 'HOLD on account A',
    }),
  );
  let firstRecord: CaptureRecord | undefined;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    firstRecord = readCapture(capture).find((record) => record.prompt.includes('HOLD'));
    if (firstRecord) break;
    await delay(50);
  }
  assert.ok(firstRecord?.pid, '第一个 Profile 的进程应已启动并写出 pid');
  writeFileSync(previousPidFile, String(firstRecord.pid), 'utf8');

  const secondResult = await executor(
    runInput({
      runId: 'run-switch-b',
      agentId: 'codex-switch',
      workdir: setup.workdir,
      accountProfileId: 'switch-b',
      prompt: 'finish on account B',
    }),
  );
  assert.equal(secondResult.exitCode, 0);
  await Promise.race([
    first,
    delay(15_000).then(() => {
      throw new Error('旧 Profile 进程未在切号等待时间内结束');
    }),
  ]);

  const records = readCapture(capture);
  const secondRecord = records.find((record) => record.prompt === 'finish on account B');
  assert.ok(secondRecord?.pid);
  assert.notEqual(secondRecord.pid, firstRecord.pid);
  // 新 Profile 启动的瞬间，旧 Profile 的完整进程树必须已经退出（不是仍在后台缓存旧凭据）。
  assert.equal(secondRecord.previousAlive, false);
  assert.equal(secondRecord.codexHome, resolve(setup.profilesRoot, 'switch-b'));
  assert.equal(readCapture(capture)[0]?.codexHome, resolve(setup.profilesRoot, 'switch-a'));
});
