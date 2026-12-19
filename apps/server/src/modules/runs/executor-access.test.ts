import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { createAgentExecutor } from './executor.ts';
import { RunServiceError } from './schemas.ts';
import type { RunExecutorInput } from './service.ts';

function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-c12-executor-'));
  const handle = openDatabase(join(dir, 'test.db'));
  migrateDatabase(handle);
  t.after(() => {
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });
  return handle;
}

function insertAgent(
  handle: ReturnType<typeof openDatabase>,
  row: { id: string; adapterType: string; adapterConfig: string; command?: string; scope?: string },
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, command, scope, adapter_config)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.id, row.adapterType, row.command ?? null, row.scope ?? 'local', row.adapterConfig);
}

function runInput(workdir: string, agentId: string): RunExecutorInput {
  return {
    runId: 'run-1',
    agentId,
    prompt: 'test',
    workdir,
    sessionMode: 'new',
    signal: new AbortController().signal,
    emit: () => undefined,
  };
}

test('Windows DSH executor resolves the CLI and runs it with the registered PATH and DSH_HOME', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const handle = setup(t);
  const cwd = dirname(handle.path);
  const bin = join(cwd, 'fixture bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'dsh.cmd'), [
    '@echo off',
    'for %%I in ("%~dp0..") do set "fixture=%%~fI"',
    'if not "%DSH_HOME%"=="%fixture%\\fixture home" exit /b 21',
    'if not "%PATH%"=="%fixture%\\fixture bin" exit /b 22',
    'if "%~1"=="--help" (echo Usage: dsh --profile NAME & exit /b 0)',
    'if not "%~1"=="--version" if not "%~5"=="danger-full-access" exit /b 23',
    'if "%~1"=="--version" (echo 1.0.0) else (echo {"type":"final","reason":{"kind":"completed"}})',
    'exit /b 0',
  ].join('\r\n'));
  insertAgent(handle, { id: 'fixture', adapterType: 'dsh', command: 'dsh', adapterConfig: '{}' });
  // Both spellings can coexist in a saved JSON record. The last registered value wins.
  const env = { PATH: cwd, pAtH: bin, PATHEXT: '.CMD', LOCALAPPDATA: cwd, DAEX_DSH_BIN: '',
    DSH_HOME: cwd, dSh_HoMe: join(cwd, 'fixture home') };
  handle.sqlite.prepare('UPDATE agents SET env = ? WHERE id = ?').run(JSON.stringify(env), 'fixture');
  const events: unknown[] = [];
  const result = await createAgentExecutor(handle)({
    ...runInput(cwd, 'fixture'),
    emit: (type, payload) => { if (type === 'done') events.push(payload); },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(events, [{ status: 'succeeded' }]);
});

test('TAN-11067：受限 cwd 在执行前明确失败', async (t) => {
  const handle = setup(t);
  insertAgent(handle, {
    id: 'cli-locked',
    adapterType: 'custom',
    command: 'unused-command',
    adapterConfig: JSON.stringify({
      runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: ['/work/allowed'] },
    }),
  });
  const executor = createAgentExecutor(handle);
  await assert.rejects(
    executor(runInput('/work/denied', 'cli-locked')),
    (error: unknown) =>
      error instanceof RunServiceError && /CWD_NOT_ALLOWED|不在授权目录内/.test(error.message),
  );
});

test('TAN-11067 返修：缺省 cwd（process.cwd）也必须在授权目录内', async (t) => {
  const handle = setup(t);
  insertAgent(handle, {
    id: 'cli-default-cwd',
    adapterType: 'custom',
    command: 'unused-command',
    adapterConfig: JSON.stringify({
      runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: ['/work/allowed'] },
    }),
  });
  const executor = createAgentExecutor(handle);
  const input = runInput('', 'cli-default-cwd');
  await assert.rejects(
    executor(input),
    (error: unknown) =>
      error instanceof RunServiceError && /不在授权目录内/.test(error.message),
  );
});

test('TAN-11067 返修：CLI 显式 -C 覆盖的 spawn cwd 同样受白名单约束', async (t) => {
  const handle = setup(t);
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, adapter_type, command, scope, args, adapter_config)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'codex-override', 'codex-override', 'codex', 'codex', 'local',
      JSON.stringify(['-C', '/work/denied']),
      JSON.stringify({
        runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: ['/work/allowed'] },
      }),
    );
  const executor = createAgentExecutor(handle);
  await assert.rejects(
    executor(runInput('/work/allowed', 'codex-override')),
    (error: unknown) =>
      error instanceof RunServiceError && /不在授权目录内/.test(error.message),
  );
});

test('TAN-11067：授权 Worker 不会被当作本机 CLI 执行', async (t) => {
  const handle = setup(t);
  insertAgent(handle, {
    id: 'worker-c12',
    adapterType: 'external',
    scope: 'remote',
    adapterConfig: JSON.stringify({
      runtime: { accessMode: 'authorized-worker', mcpChannel: 'bridge' },
    }),
  });
  const executor = createAgentExecutor(handle);
  await assert.rejects(
    executor(runInput('/work/allowed', 'worker-c12')),
    (error: unknown) =>
      error instanceof RunServiceError && /worker key 注册|claim\/report/.test(error.message),
  );
});

test('TAN-11067：runtime 与 adapterType 冲突时不伪造执行配置', async (t) => {
  const handle = setup(t);
  insertAgent(handle, {
    id: 'broken-mode',
    adapterType: 'codex',
    command: 'codex',
    adapterConfig: JSON.stringify({
      runtime: { accessMode: 'acp', mcpChannel: 'none' },
    }),
  });
  const executor = createAgentExecutor(handle);
  await assert.rejects(
    executor(runInput('/work/allowed', 'broken-mode')),
    (error: unknown) => error instanceof RunServiceError && /adapterType=acp/.test(error.message),
  );
});

test('TAN-11059/R3：WorkBuddy 网关在 cwd 门禁之后才进入', async (t) => {
  const handle = setup(t);
  insertAgent(handle, {
    id: 'workbuddy-gated',
    adapterType: 'workbuddy',
    adapterConfig: JSON.stringify({
      runtime: { accessMode: 'installed-cli', mcpChannel: 'none', allowedDirs: ['/work/allowed'] },
    }),
  });
  let gatewayTouched = false;
  const executor = createAgentExecutor(handle, {
    workbuddyGateway: {
      identity: () => ({ deviceId: 'dev-1', accountRef: 'vault-key-1' }),
      transport: {
        async request() {
          gatewayTouched = true;
          throw new Error('不应进入 WorkBuddy 网关');
        },
        async *stream() {
          gatewayTouched = true;
          yield { data: '' };
          throw new Error('不应进入 WorkBuddy 网关');
        },
      },
    },
  });
  await assert.rejects(
    executor(runInput('/work/denied', 'workbuddy-gated')),
    (error: unknown) => error instanceof RunServiceError && /不在授权目录内/.test(error.message),
  );
  assert.equal(gatewayTouched, false, 'cwd 门禁失败时不得进入 WorkBuddy 网关');
});
