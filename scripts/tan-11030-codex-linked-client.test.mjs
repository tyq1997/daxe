import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { buildCodexMcpToml } from '../packages/core/src/agent/codex-cli.ts';
import { collect, readSession, validateRequest } from './tan-11030-codex-linked-client.mjs';

const head = 'a'.repeat(40);
const origin = 'http://127.0.0.1:43821';
const grant = {
  schema: 'tan11030-codex-request/v1', parentRunId: 'tan11030-p-abcdefabcd', challenge: 'f'.repeat(64),
  candidate: head, origin, teamA: 'team-' + randomUUID(), teamB: 'team-' + randomUUID(),
  issueOwn: randomUUID(), issueOther: randomUUID(), marker: 'T11030CX-ABCDEFABCD',
  token: 'daxe_mcp_' + randomBytes(32).toString('base64url'),
  configToml: buildCodexMcpToml({ url: origin + '/api/mcp', bearerTokenEnvVar: 'DAEX_MCP_TOKEN' }),
};

test('grant binds both candidates, canonical loopback, generated configuration and issue pair', () => {
  validateRequest(grant, head, head);
  validateRequest({ ...grant, configToml: grant.configToml.replaceAll('\n', '\r\n') }, head, head);
  assert.throws(() => validateRequest(grant, head, 'b'.repeat(40)));
  assert.throws(() => validateRequest(grant, 'b'.repeat(40), head));
  for (const changed of [
    { candidate: 'b'.repeat(40) }, { challenge: '1' }, { parentRunId: 'tan11030-p-0123456789' },
    { marker: 'T11030CX-' }, { origin: 'http://127.0.0.1:43821/other' },
    { origin: 'http://127.0.0.1:43821@example.test' }, { origin: 'http://127.0.0.1:70000' },
    { origin: 'http://127.0.0.1:80' }, { token: 'other-token' }, { args: ['--model'] },
    { teamB: grant.teamA }, { issueOther: grant.issueOwn }, { issueOwn: grant.issueOwn + '\nfoo' },
    { configToml: grant.configToml + 'command = "something"\n' },
    { configToml: grant.configToml.replace('43821', '43822') },
    { configToml: grant.configToml.replace('DAEX_MCP_TOKEN', 'ANOTHER_TOKEN') },
  ]) assert.throws(() => validateRequest({ ...grant, ...changed }, head, head));
});

test('a ChatGPT login runs the fixed local MCP operation and emits only the receipt', () => {
  const session = randomUUID();
  const calls = [];
  const cli = (command, args, options) => {
    calls.push({ args, options });
    const stdout = args[0] === '--version' ? 'codex-cli 0.174.0-alpha.17\n'
      : args[0] === 'login' ? 'Logged in using ChatGPT\nprivate line'
        : JSON.stringify({ type: 'thread.started', thread_id: session }) + '\n' + grant.token;
    return { command, args, stdout, stderr: '', exitCode: 0, timedOut: false, spawnError: null };
  };
  const receipt = collect(grant, 'codex.exe', 'isolated-working-dir', cli);
  assert.equal(receipt.configSha256, createHash('sha256').update(grant.configToml).digest('hex'));
  assert.equal(receipt.login.probe.status, 'pass');
  assert.equal(receipt.run.sessionId, session);
  assert.equal(receipt.version.version, '0.174.0');
  assert.equal(calls[0].options.env.DAEX_MCP_TOKEN, undefined);
  assert.equal(calls[1].options.env.DAEX_MCP_TOKEN, undefined);
  const last = calls[2];
  assert.equal(last.options.env.DAEX_MCP_TOKEN, grant.token);
  for (const arg of ['--ignore-user-config', '--ephemeral', 'read-only', 'never', '--json',
    'mcp_servers.daxe.required=true', 'mcp_servers.daxe.startup_timeout_sec=45',
    'mcp_servers.daxe.enabled_tools=["get_issue","add_comment"]']) assert.ok(last.args.includes(arg));
  assert.ok(!last.args.join(' ').includes(grant.token));
  assert.ok(!last.options.input.includes(grant.token));
  assert.ok(!JSON.stringify(receipt).includes(grant.token));
  assert.ok(!JSON.stringify(receipt).includes('private line'));
});

test('non-ChatGPT identity cannot run the model', () => {
  for (const loginOutput of ['Logged in using an API key', 'Logged in using ChatGPT\nNot authenticated']) {
    const cli = (command, args) => {
      assert.ok(['--version', 'login'].includes(args[0]));
      return { command, args, exitCode: 0, timedOut: false, spawnError: null, stderr: '',
        stdout: args[0] === 'login' ? loginOutput : 'codex-cli 0.174.0' };
    };
    const receipt = collect(grant, 'codex.exe', '.', cli);
    assert.equal(receipt.login.probe.status, 'unverified');
    assert.equal(receipt.run, null);
  }
});

test('only one matching structured session start can identify the model run', () => {
  const one = JSON.stringify({ type: 'thread.started', thread_id: randomUUID() });
  const two = JSON.stringify({ type: 'thread.started', thread_id: randomUUID() });
  assert.equal(readSession(one + '\n' + two), null);
  assert.equal(readSession(JSON.stringify({ type: 'item.completed', text: one })), null);
  assert.equal(readSession('session id: ' + randomUUID()), null);
});
