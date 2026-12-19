import test from 'node:test';
import assert from 'node:assert/strict';
import { remotePrompt } from '../src/features/agents/remote-bootstrap.ts';

const relay = { key: 'a'.repeat(43), mcpKey: 'b'.repeat(43), cloud: 'https://www.daxe.online', channel: 'c'.repeat(64) };
const agent = { id: 'test-agent', name: '远程 DSH' };
const hash = 'd'.repeat(64);

test('接入提示词只保留可信局域网和 HTTPS 中继，下载不发送密钥，MCP 固定回环', () => {
  const text = remotePrompt(agent, relay, ['http://198.18.0.1:5181', 'http://203.0.113.1:5181', 'http://192.168.1.9:5181'], hash);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('192.168.') < text.indexOf('https://www.daxe.online'));
  const [bootstrap, config] = text.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(bootstrap, { channel: relay.channel, packet: 'bridge' });
  assert.equal(config.agentId, agent.id);
  assert.equal(config.autoDecisions, false);
  assert.ok(text.includes('http://127.0.0.1:' + config.mcpPort + '/mcp'));
  assert.ok(text.includes(hash));
  assert.equal(text.split(relay.key).length, 2);
});

test('无局域网仍可走云端，拒绝公网 HTTP 以及错误校验值', () => {
  assert.match(remotePrompt(agent, relay, [], hash), /https:\/\/www.daxe.online\/api\/agent-worker\/relay\/exchange/);
  assert.throws(() => remotePrompt(agent, { ...relay, cloud: 'http://203.0.113.5' }, [], hash));
  assert.throws(() => remotePrompt(agent, relay, [], 'missing'));
});
